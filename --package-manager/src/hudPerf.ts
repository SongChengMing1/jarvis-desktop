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
export const ECO_MAX_BG_PIXELS = 1920 * 1080;

export function bgDpr(): number {
  return 1;
}

export function bgCanvasScale(
  width: number,
  height: number,
  mode: PerformanceMode = 'standard',
): number {
  if (width <= 0 || height <= 0) return 1;
  const maxPixels = mode === 'eco' ? ECO_MAX_BG_PIXELS : MAX_BG_PIXELS;
  const pixels = width * height;
  if (pixels <= maxPixels) return 1;
  return Math.max(0.5, Math.sqrt(maxPixels / pixels));
}

export function coreDpr(
  devicePixelRatio = 1,
  stageScale = 1,
  mode: PerformanceMode = 'standard',
): number {
  const cap = mode === 'eco' ? 1 : 1.5;
  return Math.min(devicePixelRatio || 1, cap) * Math.max(stageScale, 0.5);
}

export function scheduleDelayMs(minIntervalMs: number): number {
  if (!Number.isFinite(minIntervalMs) || minIntervalMs < 50) return 0;
  return Math.max(0, Math.floor(minIntervalMs - 18));
}

export function metricPollInterval(source: MetricSource, visibility: HudVisibility, slowRetry: boolean): number {
  if (slowRetry) return METRIC_INTERVALS.retry;
  return visibility === 'throttled'
    ? METRIC_INTERVALS[source].throttled
    : METRIC_INTERVALS[source].active;
}

export interface HudProcessMetrics {
  processCount: number;
  hostWorkingSetBytes: number;
  webviewWorkingSetBytes: number;
  totalWorkingSetBytes: number;
  totalPrivateBytes: number;
  cpuPercent: number | null;
  logicalCpus: number;
}

export interface PerfSnapshot {
  samples: number;
  fps: number;
  avgDrawMs: number;
  p95DrawMs: number;
  maxDrawMs: number;
  visibility: HudVisibility;
  mode: PerformanceMode;
}

export interface PerfBudgetCheck {
  ok: boolean;
  cpuOk: boolean | null;
  ramOk: boolean | null;
  fpsOk: boolean | null;
  ramMb: number | null;
  summary: string;
}

export const PERF_BUDGET = {
  activeCpuMax: 2.5,
  pausedCpuMax: 0.2,
  ramMbMax: 220,
  activeFpsMax: 31,
} as const;

export class PerfTracker {
  private readonly capacity: number;
  private readonly drawBuf: Float64Array;
  private readonly intervalBuf: Float64Array;
  private readonly sortBuf: Float64Array;
  private head = 0;
  private count = 0;

  constructor(capacity = 60) {
    this.capacity = Math.max(1, capacity);
    this.drawBuf = new Float64Array(this.capacity);
    this.intervalBuf = new Float64Array(this.capacity);
    this.sortBuf = new Float64Array(this.capacity);
  }

  record(drawMs: number, intervalMs: number): void {
    if (!Number.isFinite(drawMs) || drawMs < 0) return;
    this.drawBuf[this.head] = drawMs;
    this.intervalBuf[this.head] = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 0;
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
  }

  reset(): void {
    this.head = 0;
    this.count = 0;
  }

  snapshot(visibility: HudVisibility, mode: PerformanceMode): PerfSnapshot {
    if (this.count === 0) {
      return {
        samples: 0,
        fps: 0,
        avgDrawMs: 0,
        p95DrawMs: 0,
        maxDrawMs: 0,
        visibility,
        mode,
      };
    }

    let drawSum = 0;
    let maxDraw = 0;
    let intervalSum = 0;
    let intervalCount = 0;
    for (let i = 0; i < this.count; i++) {
      const d = this.drawBuf[i];
      drawSum += d;
      if (d > maxDraw) maxDraw = d;
      this.sortBuf[i] = d;
      const iv = this.intervalBuf[i];
      if (iv > 0) {
        intervalSum += iv;
        intervalCount++;
      }
    }

    const sorted = this.sortBuf.subarray(0, this.count);
    sorted.sort();
    const p95Index = Math.min(this.count - 1, Math.max(0, Math.ceil(this.count * 0.95) - 1));
    const avgInterval = intervalCount > 0 ? intervalSum / intervalCount : 0;

    return {
      samples: this.count,
      fps: avgInterval > 0 ? 1000 / avgInterval : 0,
      avgDrawMs: drawSum / this.count,
      p95DrawMs: sorted[p95Index],
      maxDrawMs: maxDraw,
      visibility,
      mode,
    };
  }
}

export function assessPerfBudget(
  snapshot: PerfSnapshot,
  processMetrics: HudProcessMetrics | null,
): PerfBudgetCheck {
  const ramMb = processMetrics ? processMetrics.totalWorkingSetBytes / (1024 * 1024) : null;
  const cpuMax = snapshot.visibility === 'paused' ? PERF_BUDGET.pausedCpuMax : PERF_BUDGET.activeCpuMax;
  const cpuOk = processMetrics && processMetrics.cpuPercent !== null
    ? processMetrics.cpuPercent <= cpuMax
    : null;
  const ramOk = ramMb !== null ? ramMb <= PERF_BUDGET.ramMbMax : null;
  const fpsOk = snapshot.samples > 0 && snapshot.mode !== 'static' && snapshot.visibility !== 'paused'
    ? snapshot.fps <= PERF_BUDGET.activeFpsMax
    : null;

  const issues: string[] = [];
  if (cpuOk === false) issues.push(`CPU > ${cpuMax}%`);
  if (ramOk === false) issues.push(`内存 > ${PERF_BUDGET.ramMbMax} MB`);
  if (fpsOk === false) issues.push(`FPS > ${PERF_BUDGET.activeFpsMax}`);

  return {
    ok: issues.length === 0,
    cpuOk,
    ramOk,
    fpsOk,
    ramMb,
    summary: issues.length === 0 ? '符合性能预算' : `超出预算：${issues.join('、')}`,
  };
}

const VISIBILITY_LABELS: Record<HudVisibility, string> = {
  active: '可见',
  throttled: '半遮挡',
  paused: '已暂停',
};

const MODE_LABELS: Record<PerformanceMode, string> = {
  standard: '标准 30Hz',
  eco: '省电 15Hz',
  static: '静态 0Hz',
};

export function formatPerfBadges(
  snapshot: PerfSnapshot,
  processMetrics: HudProcessMetrics | null,
  nativeWindows: boolean,
): {
  visibilityText: string;
  fpsText: string;
  processText: string;
  processTone: 'neutral' | 'live' | 'cost';
} {
  const visibilityText = `${VISIBILITY_LABELS[snapshot.visibility]} · ${MODE_LABELS[snapshot.mode]}`;
  const fpsText = snapshot.mode === 'static'
    ? '静态 0 FPS · 1Hz 指标'
    : snapshot.samples > 0
      ? `${snapshot.fps.toFixed(1)} FPS · ${snapshot.avgDrawMs.toFixed(2)}ms (P95 ${snapshot.p95DrawMs.toFixed(2)})`
      : '帧率 采样中';

  if (!nativeWindows) {
    return {
      visibilityText,
      fpsText,
      processText: '浏览器预览 · 无进程树',
      processTone: 'neutral',
    };
  }
  if (!processMetrics) {
    return {
      visibilityText,
      fpsText,
      processText: '进程树 采样中',
      processTone: 'neutral',
    };
  }

  const budget = assessPerfBudget(snapshot, processMetrics);
  const ramMb = processMetrics.totalWorkingSetBytes / (1024 * 1024);
  const cpuStr = processMetrics.cpuPercent === null ? '采样中' : `${processMetrics.cpuPercent.toFixed(2)}%`;
  return {
    visibilityText,
    fpsText,
    processText: `CPU ${cpuStr} · ${ramMb.toFixed(1)} MB (${processMetrics.processCount}P)`,
    processTone: budget.ok ? 'live' : 'cost',
  };
}

export interface PerfReportDiagnostics {
  version?: string;
  theme?: string;
  configRecoveryBackup?: string | null;
  previousUncleanExit?: boolean;
}

export function formatPerfReport(
  snapshot: PerfSnapshot,
  processMetrics: HudProcessMetrics | null,
  displayText: string,
  nativeWindows: boolean,
  diagnostics?: PerfReportDiagnostics,
): string {
  const budget = assessPerfBudget(snapshot, processMetrics);
  const lines = [
    '## JARVIS Desktop HUD 性能诊断快照',
  ];
  if (diagnostics?.version) {
    lines.push(`- 版本：${diagnostics.version}${diagnostics.theme ? ` · 主题 ${diagnostics.theme}` : ''}`);
  }
  lines.push(
    `- 状态：${VISIBILITY_LABELS[snapshot.visibility]} · ${MODE_LABELS[snapshot.mode]}`,
    `- 显示：${displayText}`,
    `- 渲染：${snapshot.mode === 'static' ? '静态节能 (0 FPS)' : snapshot.samples > 0 ? `${snapshot.fps.toFixed(1)} FPS | 均值 ${snapshot.avgDrawMs.toFixed(2)} ms | P95 ${snapshot.p95DrawMs.toFixed(2)} ms | 最大 ${snapshot.maxDrawMs.toFixed(2)} ms (${snapshot.samples} 帧)` : '尚无采样帧'}`,
  );
  if (nativeWindows && processMetrics) {
    const toMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    lines.push(
      `- 进程树：${processMetrics.processCount} 个进程（${processMetrics.logicalCpus} 逻辑核）`,
      `- CPU：${processMetrics.cpuPercent === null ? '采样中（需连续两次采样）' : `${processMetrics.cpuPercent.toFixed(2)}%`}`,
      `- 工作集内存：总计 ${toMb(processMetrics.totalWorkingSetBytes)}（宿主 ${toMb(processMetrics.hostWorkingSetBytes)} / WebView2 ${toMb(processMetrics.webviewWorkingSetBytes)}）`,
      `- 私有提交内存：${toMb(processMetrics.totalPrivateBytes)}`,
    );
  } else {
    lines.push(`- 进程树：${nativeWindows ? '暂未获取' : '浏览器预览模式不可用'}`);
  }
  if (diagnostics?.configRecoveryBackup || diagnostics?.previousUncleanExit) {
    const notes: string[] = [];
    if (diagnostics.configRecoveryBackup) notes.push(`配置已自动修复备份 (${diagnostics.configRecoveryBackup})`);
    if (diagnostics.previousUncleanExit) notes.push('检测到上次异常退出');
    lines.push(`- 异常恢复：${notes.join('；')}`);
  }
  lines.push(`- 预算评估：${budget.summary}`);
  return lines.join('\n');
}
