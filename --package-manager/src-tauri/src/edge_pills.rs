#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EdgeSide {
    Left,
    #[default]
    Right,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EdgeModule {
    News,
    Trending,
    Cloud,
}

impl EdgeModule {
    pub(crate) const ALL: [Self; 3] = [Self::News, Self::Trending, Self::Cloud];

    pub(crate) const fn pill_label(self) -> &'static str {
        match self {
            Self::News => "pill-news",
            Self::Trending => "pill-trending",
            Self::Cloud => "pill-cloud",
        }
    }

    pub(crate) const fn window_label(self) -> &'static str {
        match self {
            Self::News => "win-news",
            Self::Trending => "win-trending",
            Self::Cloud => "win-cloud",
        }
    }

    pub(crate) const fn key(self) -> &'static str {
        match self {
            Self::News => "news",
            Self::Trending => "trending",
            Self::Cloud => "cloud",
        }
    }

    pub(crate) const fn display_title(self) -> &'static str {
        match self {
            Self::News => "每日新闻",
            Self::Trending => "GitHub 热榜",
            Self::Cloud => "云匣",
        }
    }

    /// Logical CSS size (width, height) of the transparent edge-pill window,
    /// including outer shadow margin on the desktop-facing sides.
    pub(crate) const fn logical_size(self) -> (u32, u32) {
        match self {
            Self::News => (52, 148),
            Self::Trending => (52, 196),
            Self::Cloud => (52, 116),
        }
    }

    pub(crate) fn from_key(key: &str) -> Option<Self> {
        match key {
            "news" => Some(Self::News),
            "trending" => Some(Self::Trending),
            "cloud" => Some(Self::Cloud),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct EdgePillPlacement {
    pub(crate) side: EdgeSide,
    /// Normalized vertical position in [0.0, 1.0] within the usable vertical track.
    pub(crate) y_ratio: f64,
}

impl Default for EdgePillPlacement {
    fn default() -> Self {
        Self {
            side: EdgeSide::Right,
            y_ratio: 0.25,
        }
    }
}

impl EdgePillPlacement {
    pub(crate) fn sanitized(mut self) -> Self {
        if !self.y_ratio.is_finite() {
            self.y_ratio = 0.25;
        }
        self.y_ratio = self.y_ratio.clamp(0.0, 1.0);
        self
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct EdgePillsLayout {
    pub(crate) news: EdgePillPlacement,
    pub(crate) trending: EdgePillPlacement,
    pub(crate) cloud: EdgePillPlacement,
}

impl Default for EdgePillsLayout {
    fn default() -> Self {
        Self {
            news: EdgePillPlacement {
                side: EdgeSide::Right,
                y_ratio: 0.20,
            },
            trending: EdgePillPlacement {
                side: EdgeSide::Right,
                y_ratio: 0.42,
            },
            cloud: EdgePillPlacement {
                side: EdgeSide::Right,
                y_ratio: 0.64,
            },
        }
    }
}

impl EdgePillsLayout {
    pub(crate) fn sanitized(mut self) -> Self {
        self.news = self.news.sanitized();
        self.trending = self.trending.sanitized();
        self.cloud = self.cloud.sanitized();
        self
    }

    pub(crate) fn get(&self, module: EdgeModule) -> EdgePillPlacement {
        match module {
            EdgeModule::News => self.news,
            EdgeModule::Trending => self.trending,
            EdgeModule::Cloud => self.cloud,
        }
    }

    pub(crate) fn set(&mut self, module: EdgeModule, placement: EdgePillPlacement) {
        let clean = placement.sanitized();
        match module {
            EdgeModule::News => self.news = clean,
            EdgeModule::Trending => self.trending = clean,
            EdgeModule::Cloud => self.cloud = clean,
        }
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
pub(crate) struct ResolvedPillRect {
    pub(crate) module: EdgeModule,
    pub(crate) side: EdgeSide,
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) y_ratio: f64,
}

const LOGICAL_TOP_MARGIN: f64 = 18.0;
const LOGICAL_BOTTOM_MARGIN: f64 = 24.0;
const LOGICAL_GAP: f64 = 6.0;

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

/// Converts a physical screen cursor coordinate into an updated `(EdgeSide, y_ratio)`
/// clamped strictly to the left or right edge of the primary work area.
pub(crate) fn placement_from_cursor(
    area: WorkAreaRect,
    scale_factor: f64,
    module: EdgeModule,
    cursor_x: i32,
    cursor_y: i32,
) -> EdgePillPlacement {
    let mid_x = area.x + (area.width as i32) / 2;
    let side = if cursor_x < mid_x {
        EdgeSide::Left
    } else {
        EdgeSide::Right
    };
    let (_, logical_h) = module.logical_size();
    let pill_h = scaled_px(logical_h as f64, scale_factor);
    let (min_y, max_bottom) = usable_vertical_bounds(area, scale_factor);
    let span = (max_bottom - min_y - pill_h).max(1);
    let target_top = (cursor_y - pill_h / 2).clamp(min_y, min_y + span);
    let y_ratio = ((target_top - min_y) as f64 / span as f64).clamp(0.0, 1.0);
    EdgePillPlacement { side, y_ratio }
}

/// Computes non-overlapping left/right edge positions for all 3 edge pills in physical pixels.
pub(crate) fn resolve_edge_pills_layout(
    area: WorkAreaRect,
    layout: &EdgePillsLayout,
    scale_factor: f64,
    priority: Option<EdgeModule>,
) -> [ResolvedPillRect; 3] {
    let mut results = [None; 3];
    for side in [EdgeSide::Left, EdgeSide::Right] {
        resolve_side(area, layout, scale_factor, side, priority, &mut results);
    }
    [
        results[0].expect("news pill resolved"),
        results[1].expect("trending pill resolved"),
        results[2].expect("cloud pill resolved"),
    ]
}

fn module_slot(module: EdgeModule) -> usize {
    match module {
        EdgeModule::News => 0,
        EdgeModule::Trending => 1,
        EdgeModule::Cloud => 2,
    }
}

fn resolve_side(
    area: WorkAreaRect,
    layout: &EdgePillsLayout,
    scale_factor: f64,
    side: EdgeSide,
    priority: Option<EdgeModule>,
    out: &mut [Option<ResolvedPillRect>; 3],
) {
    struct Item {
        module: EdgeModule,
        w: i32,
        h: i32,
        target_y: i32,
        y: i32,
    }

    let (min_y, max_bottom) = usable_vertical_bounds(area, scale_factor);
    let gap = scaled_px(LOGICAL_GAP, scale_factor).max(2);

    let mut items: Vec<Item> = EdgeModule::ALL
        .into_iter()
        .filter(|m| layout.get(*m).side == side)
        .map(|module| {
            let placement = layout.get(module).sanitized();
            let (lw, lh) = module.logical_size();
            let w = scaled_px(lw as f64, scale_factor).max(24);
            let h = scaled_px(lh as f64, scale_factor).max(48);
            let span = (max_bottom - min_y - h).max(0);
            let target_y = min_y + (placement.y_ratio * span as f64).round() as i32;
            Item {
                module,
                w,
                h,
                target_y,
                y: target_y,
            }
        })
        .collect();

    if items.is_empty() {
        return;
    }

    items.sort_by(|a, b| {
        a.target_y.cmp(&b.target_y).then_with(|| {
            let a_prio = priority == Some(a.module);
            let b_prio = priority == Some(b.module);
            b_prio.cmp(&a_prio)
        })
    });

    // Forward pass: push downward to eliminate overlaps.
    for i in 0..items.len() {
        let floor_y = if i == 0 {
            min_y
        } else {
            items[i - 1].y + items[i - 1].h + gap
        };
        items[i].y = items[i].target_y.max(floor_y);
    }

    // Backward pass: clamp to bottom bound and pull upward if needed.
    for i in (0..items.len()).rev() {
        let ceiling_bottom = if i + 1 == items.len() {
            max_bottom
        } else {
            items[i + 1].y - gap
        };
        let max_top = ceiling_bottom - items[i].h;
        if items[i].y > max_top {
            items[i].y = max_top;
        }
    }

    // Final safety clamp to top bound.
    for i in 0..items.len() {
        let floor_y = if i == 0 {
            min_y
        } else {
            items[i - 1].y + items[i - 1].h + gap
        };
        if items[i].y < floor_y {
            items[i].y = floor_y;
        }
    }

    for item in items {
        let x = match side {
            EdgeSide::Left => area.x,
            EdgeSide::Right => area.x + area.width as i32 - item.w,
        };
        let span = (max_bottom - min_y - item.h).max(1);
        let y_ratio = ((item.y - min_y) as f64 / span as f64).clamp(0.0, 1.0);
        out[module_slot(item.module)] = Some(ResolvedPillRect {
            module: item.module,
            side,
            x,
            y: item.y,
            width: item.w as u32,
            height: item.h as u32,
            y_ratio,
        });
    }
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
    fn default_layout_docks_all_pills_on_right_without_overlap() {
        let layout = EdgePillsLayout::default();
        let resolved = resolve_edge_pills_layout(AREA_1080P, &layout, 1.0, None);
        for pill in &resolved {
            assert_eq!(pill.side, EdgeSide::Right);
            assert_eq!(pill.x + pill.width as i32, 1920);
        }
        assert!(resolved[0].y + resolved[0].height as i32 <= resolved[1].y);
        assert!(resolved[1].y + resolved[1].height as i32 <= resolved[2].y);
    }

    #[test]
    fn overlapping_pills_on_same_edge_auto_separate_within_bounds() {
        let layout = EdgePillsLayout {
            news: EdgePillPlacement {
                side: EdgeSide::Left,
                y_ratio: 0.98,
            },
            trending: EdgePillPlacement {
                side: EdgeSide::Left,
                y_ratio: 0.98,
            },
            cloud: EdgePillPlacement {
                side: EdgeSide::Left,
                y_ratio: 0.98,
            },
        };
        let resolved =
            resolve_edge_pills_layout(AREA_1080P, &layout, 1.25, Some(EdgeModule::Cloud));
        let mut sorted = resolved.to_vec();
        sorted.sort_by_key(|p| p.y);
        for pill in &sorted {
            assert_eq!(pill.side, EdgeSide::Left);
            assert_eq!(pill.x, 0);
            assert!(pill.y >= 0);
            assert!(pill.y + pill.height as i32 <= AREA_1080P.height as i32);
        }
        assert!(sorted[0].y + (sorted[0].height as i32) < sorted[1].y);
        assert!(sorted[1].y + (sorted[1].height as i32) < sorted[2].y);
    }

    #[test]
    fn cursor_switches_side_across_screen_midpoint_and_clamps_y() {
        let left = placement_from_cursor(AREA_1080P, 1.0, EdgeModule::News, 120, -200);
        assert_eq!(left.side, EdgeSide::Left);
        assert_eq!(left.y_ratio, 0.0);

        let right = placement_from_cursor(AREA_1080P, 1.0, EdgeModule::Cloud, 1800, 3000);
        assert_eq!(right.side, EdgeSide::Right);
        assert_eq!(right.y_ratio, 1.0);
    }
}
