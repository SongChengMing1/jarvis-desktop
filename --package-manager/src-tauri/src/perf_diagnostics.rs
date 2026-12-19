#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HudProcessMetrics {
    pub process_count: usize,
    pub host_working_set_bytes: u64,
    pub webview_working_set_bytes: u64,
    pub total_working_set_bytes: u64,
    pub total_private_bytes: u64,
    pub cpu_percent: Option<f64>,
    pub logical_cpus: u32,
}

/// Collects `root_pid` and all descendant PIDs from `(pid, parent_pid)` edges.
/// Uses a visited set to remain safe against PID reuse cycles.
pub(crate) fn collect_descendant_pids(root_pid: u32, edges: &[(u32, u32)]) -> Vec<u32> {
    if root_pid == 0 {
        return Vec::new();
    }
    let mut children: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for &(pid, parent_pid) in edges {
        if pid != 0 && parent_pid != 0 {
            children.entry(parent_pid).or_default().push(pid);
        }
    }

    let mut visited = BTreeSet::new();
    let mut queue = VecDeque::new();
    let mut result = Vec::new();
    visited.insert(root_pid);
    queue.push_back(root_pid);

    while let Some(current) = queue.pop_front() {
        result.push(current);
        if let Some(list) = children.get(&current) {
            for &child in list {
                if visited.insert(child) {
                    queue.push_back(child);
                }
            }
        }
    }
    result
}

/// Normalizes process-tree CPU time delta (in 100ns ticks) over wall-clock delta
/// and logical CPU count, returning a percentage clamped to `0.0..=100.0`.
pub(crate) fn compute_tree_cpu_percent(
    delta_proc_100ns: u64,
    delta_wall_100ns: u64,
    logical_cpus: u32,
) -> Option<f64> {
    if delta_wall_100ns == 0 || logical_cpus == 0 {
        return None;
    }
    let capacity = f64::from(logical_cpus) * delta_wall_100ns as f64;
    let pct = 100.0 * (delta_proc_100ns as f64) / capacity;
    Some(pct.clamp(0.0, 100.0))
}

#[cfg(target_os = "windows")]
pub(crate) mod native {
    use super::{HudProcessMetrics, collect_descendant_pids, compute_tree_cpu_percent};
    use std::{
        collections::BTreeMap,
        mem::size_of,
        sync::{Arc, Mutex},
        time::Instant,
    };
    use windows::Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
            SystemInformation::{GetSystemInfo, SYSTEM_INFO},
            Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        },
    };

    struct CpuSample {
        taken_at: Instant,
        ticks_by_pid: BTreeMap<u32, u64>,
    }

    #[derive(Clone, Default)]
    pub(crate) struct PerfDiagnosticsState {
        previous: Arc<Mutex<Option<CpuSample>>>,
    }

    struct OwnedHandle(HANDLE);

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() && !self.0.0.is_null() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    fn filetime_to_u64(ft: FILETIME) -> u64 {
        (u64::from(ft.dwHighDateTime) << 32) | u64::from(ft.dwLowDateTime)
    }

    fn logical_cpu_count() -> u32 {
        let mut info = SYSTEM_INFO::default();
        unsafe { GetSystemInfo(&mut info) };
        info.dwNumberOfProcessors.max(1)
    }

    fn snapshot_process_edges() -> Result<Vec<(u32, u32)>, String> {
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }
            .map_err(|error| format!("无法创建进程快照（{error}）"))?;
        if raw == INVALID_HANDLE_VALUE {
            return Err("无法创建进程快照（句柄无效）".into());
        }
        let snapshot = OwnedHandle(raw);

        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut edges = Vec::with_capacity(256);
        if unsafe { Process32FirstW(snapshot.0, &mut entry) }.is_ok() {
            loop {
                edges.push((entry.th32ProcessID, entry.th32ParentProcessID));
                if unsafe { Process32NextW(snapshot.0, &mut entry) }.is_err() {
                    break;
                }
            }
        }
        Ok(edges)
    }

    fn sample_process_tree(
        previous: &Mutex<Option<CpuSample>>,
    ) -> Result<HudProcessMetrics, String> {
        let root_pid = std::process::id();
        let edges = snapshot_process_edges()?;
        let pids = collect_descendant_pids(root_pid, &edges);
        let now = Instant::now();
        let logical_cpus = logical_cpu_count();

        let mut host_ws = 0u64;
        let mut webview_ws = 0u64;
        let mut total_private = 0u64;
        let mut process_count = 0usize;
        let mut ticks_by_pid = BTreeMap::new();

        for pid in pids {
            let Ok(raw_handle) =
                (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
            else {
                continue;
            };
            let handle = OwnedHandle(raw_handle);
            process_count += 1;

            let mut counters = PROCESS_MEMORY_COUNTERS_EX {
                cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
                ..Default::default()
            };
            let mem_ok = unsafe {
                GetProcessMemoryInfo(
                    handle.0,
                    (&mut counters as *mut PROCESS_MEMORY_COUNTERS_EX).cast(),
                    counters.cb,
                )
            }
            .is_ok();
            if mem_ok {
                let ws = counters.WorkingSetSize as u64;
                let private = counters.PrivateUsage as u64;
                if pid == root_pid {
                    host_ws = host_ws.saturating_add(ws);
                } else {
                    webview_ws = webview_ws.saturating_add(ws);
                }
                total_private = total_private.saturating_add(private);
            }

            let mut creation = FILETIME::default();
            let mut exit = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            if unsafe {
                GetProcessTimes(handle.0, &mut creation, &mut exit, &mut kernel, &mut user)
            }
            .is_ok()
            {
                let total_ticks = filetime_to_u64(kernel).saturating_add(filetime_to_u64(user));
                ticks_by_pid.insert(pid, total_ticks);
            }
        }

        let cpu_percent = {
            let mut prev_guard = previous.lock().map_err(|error| error.to_string())?;
            let computed = prev_guard.as_ref().and_then(|prev| {
                let wall_ns = now.saturating_duration_since(prev.taken_at).as_nanos();
                let wall_100ns = (wall_ns / 100) as u64;
                let mut delta_proc = 0u64;
                for (&pid, &curr_ticks) in &ticks_by_pid {
                    if let Some(&prev_ticks) = prev.ticks_by_pid.get(&pid) {
                        delta_proc =
                            delta_proc.saturating_add(curr_ticks.saturating_sub(prev_ticks));
                    }
                }
                compute_tree_cpu_percent(delta_proc, wall_100ns, logical_cpus)
            });
            *prev_guard = Some(CpuSample {
                taken_at: now,
                ticks_by_pid,
            });
            computed
        };

        Ok(HudProcessMetrics {
            process_count,
            host_working_set_bytes: host_ws,
            webview_working_set_bytes: webview_ws,
            total_working_set_bytes: host_ws.saturating_add(webview_ws),
            total_private_bytes: total_private,
            cpu_percent,
            logical_cpus,
        })
    }

    #[tauri::command]
    pub(crate) async fn get_hud_process_metrics(
        state: tauri::State<'_, PerfDiagnosticsState>,
    ) -> Result<HudProcessMetrics, String> {
        let previous = Arc::clone(&state.previous);
        tauri::async_runtime::spawn_blocking(move || sample_process_tree(&previous))
            .await
            .map_err(|error| format!("无法采样进程性能（{error}）"))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_multilevel_descendants_and_guards_cycles() {
        let edges = [
            (100, 1),
            (200, 100),
            (201, 100),
            (300, 200),
            (301, 200),
            (100, 300), // Simulated PID reuse cycle
            (999, 1),   // Unrelated sibling process
            (0, 100),
        ];
        assert_eq!(
            collect_descendant_pids(100, &edges),
            vec![100, 200, 201, 300, 301]
        );
        assert_eq!(collect_descendant_pids(0, &edges), Vec::<u32>::new());
    }

    #[test]
    fn computes_normalized_tree_cpu_percent() {
        assert_eq!(compute_tree_cpu_percent(1_000_000, 0, 8), None);
        assert_eq!(compute_tree_cpu_percent(1_000_000, 10_000_000, 0), None);
        // 1 core busy for 1s on an 8-logical-core CPU = 12.5%.
        assert_eq!(
            compute_tree_cpu_percent(10_000_000, 10_000_000, 8),
            Some(12.5)
        );
        // 0.08 core busy for 1s on 8 logical cores = 1.0%.
        assert_eq!(compute_tree_cpu_percent(800_000, 10_000_000, 8), Some(1.0));
        // Clamped at 100%.
        assert_eq!(
            compute_tree_cpu_percent(999_000_000, 10_000_000, 4),
            Some(100.0)
        );
    }
}
