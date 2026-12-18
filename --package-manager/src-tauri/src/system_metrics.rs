use std::collections::BTreeMap;

#[cfg(target_os = "windows")]
pub(crate) mod native;

#[derive(Clone, Copy)]
struct CpuTimes {
    idle: u64,
    total: u64,
}

impl CpuTimes {
    fn usage_since(self, previous: Self) -> Option<f64> {
        let total = self.total.checked_sub(previous.total)?;
        let idle = self.idle.checked_sub(previous.idle)?;
        (total > 0).then(|| 100.0 * total.saturating_sub(idle) as f64 / total as f64)
    }
}

type AdapterId = u64;
type Loads = BTreeMap<AdapterId, f64>;

// pid_123_luid_0x00000000_0x0000abcd_phys_0_eng_1_engtype_3D
fn engine_id(name: &str) -> Option<(AdapterId, u32, u32)> {
    let (_, luid) = name.split_once("_luid_")?;
    let (luid, rest) = luid.split_once("_phys_")?;
    let (high, low) = luid.split_once('_')?;
    let hex = |s: &str| u32::from_str_radix(s.strip_prefix("0x")?, 16).ok();
    let id = (u64::from(hex(high)?) << 32) | u64::from(hex(low)?);
    let (physical, rest) = rest.split_once("_eng_")?;
    let (engine, _) = rest.split_once('_')?;
    Some((id, physical.parse().ok()?, engine.parse().ok()?))
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn engine_id_utf16(units: &[u16]) -> Option<(AdapterId, u32, u32)> {
    let mut ascii = [0u8; 192];
    if units.len() > ascii.len() {
        return None;
    }
    for (dst, &unit) in ascii.iter_mut().zip(units) {
        if unit > 0x7f {
            return None;
        }
        *dst = unit as u8;
    }
    let text = std::str::from_utf8(&ascii[..units.len()]).ok()?;
    engine_id(text)
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn busiest_engines_parsed(samples: impl Iterator<Item = ((AdapterId, u32, u32), f64)>) -> Loads {
    let mut engines = BTreeMap::new();
    for (key, value) in samples {
        if value.is_finite() && value >= 0.0 {
            *engines.entry(key).or_insert(0.0) += value;
        }
    }
    let mut loads = Loads::new();
    for ((id, _, _), usage) in engines {
        let load = loads.entry(id).or_default();
        *load = load.max(usage.min(100.0));
    }
    loads
}

#[cfg_attr(not(test), allow(dead_code))]
fn busiest_engines(samples: impl Iterator<Item = (String, f64)>) -> Loads {
    busiest_engines_parsed(
        samples.filter_map(|(name, value)| engine_id(&name).map(|key| (key, value))),
    )
}

#[derive(Default)]
struct Selector {
    current: Option<AdapterId>,
    challenger: Option<AdapterId>,
    streak: u8,
}

impl Selector {
    fn select(&mut self, loads: &Loads) -> Option<AdapterId> {
        let (&best, &peak) = loads.iter().max_by(|a, b| a.1.total_cmp(b.1))?;
        if let Some(current) = self.current
            && let Some(&usage) = loads.get(&current)
        {
            if peak - usage < 5.0 {
                self.challenger = None;
                return Some(current);
            }
            if self.challenger != Some(best) {
                self.challenger = Some(best);
                self.streak = 0;
            }
            self.streak += 1;
            if self.streak < 3 {
                return Some(current);
            }
        }
        self.challenger = None;
        self.current = Some(best);
        self.current
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_deltas_include_idle_in_total() {
        let first = CpuTimes {
            idle: 20,
            total: 80,
        };
        assert_eq!(first.usage_since(first), None);
        for (idle, expected) in [(20, 100.), (35, 25.), (40, 0.)] {
            assert_eq!(
                CpuTimes { idle, total: 100 }.usage_since(first),
                Some(expected)
            );
        }
    }

    #[test]
    fn sum_processes_per_engine_then_take_peak() {
        let samples = [
            (1, 2, 0, 25.),
            (2, 2, 0, 35.),
            (1, 2, 1, 45.),
            (3, 3, 0, 0.),
        ];
        let loads = busiest_engines(samples.into_iter().map(|(pid, id, engine, usage)| {
            (
                format!("pid_{pid}_luid_0x00000001_0x{id:08x}_phys_0_eng_{engine}_engtype_3D"),
                usage,
            )
        }));
        assert_eq!(loads, Loads::from([(0x100000002, 60.), (0x100000003, 0.)]));
        assert_eq!(engine_id("_Total"), None);
    }

    #[test]
    fn parses_utf16_engine_id_without_heap_strings() {
        let wide: Vec<u16> = "pid_42_luid_0x00000000_0x0000abcd_phys_0_eng_3_engtype_3D"
            .encode_utf16()
            .collect();
        assert_eq!(engine_id_utf16(&wide), Some((0xabcd, 0, 3)));
        let non_ascii: Vec<u16> = "pid_1_luid_中文".encode_utf16().collect();
        assert_eq!(engine_id_utf16(&non_ascii), None);
    }

    #[test]
    fn switch_requires_sustained_lead_unless_current_disappears() {
        let mut selector = Selector::default();
        for (a, b, selected) in [
            (20., 0., 1),
            (0., 90., 1),
            (10., 14., 1),
            (0., 50., 1),
            (0., 50., 1),
            (0., 50., 2),
        ] {
            assert_eq!(
                selector.select(&Loads::from([(1, a), (2, b)])),
                Some(selected)
            );
        }
        assert_eq!(selector.select(&Loads::from([(1, 0.)])), Some(1));
    }
}
