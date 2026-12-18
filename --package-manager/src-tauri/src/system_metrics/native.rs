use super::{AdapterId, CpuTimes, Loads, Selector, busiest_engines_parsed, engine_id_utf16};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, OnceLock},
};
use windows::{
    Win32::{
        Foundation::FILETIME,
        Graphics::Dxgi::{CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, IDXGIFactory1},
        System::{
            Performance::*,
            SystemInformation::{
                GetLogicalProcessorInformation, GlobalMemoryStatusEx, MEMORYSTATUSEX,
                RelationProcessorCore, SYSTEM_LOGICAL_PROCESSOR_INFORMATION,
            },
            Threading::GetSystemTimes,
        },
    },
    core::{PCWSTR, w},
};

#[derive(Default)]
pub(crate) struct Metrics {
    previous: Mutex<Option<CpuTimes>>,
    topology: OnceLock<Option<(usize, u32)>>,
    gpu: Arc<Mutex<Option<GpuSampler>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemMetrics {
    cpu: Option<f64>,
    topology: Option<(usize, u32)>,
    memory: Option<Memory>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Memory {
    used_bytes: u64,
    total_bytes: u64,
}

fn memory() -> Option<Memory> {
    let mut status = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe { GlobalMemoryStatusEx(&mut status) }.ok()?;
    (status.ullTotalPhys > 0).then(|| Memory {
        used_bytes: status.ullTotalPhys.saturating_sub(status.ullAvailPhys),
        total_bytes: status.ullTotalPhys,
    })
}

fn topology() -> Option<(usize, u32)> {
    type Entry = SYSTEM_LOGICAL_PROCESSOR_INFORMATION;
    let mut bytes = 0;
    let _ = unsafe { GetLogicalProcessorInformation(None, &mut bytes) };
    if bytes == 0 {
        return None;
    }
    let mut entries = vec![Entry::default(); bytes as usize / size_of::<Entry>()];
    unsafe { GetLogicalProcessorInformation(Some(entries.as_mut_ptr()), &mut bytes) }.ok()?;
    let mut cores = 0;
    let mut threads = 0;
    for entry in entries {
        if entry.Relationship == RelationProcessorCore {
            cores += 1;
            threads += entry.ProcessorMask.count_ones();
        }
    }
    (cores > 0).then_some((cores, threads))
}

fn cpu_times() -> Option<CpuTimes> {
    fn ticks(time: FILETIME) -> u64 {
        (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
    }
    let (mut idle, mut kernel, mut user) = Default::default();
    unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) }.ok()?;
    Some(CpuTimes {
        idle: ticks(idle),
        total: ticks(kernel) + ticks(user),
    })
}

#[tauri::command]
pub(crate) async fn get_system_metrics(
    state: tauri::State<'_, Metrics>,
    reset: bool,
) -> Result<SystemMetrics, String> {
    let mut previous = state.previous.lock().map_err(|e| e.to_string())?;
    let now = cpu_times();
    let cpu = if reset {
        None
    } else {
        now.zip(*previous)
            .and_then(|(current, last)| current.usage_since(last))
    };
    *previous = now;
    Ok(SystemMetrics {
        cpu,
        topology: *state.topology.get_or_init(topology),
        memory: memory(),
    })
}

#[derive(Serialize)]
pub(crate) struct GpuMetrics {
    name: Option<String>,
    usage: Option<f64>,
    available: bool,
}

fn adapter_names() -> BTreeMap<AdapterId, String> {
    let mut names = BTreeMap::new();
    let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
        return names;
    };
    for index in 0.. {
        let Ok(adapter) = (unsafe { factory.EnumAdapters1(index) }) else {
            break;
        };
        let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
            continue;
        };
        if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
            continue;
        }
        let id = (desc.AdapterLuid.HighPart as u64) << 32 | u64::from(desc.AdapterLuid.LowPart);
        let name = String::from_utf16_lossy(&desc.Description);
        names.insert(id, name.trim_end_matches('\0').trim().to_owned());
    }
    names
}

struct Query {
    handle: PDH_HQUERY,
    counter: PDH_HCOUNTER,
    buffer: Vec<PDH_FMT_COUNTERVALUE_ITEM_W>,
}

// PDH query handles are process-wide. Only the owning sampler accesses them,
// under its mutex, including when the blocking worker changes between polls.
unsafe impl Send for Query {}

impl Drop for Query {
    fn drop(&mut self) {
        unsafe {
            PdhCloseQuery(self.handle);
        }
    }
}

impl Query {
    fn open() -> Option<Self> {
        let mut handle = PDH_HQUERY::default();
        if unsafe { PdhOpenQueryW(PCWSTR::null(), 0, &mut handle) } != 0 {
            return None;
        }
        let mut query = Self {
            handle,
            counter: PDH_HCOUNTER::default(),
            buffer: Vec::new(),
        };
        let path = w!(r"\GPU Engine(*)\Utilization Percentage");
        let status = unsafe { PdhAddEnglishCounterW(handle, path, 0, &mut query.counter) };
        (status == 0).then_some(query)
    }

    fn loads(&mut self) -> Option<Loads> {
        type Item = PDH_FMT_COUNTERVALUE_ITEM_W;
        // PDH writes an aligned array followed by the strings referenced by szName.
        for _ in 0..2 {
            let (mut bytes, mut count) = (0, 0);
            let status = unsafe {
                PdhGetFormattedCounterArrayW(
                    self.counter,
                    PDH_FMT_DOUBLE,
                    &mut bytes,
                    &mut count,
                    None,
                )
            };
            if status != PDH_MORE_DATA || bytes == 0 {
                return None;
            }
            let needed = (bytes as usize).div_ceil(size_of::<Item>());
            if self.buffer.len() < needed {
                self.buffer.resize(needed, Item::default());
            }
            let status = unsafe {
                PdhGetFormattedCounterArrayW(
                    self.counter,
                    PDH_FMT_DOUBLE,
                    &mut bytes,
                    &mut count,
                    Some(self.buffer.as_mut_ptr()),
                )
            };
            if status == PDH_MORE_DATA {
                continue;
            }
            if status != 0 {
                return None;
            }
            let samples = self
                .buffer
                .get(..count as usize)?
                .iter()
                .filter_map(|item| {
                    if !matches!(
                        item.FmtValue.CStatus,
                        PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
                    ) || item.szName.is_null()
                    {
                        return None;
                    }
                    // Names remain valid until self.buffer is overwritten.
                    // PDH_FMT_DOUBLE selects the union field.
                    unsafe {
                        let key = engine_id_utf16(item.szName.as_wide())?;
                        Some((key, item.FmtValue.Anonymous.doubleValue))
                    }
                });
            return Some(busiest_engines_parsed(samples));
        }
        None
    }
}

struct GpuSampler {
    query: Option<Query>,
    names: BTreeMap<AdapterId, String>,
    selector: Selector,
}

impl GpuSampler {
    fn new() -> Self {
        Self {
            query: Query::open(),
            names: adapter_names(),
            selector: Selector::default(),
        }
    }

    fn sample(&mut self, first: bool) -> GpuMetrics {
        let mut result = GpuMetrics {
            name: self.names.values().next().cloned(),
            usage: None,
            available: false,
        };
        let Some(query) = &mut self.query else {
            return result;
        };
        if unsafe { PdhCollectQueryData(query.handle) } != 0 {
            return result;
        }
        if first {
            result.available = true;
            return result;
        }
        let Some(loads) = query.loads() else {
            return result;
        };
        let Some(id) = self.selector.select(&loads) else {
            return result;
        };
        result.name = self.names.get(&id).cloned();
        result.usage = loads.get(&id).copied();
        result.available = true;
        result
    }
}

#[tauri::command]
pub(crate) async fn get_gpu_metrics(
    state: tauri::State<'_, Metrics>,
    reset: bool,
) -> Result<GpuMetrics, String> {
    let gpu = Arc::clone(&state.gpu);
    tauri::async_runtime::spawn_blocking(move || {
        let mut sampler = gpu.lock().map_err(|e| e.to_string())?;
        let first = reset || sampler.is_none();
        if reset {
            *sampler = None;
        }
        let result = sampler.get_or_insert_with(GpuSampler::new).sample(first);
        if !result.available {
            *sampler = None;
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}
