export type HudVisibility = 'active' | 'throttled' | 'paused';
export type MetricSource = 'system' | 'gpu';

export const ACTIVE_FPS = 30;
export const THROTTLED_FPS = 12;
export const ACTIVE_FRAME_MS = 1000 / ACTIVE_FPS;
export const THROTTLED_FRAME_MS = 1000 / THROTTLED_FPS;
export const FRAME_JITTER_MS = 1.5;

export const METRIC_INTERVALS = {
  system: { active: 2000, throttled: 5000 },
  gpu: { active: 2500, throttled: 5000 },
  retry: 30000,
} as const;

export function normalizeVisibility(value: unknown): HudVisibility {
  if (value === 'paused' || value === true) return 'paused';
  if (value === 'throttled') return 'throttled';
  return 'active';
}

export function effectiveVisibility(documentHidden: boolean, hostVisibility: HudVisibility): HudVisibility {
  if (documentHidden || hostVisibility === 'paused') return 'paused';
  return hostVisibility;
}

export function targetFrameIntervalMs(visibility: HudVisibility): number {
  if (visibility === 'paused') return Infinity;
  return visibility === 'throttled' ? THROTTLED_FRAME_MS : ACTIVE_FRAME_MS;
}

export function shouldRenderFrame(now: number, lastDraw: number, minIntervalMs: number): boolean {
  if (!Number.isFinite(minIntervalMs)) return false;
  if (lastDraw <= 0) return true;
  return now - lastDraw >= minIntervalMs - FRAME_JITTER_MS;
}

export function bgDpr(): number {
  return 1;
}

export function coreDpr(devicePixelRatio = 1, stageScale = 1): number {
  return Math.min(devicePixelRatio || 1, 1.5) * Math.max(stageScale, 0.5);
}

export function metricPollInterval(source: MetricSource, visibility: HudVisibility, slowRetry: boolean): number {
  if (slowRetry) return METRIC_INTERVALS.retry;
  return visibility === 'throttled'
    ? METRIC_INTERVALS[source].throttled
    : METRIC_INTERVALS[source].active;
}
