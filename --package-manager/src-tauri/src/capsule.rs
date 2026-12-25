#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use serde::{Deserialize, Serialize};

/// Logical CSS size (width, height) of the lightweight side floating capsule window:
/// 36px capsule + 4px horizontal hover-slide headroom, and exact 96px vertical height
/// (zero drop-shadow margin).
pub(crate) const CAPSULE_LOGICAL_WIDTH: u32 = 40;
pub(crate) const CAPSULE_LOGICAL_HEIGHT: u32 = 96;

const LOGICAL_TOP_MARGIN: f64 = 24.0;
const LOGICAL_BOTTOM_MARGIN: f64 = 28.0;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EdgeSide {
    Left,
    #[default]
    Right,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct CapsuleConfig {
    pub(crate) enabled: bool,
    pub(crate) side: EdgeSide,
    /// Normalized vertical position in [0.0, 1.0] within the usable primary work area.
    pub(crate) y_ratio: f64,
}

impl Default for CapsuleConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            side: EdgeSide::Right,
            y_ratio: 0.38,
        }
    }
}

impl CapsuleConfig {
    pub(crate) fn sanitized(mut self) -> Self {
        if !self.y_ratio.is_finite() {
            self.y_ratio = 0.38;
        }
        self.y_ratio = self.y_ratio.clamp(0.0, 1.0);
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WorkAreaRect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct ResolvedCapsuleRect {
    pub(crate) side: EdgeSide,
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) y_ratio: f64,
}

fn scaled_px(logical: f64, scale_factor: f64) -> i32 {
    (logical * scale_factor.max(0.5)).round() as i32
}

fn usable_vertical_bounds(area: WorkAreaRect, scale_factor: f64) -> (i32, i32) {
    let min_y = area.y + scaled_px(LOGICAL_TOP_MARGIN, scale_factor);
    let max_bottom = area.y + area.height as i32 - scaled_px(LOGICAL_BOTTOM_MARGIN, scale_factor);
    if max_bottom <= min_y + 40 {
        (area.y, area.y + area.height as i32)
    } else {
        (min_y, max_bottom)
    }
}

/// Computes the physical screen rectangle for the side floating capsule docked on
/// the left or right edge of the primary work area.
pub(crate) fn resolve_capsule_rect(
    area: WorkAreaRect,
    config: CapsuleConfig,
    scale_factor: f64,
) -> ResolvedCapsuleRect {
    let clean = config.sanitized();
    let w = scaled_px(CAPSULE_LOGICAL_WIDTH as f64, scale_factor).max(28);
    let h = scaled_px(CAPSULE_LOGICAL_HEIGHT as f64, scale_factor).max(64);
    let (min_y, max_bottom) = usable_vertical_bounds(area, scale_factor);
    let span = (max_bottom - min_y - h).max(0);
    let y = (min_y + (clean.y_ratio * span as f64).round() as i32).clamp(min_y, min_y + span);
    let x = match clean.side {
        EdgeSide::Left => area.x,
        EdgeSide::Right => area.x + area.width as i32 - w,
    };
    let normalized_ratio = if span > 0 {
        ((y - min_y) as f64 / span as f64).clamp(0.0, 1.0)
    } else {
        0.0
    };
    ResolvedCapsuleRect {
        side: clean.side,
        x,
        y,
        width: w as u32,
        height: h as u32,
        y_ratio: normalized_ratio,
    }
}

/// Converts a physical screen cursor coordinate into an updated `CapsuleConfig`
/// snapped to either the left or right edge of the primary work area.
pub(crate) fn capsule_from_cursor(
    area: WorkAreaRect,
    scale_factor: f64,
    cursor_x: i32,
    cursor_y: i32,
    enabled: bool,
) -> CapsuleConfig {
    let mid_x = area.x + (area.width as i32) / 2;
    let side = if cursor_x < mid_x {
        EdgeSide::Left
    } else {
        EdgeSide::Right
    };
    let h = scaled_px(CAPSULE_LOGICAL_HEIGHT as f64, scale_factor).max(64);
    let (min_y, max_bottom) = usable_vertical_bounds(area, scale_factor);
    let span = (max_bottom - min_y - h).max(1);
    let target_top = (cursor_y - h / 2).clamp(min_y, min_y + span);
    let y_ratio = ((target_top - min_y) as f64 / span as f64).clamp(0.0, 1.0);
    CapsuleConfig {
        enabled,
        side,
        y_ratio,
    }
}

/// Maps Windows `QUERY_USER_NOTIFICATION_STATE` integer values to whether a fullscreen
/// game, video, screensaver, or presentation is active and the side capsule should hide.
///
/// Official Win32 enum values:
/// - `1` (`QUNS_NOT_PRESENT`) — locked / screensaver
/// - `2` (`QUNS_BUSY`) — fullscreen app active
/// - `3` (`QUNS_RUNNING_D3D_FULL_SCREEN`) — fullscreen Direct3D game
/// - `4` (`QUNS_PRESENTATION_MODE`) — presentation mode
/// - `5` (`QUNS_ACCEPTS_NOTIFICATIONS`) — normal desktop
/// - `6` (`QUNS_QUIET_TIME`) — quiet time
/// - `7` (`QUNS_APP`) — Store app active
pub(crate) const fn is_fullscreen_notification_state(state_code: i32) -> bool {
    matches!(state_code, 2 | 3 | 4)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AREA_1080P: WorkAreaRect = WorkAreaRect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1032,
    };

    #[test]
    fn default_capsule_docks_cleanly_on_right_edge() {
        let cfg = CapsuleConfig::default();
        let rect = resolve_capsule_rect(AREA_1080P, cfg, 1.0);
        assert!(cfg.enabled);
        assert_eq!(rect.side, EdgeSide::Right);
        assert_eq!(rect.width, CAPSULE_LOGICAL_WIDTH);
        assert_eq!(rect.height, CAPSULE_LOGICAL_HEIGHT);
        assert_eq!(rect.x + rect.width as i32, 1920);
        assert!(rect.y >= 24);
        assert!(rect.y + rect.height as i32 <= 1032 - 28);
    }

    #[test]
    fn capsule_sanitizes_invalid_ratios_and_scales_with_dpi() {
        let nan_cfg = CapsuleConfig {
            enabled: true,
            side: EdgeSide::Left,
            y_ratio: f64::NAN,
        };
        let rect = resolve_capsule_rect(AREA_1080P, nan_cfg, 1.5);
        assert_eq!(rect.side, EdgeSide::Left);
        assert_eq!(rect.x, 0);
        assert_eq!(
            rect.width,
            (CAPSULE_LOGICAL_WIDTH as f64 * 1.5).round() as u32
        );
        assert_eq!(
            rect.height,
            (CAPSULE_LOGICAL_HEIGHT as f64 * 1.5).round() as u32
        );
        assert!((rect.y_ratio - 0.38).abs() < 0.01);
    }

    #[test]
    fn cursor_switches_side_across_midpoint_and_clamps_vertical_bounds() {
        let left_top = capsule_from_cursor(AREA_1080P, 1.0, 200, -100, true);
        assert_eq!(left_top.side, EdgeSide::Left);
        assert_eq!(left_top.y_ratio, 0.0);
        assert!(left_top.enabled);

        let right_bottom = capsule_from_cursor(AREA_1080P, 1.25, 1600, 4000, false);
        assert_eq!(right_bottom.side, EdgeSide::Right);
        assert_eq!(right_bottom.y_ratio, 1.0);
        assert!(!right_bottom.enabled);
    }

    #[test]
    fn classifies_windows_notification_states_for_fullscreen_auto_hide() {
        assert!(!is_fullscreen_notification_state(1));
        assert!(is_fullscreen_notification_state(2));
        assert!(is_fullscreen_notification_state(3));
        assert!(is_fullscreen_notification_state(4));
        assert!(!is_fullscreen_notification_state(5));
        assert!(!is_fullscreen_notification_state(6));
        assert!(!is_fullscreen_notification_state(7));
    }
}
