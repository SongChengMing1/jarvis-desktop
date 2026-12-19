export type HudVisibility = 'active' | 'throttled' | 'paused';
export type MetricSource = 'system' | 'gpu';
export type PerformanceMode = 'standard' | 'eco' | 'static';

export const ACTIVE_FPS = 30;
export const ECO_FPS = 15;
export const THROTTLED_FPS = 12;
export const ACTIVE_FRAME_MS = 1000 / ACTIVE_FPS;
export const ECO_FRAME_MS = 1000 / ECO_FPS;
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

export function normalizePerformanceMode(value: unknown): PerformanceMode {
  if (value === 'eco' || value === 'static') return value;
  return 'standard';
}

export function effectiveVisibility(
  documentHidden: boolean,
  hostVisibility: HudVisibility,
  autoOcclusionPause = true,
): HudVisibility {
  if (documentHidden) return 'paused';
  if (!autoOcclusionPause) return 'active';
  if (hostVisibility === 'paused') return 'paused';
  return hostVisibility;
}

export function targetFrameIntervalMs(
  visibility: HudVisibility,
  mode: PerformanceMode = 'standard',
): number {
  if (visibility === 'paused' || mode === 'static') return Infinity;
  if (visibility === 'throttled') return THROTTLED_FRAME_MS;
  return mode === 'eco' ? ECO_FRAME_MS : ACTIVE_FRAME_MS;
}

export function shouldRenderFrame(now: number, lastDraw: number, minIntervalMs: number): boolean {
  if (!Number.isFinite(minIntervalMs)) return false;
  if (lastDraw <= 0) return true;
  return now - lastDraw >= minIntervalMs - FRAME_JITTER_MS;
}

export const MAX_BG_PIXELS = 2560 * 1440;

export function bgDpr(): number {
  return 1;
}

export function bgCanvasScale(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 1;
  const pixels = width * height;
  if (pixels <= MAX_BG_PIXELS) return 1;
  return Math.max(0.5, Math.sqrt(MAX_BG_PIXELS / pixels));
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
