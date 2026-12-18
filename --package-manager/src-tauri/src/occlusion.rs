#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use serde::Serialize;

const COVER_TOLERANCE_PX: i32 = 4;
const SEAM_TOLERANCE_PX: i32 = 2;
const GRID_STEPS: i32 = 16;
const PAUSE_COVERAGE_PERCENT: usize = 95;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Bounds {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl Bounds {
    pub(crate) const fn is_empty(self) -> bool {
        self.right <= self.left || self.bottom <= self.top
    }

    pub(crate) const fn width(self) -> i64 {
        self.right as i64 - self.left as i64
    }

    pub(crate) const fn height(self) -> i64 {
        self.bottom as i64 - self.top as i64
    }

    pub(crate) const fn intersects(self, other: Self) -> bool {
        !self.is_empty()
            && !other.is_empty()
            && self.left < other.right
            && self.right > other.left
            && self.top < other.bottom
            && self.bottom > other.top
    }

    pub(crate) const fn covers_with_tolerance(self, target: Self, tolerance: i32) -> bool {
        !self.is_empty()
            && !target.is_empty()
            && self.left <= target.left + tolerance
            && self.top <= target.top + tolerance
            && self.right >= target.right - tolerance
            && self.bottom >= target.bottom - tolerance
    }

    const fn contains_expanded(self, x: i32, y: i32, pad: i32) -> bool {
        x >= self.left.saturating_sub(pad)
            && x <= self.right.saturating_add(pad)
            && y >= self.top.saturating_sub(pad)
            && y <= self.bottom.saturating_add(pad)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[repr(u8)]
pub(crate) enum HudVisibility {
    #[default]
    Active = 0,
    Throttled = 1,
    Paused = 2,
}

impl HudVisibility {
    pub(crate) const fn as_u8(self) -> u8 {
        self as u8
    }

    pub(crate) const fn from_u8(raw: u8) -> Self {
        match raw {
            1 => Self::Throttled,
            2 => Self::Paused,
            _ => Self::Active,
        }
    }

    pub(crate) const fn is_paused(self) -> bool {
        matches!(self, Self::Paused)
    }
}

/// Evaluates whether the desktop HUD should run at full rate, throttle down,
/// or pause completely based on the windows currently stacked above it.
pub(crate) fn evaluate_visibility(
    hud: Bounds,
    hud_or_desktop_focused: bool,
    occluders: &[Bounds],
) -> HudVisibility {
    if hud.is_empty() {
        return HudVisibility::Active;
    }

    let mut overlapping = false;
    for &rect in occluders {
        if !rect.intersects(hud) {
            continue;
        }
        overlapping = true;
        if rect.covers_with_tolerance(hud, COVER_TOLERANCE_PX) {
            return HudVisibility::Paused;
        }
    }

    if !overlapping {
        return HudVisibility::Active;
    }

    let w = hud.width();
    let h = hud.height();
    let total = (GRID_STEPS * GRID_STEPS) as usize;
    let mut covered = 0usize;

    for gy in 0..GRID_STEPS {
        let y = (hud.top as i64 + (h * (2 * gy as i64 + 1)) / (2 * GRID_STEPS as i64)) as i32;
        for gx in 0..GRID_STEPS {
            let x = (hud.left as i64 + (w * (2 * gx as i64 + 1)) / (2 * GRID_STEPS as i64)) as i32;
            if occluders
                .iter()
                .any(|rect| rect.contains_expanded(x, y, SEAM_TOLERANCE_PX))
            {
                covered += 1;
            }
        }
    }

    if covered * 100 >= total * PAUSE_COVERAGE_PERCENT {
        return HudVisibility::Paused;
    }

    if hud_or_desktop_focused {
        HudVisibility::Active
    } else {
        HudVisibility::Throttled
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HUD: Bounds = Bounds {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1040,
    };

    #[test]
    fn empty_desktop_is_active() {
        assert_eq!(evaluate_visibility(HUD, true, &[]), HudVisibility::Active);
        assert_eq!(evaluate_visibility(HUD, false, &[]), HudVisibility::Active);
    }

    #[test]
    fn maximized_and_fullscreen_windows_pause_hud() {
        let maximized = Bounds {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        let dpi_inset = Bounds {
            left: 2,
            top: 2,
            right: 1918,
            bottom: 1037,
        };
        let fullscreen = Bounds {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        };
        assert_eq!(
            evaluate_visibility(HUD, false, &[maximized]),
            HudVisibility::Paused
        );
        assert_eq!(
            evaluate_visibility(HUD, false, &[dpi_inset]),
            HudVisibility::Paused
        );
        assert_eq!(
            evaluate_visibility(HUD, false, &[fullscreen]),
            HudVisibility::Paused
        );
    }

    #[test]
    fn tiled_split_windows_pause_hud_even_with_small_seam() {
        let left_ide = Bounds {
            left: 0,
            top: 0,
            right: 959,
            bottom: 1040,
        };
        let right_browser = Bounds {
            left: 961,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        assert_eq!(
            evaluate_visibility(HUD, false, &[left_ide, right_browser]),
            HudVisibility::Paused
        );
    }

    #[test]
    fn focused_small_dialog_above_maximized_app_still_pauses() {
        let small_dialog = Bounds {
            left: 700,
            top: 300,
            right: 1200,
            bottom: 700,
        };
        assert_eq!(
            evaluate_visibility(HUD, false, &[small_dialog, HUD]),
            HudVisibility::Paused
        );
    }

    #[test]
    fn partial_overlap_throttles_when_backgrounded_and_activates_when_focused() {
        let floating = Bounds {
            left: 200,
            top: 100,
            right: 1400,
            bottom: 900,
        };
        assert_eq!(
            evaluate_visibility(HUD, false, &[floating]),
            HudVisibility::Throttled
        );
        assert_eq!(
            evaluate_visibility(HUD, true, &[floating]),
            HudVisibility::Active
        );
    }

    #[test]
    fn window_on_secondary_monitor_does_not_throttle_primary_hud() {
        let secondary = Bounds {
            left: 1920,
            top: 0,
            right: 3840,
            bottom: 1080,
        };
        assert_eq!(
            evaluate_visibility(HUD, false, &[secondary]),
            HudVisibility::Active
        );
    }

    #[test]
    fn visibility_roundtrips_through_u8() {
        for state in [
            HudVisibility::Active,
            HudVisibility::Throttled,
            HudVisibility::Paused,
        ] {
            assert_eq!(HudVisibility::from_u8(state.as_u8()), state);
        }
    }
}
