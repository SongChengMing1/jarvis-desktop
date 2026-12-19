export type UiScaleMode = 'auto' | 'compact' | 'comfortable' | 'large';

export const VALID_UI_SCALE_MODES: readonly UiScaleMode[] = [
  'auto',
  'compact',
  'comfortable',
  'large',
];

export interface DisplayTelemetry {
  monitorWidth: number;
  monitorHeight: number;
  workWidth: number;
  workHeight: number;
  scaleFactor: number;
}

export interface ResolutionPreset {
  name: string;
  width: number;
  height: number;
  dpr: number;
}

export const RESOLUTION_MATRIX: readonly ResolutionPreset[] = [
  { name: '1366×768 @ 100%', width: 1366, height: 728, dpr: 1 },
  { name: '1920×1080 @ 150%', width: 1280, height: 680, dpr: 1.5 },
  { name: '1920×1080 @ 125%', width: 1536, height: 816, dpr: 1.25 },
  { name: '1920×1080 @ 100%', width: 1920, height: 1032, dpr: 1 },
  { name: '1920×1080 全屏', width: 1920, height: 1080, dpr: 1 },
  { name: '1920×1200 16:10', width: 1920, height: 1152, dpr: 1 },
  { name: '2560×1600 @ 150% 16:10', width: 1707, height: 1018, dpr: 1.5 },
  { name: '2560×1440 @ 125%', width: 2048, height: 1104, dpr: 1.25 },
  { name: '2560×1440 @ 100% / 4K @ 150%', width: 2560, height: 1392, dpr: 1 },
  { name: '2560×1080 21:9', width: 2560, height: 1032, dpr: 1 },
  { name: '3440×1440 21:9', width: 3440, height: 1392, dpr: 1 },
  { name: '3840×2160 4K @ 100%', width: 3840, height: 2112, dpr: 1 },
  { name: '5120×1440 32:9', width: 5120, height: 1392, dpr: 1 },
];

export interface HudLayout {
  scale: number;
  scaleMode: UiScaleMode;
  dialogScale: number;
  compact: boolean;
  stageWidth: number;
  stageHeight: number;
  contentWidth: number;
  contentLeft: number;
  padX: number;
  padY: number;
  gapX: number;
  gapY: number;
  leftColX: number;
  leftColW: number;
  rightColX: number;
  rightColW: number;
  centerLeft: number;
  centerRight: number;
  centerW: number;
  centerX: number;
  topPanelH: number;
  horizonTop: number;
  horizonH: number;
  termTop: number;
  termH: number;
  newsTop: number;
  newsH: number;
  ghTop: number;
  ghH: number;
  coreSize: number;
  coreLeft: number;
  coreTop: number;
  projWidth: number;
  orbitCx: number;
  orbitCy: number;
  orbitRx: number;
  orbitRy: number;
  actionsTop: number;
  coreLabelTop: number;
  cmdH: number;
  cmdWidth: number;
  cmdLeft: number;
  cmdTop: number;
  replyWidth: number;
  replyLeft: number;
  replyBottom: number;
  chatRight: number;
  chatTop: number;
  chatWidth: number;
  chatHeight: number;
}

const AUTO_MIN_W = 1660;
const AUTO_MIN_H = 920;
const HARD_MIN_W = 1520;
const HARD_MIN_H = 810;
const MAX_STAGE_W = 2480;
const MAX_STAGE_H = 1280;
const MAX_CONTENT_W = 2480;

const SCALE_MULTIPLIERS: Record<UiScaleMode, number> = {
  compact: 0.88,
  auto: 1.0,
  comfortable: 1.10,
  large: 1.20,
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function normalizeUiScaleMode(value: unknown): UiScaleMode {
  return typeof value === 'string' && (VALID_UI_SCALE_MODES as readonly string[]).includes(value)
    ? value as UiScaleMode
    : 'auto';
}

export function computeHudLayout(
  viewportW: number,
  viewportH: number,
  scaleMode: UiScaleMode = 'auto',
): HudLayout {
  const mode = normalizeUiScaleMode(scaleMode);
  const vw = Math.max(320, Math.round(viewportW || 1920));
  const vh = Math.max(240, Math.round(viewportH || 1080));

  const autoCeiling = Math.min(vw / AUTO_MIN_W, vh / AUTO_MIN_H);
  const hardCeiling = Math.floor(Math.min(vw / HARD_MIN_W, vh / HARD_MIN_H) * 10000) / 10000;
  const fillFloor = Math.max(vw / MAX_STAGE_W, vh / MAX_STAGE_H);
  const autoScale = Math.min(autoCeiling, Math.max(1, fillFloor));
  const multiplier = SCALE_MULTIPLIERS[mode];
  const scale = clamp(
    Math.round(autoScale * multiplier * 10000) / 10000,
    Math.min(0.45, hardCeiling),
    hardCeiling,
  );

  const stageWidth = vw / scale;
  const stageHeight = vh / scale;
  const dialogScale = Math.round(clamp(scale, 0.88, 1.35) * 1000) / 1000;

  const contentWidth = Math.min(stageWidth, MAX_CONTENT_W);
  const contentLeft = (stageWidth - contentWidth) / 2;
  const compact = stageHeight < 920 || contentWidth < 1680;

  const padX = Math.round(clamp(contentWidth * 0.025, 22, 56));
  const padY = Math.round(clamp(stageHeight * 0.028, 18, 42));
  const gapX = Math.round(clamp(contentWidth * 0.014, 16, 30));
  const gapY = Math.round(clamp(stageHeight * 0.02, 14, 24));

  const innerH = stageHeight - padY * 2;
  const leftColW = Math.round(clamp(contentWidth * 0.248, 412, 516));
  const rightColW = Math.round(clamp(contentWidth * 0.252, 420, 524));
  const leftColX = Math.round(contentLeft + padX);
  const rightColX = Math.round(contentLeft + contentWidth - padX - rightColW);

  const centerLeft = leftColX + leftColW + gapX;
  const centerRight = rightColX - gapX;
  const centerW = centerRight - centerLeft;
  const centerX = Math.round((centerLeft + centerRight) / 2);

  const topPanelH = Math.round(clamp(innerH * 0.205, 174, 206));
  const remH = innerH - topPanelH - gapY * 2;
  const horizonTop = padY + topPanelH + gapY;
  const horizonH = Math.round(remH * 0.58);
  const termTop = horizonTop + horizonH + gapY;
  const termH = Math.max(180, Math.round(stageHeight - padY - termTop));

  const newsTop = padY + topPanelH + gapY;
  const newsH = Math.round(remH * 0.485);
  const ghTop = newsTop + newsH + gapY;
  const ghH = Math.max(200, Math.round(stageHeight - padY - ghTop));

  const cmdH = 58;
  const cmdWidth = Math.round(clamp(centerW - 24, 520, 860));
  const cmdLeft = Math.round(centerX - cmdWidth / 2);
  const cmdTop = Math.round(stageHeight - padY - cmdH);

  const replyWidth = Math.round(clamp(cmdWidth - 36, 480, 780));
  const replyLeft = Math.round(centerX - replyWidth / 2);
  const replyBottom = Math.round(stageHeight - cmdTop + 14);

  const availableCoreH = cmdTop - padY - 68;
  const coreSize = Math.round(clamp(Math.min(centerW - 8, availableCoreH), 460, 800));
  const coreLeft = Math.round(centerX - coreSize / 2);
  const coreTop = Math.round(padY + Math.max(0, (availableCoreH - coreSize) * 0.36));

  const projWidth = compact ? 152 : 168;
  const projHalfW = projWidth / 2;
  const orbitCx = centerX;
  const orbitCy = Math.round(coreTop + coreSize / 2);
  const orbitRx = Math.round(Math.max(150, Math.min(coreSize * 0.42, centerW / 2 - projHalfW - 4)));
  const orbitRy = Math.round(Math.max(130, Math.min(coreSize * 0.375, (cmdTop - 86 - orbitCy) - 24, (orbitCy - padY) - 28)));
  const actionsTop = Math.min(Math.round(orbitCy + orbitRy + 34), cmdTop - 62);
  const coreLabelTop = Math.min(Math.round(actionsTop + 42), cmdTop - 24);

  const chatRight = Math.round(Math.max(16, stageWidth - rightColX - rightColW - 8));
  const chatTop = Math.max(14, padY - 6);
  const chatWidth = Math.round(clamp(rightColW + 20, 440, 540));
  const chatHeight = Math.round(stageHeight - chatTop * 2);

  return {
    scale,
    scaleMode: mode,
    dialogScale,
    compact,
    stageWidth,
    stageHeight,
    contentWidth,
    contentLeft,
    padX,
    padY,
    gapX,
    gapY,
    leftColX,
    leftColW,
    rightColX,
    rightColW,
    centerLeft,
    centerRight,
    centerW,
    centerX,
    topPanelH,
    horizonTop,
    horizonH,
    termTop,
    termH,
    newsTop,
    newsH,
    ghTop,
    ghH,
    coreSize,
    coreLeft,
    coreTop,
    projWidth,
    orbitCx,
    orbitCy,
    orbitRx,
    orbitRy,
    actionsTop,
    coreLabelTop,
    cmdH,
    cmdWidth,
    cmdLeft,
    cmdTop,
    replyWidth,
    replyLeft,
    replyBottom,
    chatRight,
    chatTop,
    chatWidth,
    chatHeight,
  };
}

export function formatDisplayTelemetry(
  telemetry: DisplayTelemetry | null,
  viewportW: number,
  viewportH: number,
  dpr: number,
  native: boolean,
): string {
  if (telemetry) {
    return `${telemetry.monitorWidth}×${telemetry.monitorHeight} · DPI ${Math.round(telemetry.scaleFactor * 100)}%`;
  }
  return `${native ? '工作区' : '预览'} ${Math.round(viewportW)}×${Math.round(viewportH)} · ${Math.round((dpr || 1) * 100)}%`;
}
