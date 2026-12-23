export type EdgeSide = 'left' | 'right';
export type EdgeModule = 'news' | 'trending' | 'cloud';

export interface EdgePillPlacement {
  side: EdgeSide;
  yRatio: number;
}

export interface EdgePillsLayout {
  news: EdgePillPlacement;
  trending: EdgePillPlacement;
  cloud: EdgePillPlacement;
}

export interface ResolvedPillPosition {
  module: EdgeModule;
  side: EdgeSide;
  y: number;
  height: number;
  yRatio: number;
}

export const EDGE_MODULES: readonly EdgeModule[] = ['news', 'trending', 'cloud'];

export const EDGE_MODULE_META: Record<EdgeModule, { title: string; height: number }> = {
  news: { title: '每日新闻', height: 132 },
  trending: { title: 'GitHub 热榜', height: 180 },
  cloud: { title: '云匣', height: 100 },
};

const PREVIEW_STORAGE_KEY = 'jarvis.edgePills.v2';

export function defaultEdgePillsLayout(): EdgePillsLayout {
  return {
    news: { side: 'right', yRatio: 0.20 },
    trending: { side: 'right', yRatio: 0.42 },
    cloud: { side: 'right', yRatio: 0.64 },
  };
}

export function normalizeSide(value: unknown, fallback: EdgeSide = 'right'): EdgeSide {
  return value === 'left' || value === 'right' ? value : fallback;
}

export function normalizeRatio(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

export function normalizeEdgePillsLayout(raw: unknown): EdgePillsLayout {
  const base = defaultEdgePillsLayout();
  if (!raw || typeof raw !== 'object') return base;
  const src = raw as Record<string, unknown>;
  const pick = (key: EdgeModule): EdgePillPlacement => {
    const item = src[key] && typeof src[key] === 'object' ? src[key] as Record<string, unknown> : {};
    return {
      side: normalizeSide(item.side, base[key].side),
      yRatio: normalizeRatio(item.yRatio, base[key].yRatio),
    };
  };
  return {
    news: pick('news'),
    trending: pick('trending'),
    cloud: pick('cloud'),
  };
}

export function loadPreviewEdgePills(): EdgePillsLayout {
  try {
    return normalizeEdgePillsLayout(JSON.parse(localStorage.getItem(PREVIEW_STORAGE_KEY) ?? 'null'));
  } catch {
    return defaultEdgePillsLayout();
  }
}

export function savePreviewEdgePills(layout: EdgePillsLayout): boolean {
  try {
    localStorage.setItem(PREVIEW_STORAGE_KEY, JSON.stringify(normalizeEdgePillsLayout(layout)));
    return true;
  } catch {
    return false;
  }
}

export interface ResolveEdgeOptions {
  workHeight: number;
  topMargin?: number;
  bottomMargin?: number;
  gap?: number;
  heights?: Partial<Record<EdgeModule, number>>;
  priority?: EdgeModule | null;
}

/**
 * Resolves vertical non-overlapping coordinates for all left/right docked edge pills.
 * Guarantees pills stay within [topMargin, workHeight - bottomMargin] without colliding.
 */
export function resolveEdgePillsLayout(
  layout: EdgePillsLayout,
  options: ResolveEdgeOptions,
): Record<EdgeModule, ResolvedPillPosition> {
  const topMargin = options.topMargin ?? 24;
  const bottomMargin = options.bottomMargin ?? 24;
  const gap = options.gap ?? 12;
  const minY = topMargin;
  const maxBottom = Math.max(minY + 120, options.workHeight - bottomMargin);

  const output = {} as Record<EdgeModule, ResolvedPillPosition>;

  for (const side of ['left', 'right'] as const) {
    const items = EDGE_MODULES
      .filter(mod => layout[mod].side === side)
      .map(mod => {
        const h = options.heights?.[mod] ?? EDGE_MODULE_META[mod].height;
        const span = Math.max(0, maxBottom - minY - h);
        const ratio = normalizeRatio(layout[mod].yRatio, 0.25);
        const targetY = minY + Math.round(ratio * span);
        return { module: mod, height: h, targetY, y: targetY };
      });

    items.sort((a, b) => {
      if (a.targetY !== b.targetY) return a.targetY - b.targetY;
      if (options.priority === a.module) return -1;
      if (options.priority === b.module) return 1;
      return 0;
    });

    // Forward pass: push downward to eliminate overlaps
    for (let i = 0; i < items.length; i++) {
      const floorY = i === 0 ? minY : items[i - 1].y + items[i - 1].height + gap;
      items[i].y = Math.max(items[i].targetY, floorY);
    }

    // Backward pass: clamp within bottom bound and pull upward if overflowing
    for (let i = items.length - 1; i >= 0; i--) {
      const ceilingBottom = i === items.length - 1 ? maxBottom : items[i + 1].y - gap;
      const maxTop = ceilingBottom - items[i].height;
      if (items[i].y > maxTop) items[i].y = maxTop;
    }

    // Final safety clamp to top bound
    for (let i = 0; i < items.length; i++) {
      const floorY = i === 0 ? minY : items[i - 1].y + items[i - 1].height + gap;
      if (items[i].y < floorY) items[i].y = floorY;
      const span = Math.max(1, maxBottom - minY - items[i].height);
      const yRatio = Math.max(0, Math.min(1, (items[i].y - minY) / span));
      output[items[i].module] = {
        module: items[i].module,
        side,
        y: Math.round(items[i].y),
        height: items[i].height,
        yRatio,
      };
    }
  }

  return output;
}

export function placementFromPointer(
  clientX: number,
  clientY: number,
  viewportWidth: number,
  workHeight: number,
  pillHeight: number,
  topMargin = 24,
  bottomMargin = 24,
): EdgePillPlacement {
  const side: EdgeSide = clientX < viewportWidth / 2 ? 'left' : 'right';
  const minY = topMargin;
  const maxBottom = Math.max(minY + pillHeight, workHeight - bottomMargin);
  const span = Math.max(1, maxBottom - minY - pillHeight);
  const clampedTop = Math.max(minY, Math.min(minY + span, clientY - pillHeight / 2));
  return {
    side,
    yRatio: Math.max(0, Math.min(1, (clampedTop - minY) / span)),
  };
}
