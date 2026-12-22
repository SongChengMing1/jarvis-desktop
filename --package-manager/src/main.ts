import {
  defaultAutostartStatus,
  describeAutostartStatus,
  loadPreviewAutostart,
  normalizeAutostartStatus,
  savePreviewAutostart,
  type AutostartStatus,
} from './autostart';
import {
  createFrontendErrorReporter,
  defaultDiagnostics,
  formatVersionBadge,
  installGlobalErrorHooks,
  normalizeDiagnostics,
  type AppDiagnostics,
} from './diagnostics';
import { setupTrending } from './trending';
import { flashSettingsSync, registerSectionReset, setSectionDirty, setupSettings } from './settings';
import { setupNews } from './news';
import { setupChat } from './chat';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { setupHorizon } from './horizon';
import {
  computeHudLayout,
  formatDisplayTelemetry,
  normalizeUiScaleMode,
  type DisplayTelemetry,
  type HudLayout,
  type UiScaleMode,
} from './hudLayout';
import {
  PerfTracker,
  bgCanvasScale,
  bgDpr,
  coreDpr,
  effectiveVisibility,
  formatPerfBadges,
  formatPerfReport,
  metricPollInterval,
  normalizeVisibility,
  scheduleDelayMs,
  shouldRenderFrame,
  targetFrameIntervalMs,
  type HudProcessMetrics,
  type HudVisibility,
  type MetricSource,
  type PerformanceMode,
} from './hudPerf';
import {
  defaultPreferences,
  loadPreviewPreferences,
  normalizePreferences,
  savePreviewPreferences,
  type HudPreferences,
} from './preferences';
import {
  applyDocumentTheme,
  buildArmillaryStaticLayer,
  createArmillarySunGradient,
  createIvoryBoostGradient,
  drawArmillaryCore,
  drawIvoryBackground,
  getThemePalette,
  normalizeHudTheme,
  type HudTheme,
} from './theme';

(() => {
'use strict';
const $ = s => document.querySelector(s);
const TAU = Math.PI * 2;
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const nativeWindows = isTauri() && /Windows/i.test(navigator.userAgent);
let currentVisibility: HudVisibility = 'active';
const legacyTrendingModel = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem('trending.model.v1') ?? '""');
    return typeof raw === 'string' ? raw : '';
  } catch { return ''; }
})();
let savedPreferences: HudPreferences = nativeWindows
  ? normalizePreferences(null, legacyTrendingModel)
  : loadPreviewPreferences(legacyTrendingModel);
applyDocumentTheme(savedPreferences.theme);

document.addEventListener('contextmenu', event => {
  if (event.target instanceof HTMLElement && event.target.matches('input, textarea, [contenteditable="true"]')) return;
  event.preventDefault();
});

/* ---------- 弹性三栏舞台与自适应缩放 ---------- */
const stage = $('#stage') as HTMLElement;
let currentScaleMode: UiScaleMode = savedPreferences.uiScaleMode;
let currentLayout: HudLayout = computeHudLayout(innerWidth, innerHeight, currentScaleMode);
let nativeDisplayInfo: DisplayTelemetry | null = null;
let scale = currentLayout.scale;
let resizeTimer: number | undefined;

function applyStageLayout(layout: HudLayout) {
  const s = stage.style;
  s.setProperty('--stage-w', `${layout.stageWidth.toFixed(2)}px`);
  s.setProperty('--stage-h', `${layout.stageHeight.toFixed(2)}px`);
  s.setProperty('--pad-y', `${layout.padY}px`);
  s.setProperty('--left-x', `${layout.leftColX}px`);
  s.setProperty('--left-w', `${layout.leftColW}px`);
  s.setProperty('--right-x', `${layout.rightColX}px`);
  s.setProperty('--right-w', `${layout.rightColW}px`);
  s.setProperty('--top-h', `${layout.topPanelH}px`);
  s.setProperty('--horizon-top', `${layout.horizonTop}px`);
  s.setProperty('--horizon-h', `${layout.horizonH}px`);
  s.setProperty('--term-top', `${layout.termTop}px`);
  s.setProperty('--term-h', `${layout.termH}px`);
  s.setProperty('--news-top', `${layout.newsTop}px`);
  s.setProperty('--news-h', `${layout.newsH}px`);
  s.setProperty('--gh-top', `${layout.ghTop}px`);
  s.setProperty('--gh-h', `${layout.ghH}px`);
  s.setProperty('--center-x', `${layout.centerX}px`);
  s.setProperty('--core-left', `${layout.coreLeft}px`);
  s.setProperty('--core-top', `${layout.coreTop}px`);
  s.setProperty('--core-size', `${layout.coreSize}px`);
  s.setProperty('--proj-w', `${layout.projWidth}px`);
  s.setProperty('--actions-top', `${layout.actionsTop}px`);
  s.setProperty('--core-label-top', `${layout.coreLabelTop}px`);
  s.setProperty('--cmd-left', `${layout.cmdLeft}px`);
  s.setProperty('--cmd-top', `${layout.cmdTop}px`);
  s.setProperty('--cmd-w', `${layout.cmdWidth}px`);
  s.setProperty('--reply-left', `${layout.replyLeft}px`);
  s.setProperty('--reply-bottom', `${layout.replyBottom}px`);
  s.setProperty('--reply-w', `${layout.replyWidth}px`);
  s.setProperty('--chat-right', `${layout.chatRight}px`);
  s.setProperty('--chat-top', `${layout.chatTop}px`);
  s.setProperty('--chat-w', `${layout.chatWidth}px`);
  s.setProperty('--chat-h', `${layout.chatHeight}px`);
  document.documentElement.style.setProperty('--hud-dialog-scale', String(layout.dialogScale));
  stage.classList.toggle('stage-compact', layout.compact);
  s.transform = Math.abs(layout.scale - 1) < 1e-4 ? 'none' : `scale(${layout.scale})`;
}

function updateDisplayBadges() {
  const telemetryBadge = document.getElementById('displayTelemetryBadge');
  if (telemetryBadge) {
    telemetryBadge.textContent = formatDisplayTelemetry(
      nativeDisplayInfo,
      innerWidth,
      innerHeight,
      window.devicePixelRatio || 1,
      nativeWindows,
    );
  }
  const scaleBadge = document.getElementById('stageScaleBadge');
  if (scaleBadge) {
    scaleBadge.textContent = `缩放 ${currentLayout.scale.toFixed(2)}× · ${Math.round(currentLayout.stageWidth)}×${Math.round(currentLayout.stageHeight)}`;
  }
}

function resizeCanvases() {
  resizeBg();
  resizeCore();
  if (savedPreferences.performanceMode === 'static' && currentVisibility !== 'paused') {
    drawBg(animationTime, 0);
    drawCore(animationTime, 0);
  }
}

function fit(immediate = false) {
  currentLayout = computeHudLayout(innerWidth, innerHeight, savedPreferences.uiScaleMode);
  scale = currentLayout.scale;
  applyStageLayout(currentLayout);
  orbitDirty = true;
  drawOrbit(0);
  updateDisplayBadges();
  if (immediate) {
    window.clearTimeout(resizeTimer);
    resizeCanvases();
    return;
  }
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(resizeCanvases, 90);
}

/* ---------- 原地微反馈（无右下角弹窗） ---------- */
let coreFeedbackTimer: number | undefined;
function flashCoreStatus(text: string, tone: 'ok' | 'warn' = 'ok') {
  const label = $('#coreLabel') as HTMLElement | null;
  const st = $('#coreState') as HTMLElement | null;
  if (!label || !st) return;
  st.textContent = text;
  label.classList.toggle('engaged', tone === 'ok');
  label.classList.toggle('warn', tone === 'warn');
  window.clearTimeout(coreFeedbackTimer);
  coreFeedbackTimer = window.setTimeout(() => {
    label.classList.remove('engaged', 'warn');
    st.textContent = { idle: '待命', thinking: '思考中…', active: '已激活' }[core.state] || '待命';
  }, 1800);
}

const headerTimers = new Map<string, number>();
function flashHeaderStatus(id: string, text: string, tone: 'ok' | 'warn' = 'ok', ms = 1600) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('warn', tone === 'warn');
  el.classList.add('show');
  window.clearTimeout(headerTimers.get(id));
  headerTimers.set(id, window.setTimeout(() => {
    el.classList.remove('show', 'warn');
  }, ms));
}

function flashControl(el: HTMLElement | null, ms = 1000) {
  if (!el) return;
  el.classList.add('ok-flash');
  window.setTimeout(() => el.classList.remove('ok-flash'), ms);
}

function silentNotify(_msg: string, _sub?: string) {
  // Bottom-right floating toasts are intentionally removed; all feedback stays in-place.
}

/* ---------- 噪点纹理（按需懒加载，仅标准模式 + 背景特效启用） ---------- */
let noiseReady = false;
function ensureNoise() {
  if (noiseReady) return;
  const noiseEl = $('#noise') as HTMLElement | null;
  if (!noiseEl) return;
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const x = c.getContext('2d'), d = x.createImageData(128, 128);
  for (let i = 0; i < d.data.length; i += 4) { const v = Math.random() * 255; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; }
  x.putImageData(d, 0, 0);
  noiseEl.style.background = `url(${c.toDataURL()})`;
  noiseReady = true;
}

/* ---------- 背景：六边形网格 + 尘埃 + 扫描带 ---------- */
const bg = $('#bg'), bgx = bg.getContext('2d', { alpha: false });
const DUST_COUNT = 64;
const DUST_COLORS = [
  'rgba(150,240,255,.16)',
  'rgba(150,240,255,.30)',
  'rgba(150,240,255,.42)',
  'rgba(150,240,255,.54)',
];
const dustBucketsX = DUST_COLORS.map(() => new Float32Array(DUST_COUNT));
const dustBucketsY = DUST_COLORS.map(() => new Float32Array(DUST_COUNT));
const dustBucketsS = DUST_COLORS.map(() => new Float32Array(DUST_COUNT));
const dustCounts = new Int32Array(DUST_COLORS.length);
const scanStrip = (() => {
  const c = document.createElement('canvas');
  c.width = 1; c.height = 125;
  const x = c.getContext('2d');
  const g = x.createLinearGradient(0, 0, 0, 124);
  g.addColorStop(0, 'rgba(95,244,255,0)');
  g.addColorStop(1, 'rgba(95,244,255,.06)');
  x.fillStyle = g; x.fillRect(0, 0, 1, 124);
  x.fillStyle = 'rgba(160,250,255,.12)'; x.fillRect(0, 123, 1, 1);
  return c;
})();
let hexCache = null, bgBoostGrad = null, dust = [], bgStaticDrawn = false;
function drawHexGrid(h: CanvasRenderingContext2D, W: number, H: number) {
  h.fillStyle = '#02060d';
  h.fillRect(0, 0, W, H);
  const baseGlow = h.createRadialGradient(W / 2, H * .42, 0, W / 2, H * .42, H * .8);
  baseGlow.addColorStop(0, 'rgba(20,110,170,.22)');
  baseGlow.addColorStop(.5, 'rgba(6,30,60,.15)');
  baseGlow.addColorStop(1, 'rgba(0,0,0,0)');
  h.fillStyle = baseGlow;
  h.fillRect(0, 0, W, H);
  const R = 26 * Math.max(currentLayout.scale, .7), w = Math.sqrt(3) * R;
  const cx = W / 2, cy = H * .42, maxD = Math.hypot(cx, cy);
  for (let row = -1; row * R * 1.5 < H + R; row++) {
    for (let col = -1; col * w < W + w; col++) {
      const x = col * w + (row & 1 ? w / 2 : 0), y = row * R * 1.5;
      const dd = Math.hypot(x - cx, y - cy) / maxD;
      const a = .02 + .1 * Math.pow(1 - dd, 2) + (Math.random() < .03 ? .1 : 0);
      h.strokeStyle = `rgba(80,220,255,${a})`; h.lineWidth = 1;
      h.beginPath();
      for (let k = 0; k < 6; k++) { const an = TAU / 6 * k + Math.PI / 6; const px = x + R * .92 * Math.cos(an), py = y + R * .92 * Math.sin(an); k ? h.lineTo(px, py) : h.moveTo(px, py); }
      h.closePath(); h.stroke();
      if (Math.random() < .015) { h.fillStyle = 'rgba(80,220,255,.05)'; h.fill(); }
    }
  }
}
function drawBackgroundBase(h: CanvasRenderingContext2D, W: number, H: number) {
  if (savedPreferences.theme === 'ivory') {
    drawIvoryBackground(h, W, H, currentLayout.scale);
    return;
  }
  drawHexGrid(h, W, H);
}
function resizeBg() {
  const W = innerWidth, H = innerHeight;
  const mode = savedPreferences.performanceMode;
  const d = bgDpr() * bgCanvasScale(W, H, mode);
  bg.width = Math.max(1, Math.round(W * d));
  bg.height = Math.max(1, Math.round(H * d));
  bgx.setTransform(d, 0, 0, d, 0, 0);
  if (mode === 'static') {
    // 静态节能模式直接绘制到主画布，释放全屏离屏 hexCache（省 8–15 MB 内存）
    hexCache = null;
    bgBoostGrad = null;
    dust = [];
    drawBackgroundBase(bgx, W, H);
    bgStaticDrawn = true;
    return;
  }
  // 预烘焙底色、基础辉光与网格/点阵
  hexCache = document.createElement('canvas');
  hexCache.width = bg.width; hexCache.height = bg.height;
  const h = hexCache.getContext('2d', { alpha: false });
  h.setTransform(d, 0, 0, d, 0, 0);
  drawBackgroundBase(h, W, H);
  bgStaticDrawn = false;
  if (savedPreferences.theme === 'ivory') {
    bgBoostGrad = createIvoryBoostGradient(bgx, W, H);
  } else {
    bgBoostGrad = bgx.createRadialGradient(W / 2, H * .42, 0, W / 2, H * .42, H * .8);
    bgBoostGrad.addColorStop(0, 'rgba(20,110,170,.24)');
    bgBoostGrad.addColorStop(.5, 'rgba(6,30,60,.08)');
    bgBoostGrad.addColorStop(1, 'rgba(0,0,0,0)');
  }
  dust = Array.from({ length: DUST_COUNT }, () => ({ x: rand(0, W), y: rand(0, H), v: rand(4, 18), s: rand(.5, 1.8), p: rand(0, TAU) }));
}
function drawBg(t, dt) {
  const W = innerWidth, H = innerHeight;
  if (W <= 0 || H <= 0) return;
  const palette = getThemePalette(savedPreferences.theme);
  const dynamicBg = currentVisibility === 'active'
    && savedPreferences.backgroundEffects
    && savedPreferences.performanceMode !== 'static';
  const boosted = core.boost > .02 && !!bgBoostGrad;
  if (!dynamicBg && !boosted) {
    if (bgStaticDrawn) return;
    if (hexCache) bgx.drawImage(hexCache, 0, 0, W, H);
    bgStaticDrawn = true;
    return;
  }
  if (!hexCache) return;
  bgStaticDrawn = false;
  bgx.drawImage(hexCache, 0, 0, W, H);
  // 仅在核心激活/思考时叠加动态中央辉光
  if (boosted) {
    bgx.globalAlpha = Math.min(1, core.boost * .45);
    bgx.fillStyle = bgBoostGrad;
    bgx.fillRect(0, 0, W, H);
    bgx.globalAlpha = 1;
  }
  if (!dynamicBg) return;
  // 扫描带（仅冰蓝主题启用，复用离屏渐变条，零每帧对象分配）
  if (palette.hasScanStrip) {
    const sy = (t * 60) % (H + 300) - 150;
    bgx.drawImage(scanStrip, 0, sy - 120, W, 125);
  }
  // 尘埃分桶批量绘制（仅 4 次 fillStyle 切换；省电模式减半粒子）
  const dustColors = palette.dustColors;
  const dustLimit = savedPreferences.performanceMode === 'eco' ? 32 : dust.length;
  dustCounts.fill(0);
  for (let di = 0; di < dustLimit; di++) {
    const p = dust[di];
    p.y -= p.v * dt; p.x += Math.sin(t + p.p) * 6 * dt;
    if (p.y < -5) { p.y = H + 5; p.x = rand(0, W); }
    const b = clamp(Math.floor((.5 + .5 * Math.sin(t * 2 + p.p)) * dustColors.length), 0, dustColors.length - 1);
    const idx = dustCounts[b]++;
    dustBucketsX[b][idx] = p.x;
    dustBucketsY[b][idx] = p.y;
    dustBucketsS[b][idx] = p.s;
  }
  for (let b = 0; b < dustColors.length; b++) {
    const count = dustCounts[b];
    if (!count) continue;
    bgx.fillStyle = dustColors[b];
    const xs = dustBucketsX[b], ys = dustBucketsY[b], ss = dustBucketsS[b];
    for (let i = 0; i < count; i++) bgx.fillRect(xs[i], ys[i], ss[i], ss[i]);
  }
}

/* ---------- 1 时钟 ---------- */
const clkRing = $('#clkRing');
let secTxt: Element | null = null;
let secArc: Element | null = null;
let secArcGlow: Element | null = null;
let secHand: Element | null = null;
function renderClockSvg(theme: HudTheme) {
  const p = getThemePalette(theme).clock;
  let s = `<circle cx="70" cy="70" r="66" fill="none" stroke="${p.outerRing}"/>`;
  for (let i = 0; i < 60; i++) {
    const a = i / 60 * TAU - Math.PI / 2, major = i % 5 === 0, L = major ? (p.handShape === 'dot' ? 7 : 9) : (p.handShape === 'dot' ? 3 : 4);
    s += `<line x1="${70 + 60 * Math.cos(a)}" y1="${70 + 60 * Math.sin(a)}" x2="${70 + (60 - L) * Math.cos(a)}" y2="${70 + (60 - L) * Math.sin(a)}" stroke="${major ? p.tickMajor : p.tickMinor}" stroke-width="${major ? 1.6 : 1}" stroke-linecap="${p.lineCap}"/>`;
  }
  s += `<circle id="secArcGlow" cx="70" cy="70" r="44" fill="none" stroke="${p.secArcGlow}" stroke-width="${p.handShape === 'dot' ? 6 : 7}" stroke-linecap="${p.lineCap}" stroke-dasharray="276.46" stroke-dashoffset="276.46" transform="rotate(-90 70 70)"/>`;
  s += `<circle id="secArc" cx="70" cy="70" r="44" fill="none" stroke="${p.secArc}" stroke-width="3" stroke-linecap="${p.lineCap}" stroke-dasharray="276.46" stroke-dashoffset="276.46" transform="rotate(-90 70 70)"/>`;
  s += `<circle cx="70" cy="70" r="36" fill="none" stroke="${p.innerDash}" stroke-dasharray="2 4"/>`;
  s += p.handShape === 'dot'
    ? `<g id="secHand"><circle cx="70" cy="11" r="3.2" fill="${p.handFill}"/></g>`
    : `<g id="secHand"><polygon points="70,8 66,16 74,16" fill="${p.handFill}"/></g>`;
  s += `<text id="secTxt" x="70" y="76" text-anchor="middle" fill="${p.secText}" font-family="Consolas,monospace" font-weight="${p.textWeight}" font-size="20">00</text>`;
  s += `<text x="70" y="94" text-anchor="middle" fill="${p.secLabel}" font-family="Consolas,monospace" font-size="8" letter-spacing="2">SEC</text>`;
  clkRing.innerHTML = s;
  secTxt = $('#secTxt');
  secArc = $('#secArc');
  secArcGlow = $('#secArcGlow');
  secHand = $('#secHand');
  lastClockSec = -1;
}
$('#clkT').innerHTML = '<span id="clkH">00</span><span class="colon">:</span><span id="clkM">00</span>';
const clkH = $('#clkH'), clkM = $('#clkM'), clkD = $('#clkD'), clkW = $('#clkW');
let lastClockMinute = '', lastClockDay = '', lastClockSec = -1;
renderClockSvg(savedPreferences.theme);
const WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
function tickClock() {
  const n = new Date(), p = v => String(v).padStart(2, '0');
  const hours = n.getHours(), minutes = n.getMinutes(), seconds = n.getSeconds();
  const minKey = `${hours}:${minutes}`;
  if (minKey !== lastClockMinute) {
    lastClockMinute = minKey;
    clkH.textContent = p(hours);
    clkM.textContent = p(minutes);
  }
  const dayKey = `${n.getFullYear()}-${n.getMonth()}-${n.getDate()}`;
  if (dayKey !== lastClockDay) {
    lastClockDay = dayKey;
    clkD.textContent = `${n.getFullYear()}.${p(n.getMonth() + 1)}.${p(n.getDate())}`;
    clkW.textContent = WEEK[n.getDay()];
  }
  if (seconds !== lastClockSec) {
    lastClockSec = seconds;
    if (secTxt) secTxt.textContent = p(seconds);
  }
  const sec = seconds + n.getMilliseconds() / 1000;
  const offset = (276.46 * (1 - sec / 60)).toFixed(2);
  secArc?.setAttribute('stroke-dashoffset', offset);
  secArcGlow?.setAttribute('stroke-dashoffset', offset);
  secHand?.setAttribute('transform', `rotate(${(sec * 6).toFixed(1)} 70 70)`);
}

/* ---------- 2 系统状态（环形仪表 + 18 点微趋势折线） ---------- */
const R_G = 46, C_G = TAU * R_G, SPARK_LEN = 18;
interface StatItem {
  k: string;
  lb: string;
  v: number;
  t: number | null;
  rendered: number;
  hot: boolean;
  hist: number[];
  sub: (s: StatItem) => string;
  el?: HTMLElement;
  arc?: HTMLElement;
  arcGlow?: HTMLElement;
  nd?: HTMLElement;
  val?: HTMLElement;
  subEl?: HTMLElement;
  sp?: SVGPolylineElement;
}
const stats: StatItem[] = [
  { k: 'cpu', lb: 'CPU', v: 24, t: 24, rendered: -1, hot: false, hist: Array.from({ length: SPARK_LEN }, () => 24), sub: () => '16C · 24T' },
  { k: 'mem', lb: 'RAM', v: 48, t: 48, rendered: -1, hot: false, hist: Array.from({ length: SPARK_LEN }, () => 48), sub: s => `${(s.v / 100 * 32).toFixed(1)} / 32G` },
  { k: 'gpu', lb: 'GPU', v: 35, t: 35, rendered: -1, hot: false, hist: Array.from({ length: SPARK_LEN }, () => 35), sub: () => 'RTX 4080' },
];
function updateSparkline(s: StatItem, sample: number | null) {
  if (!s.sp) return;
  const clamped = sample === null ? 0 : clamp(sample, 0, 100);
  s.hist.push(clamped);
  if (s.hist.length > SPARK_LEN) s.hist.shift();
  let pts = '';
  for (let i = 0; i < s.hist.length; i++) {
    const x = (i * (108 / (SPARK_LEN - 1))).toFixed(1);
    const y = (17 - (s.hist[i] / 100) * 15).toFixed(1);
    pts += i ? ` ${x},${y}` : `${x},${y}`;
  }
  s.sp.setAttribute('points', pts);
}
function applyGaugeTheme(theme: HudTheme) {
  const gp = getThemePalette(theme).gauge;
  for (const s of stats) {
    if (!s.el) continue;
    const ticks = s.el.querySelectorAll<SVGLineElement>('svg.dial line');
    ticks.forEach((line, idx) => {
      line.setAttribute('stroke', idx % 5 ? gp.tickMinor : gp.tickMajor);
      line.setAttribute('stroke-linecap', gp.lineCap);
    });
    const track = s.el.querySelector<SVGCircleElement>('circle.dialTrack');
    if (track) {
      track.setAttribute('stroke', gp.track);
      track.setAttribute('stroke-linecap', gp.lineCap);
    }
    const hot = s.hot;
    s.arc?.setAttribute('stroke', hot ? gp.arcHot : gp.arc);
    s.arc?.setAttribute('stroke-linecap', gp.lineCap);
    s.arcGlow?.setAttribute('stroke', hot ? gp.arcHotGlow : gp.arcGlow);
    s.arcGlow?.setAttribute('stroke-linecap', gp.lineCap);
    s.sp?.setAttribute('stroke', hot ? gp.sparkHot : gp.spark);
    const needle = s.nd?.querySelector<SVGCircleElement>('circle');
    if (needle) {
      needle.setAttribute('fill', gp.needleFill);
      if (gp.needleStroke === 'none') {
        needle.removeAttribute('stroke');
        needle.removeAttribute('stroke-width');
      } else {
        needle.setAttribute('stroke', hot ? gp.arcHot : gp.needleStroke);
        needle.setAttribute('stroke-width', '1.4');
      }
    }
  }
}
(function buildGauges() {
  const gp = getThemePalette(savedPreferences.theme).gauge;
  $('#gauges').innerHTML = stats.map(s => {
    let ticks = '';
    for (let i = 0; i < 36; i++) {
      const a = (i / 36) * TAU * .75 + Math.PI * .75;
      ticks += `<line x1="${64 + 56 * Math.cos(a)}" y1="${62 + 56 * Math.sin(a)}" x2="${64 + 52 * Math.cos(a)}" y2="${62 + 52 * Math.sin(a)}" stroke="${i % 5 ? gp.tickMinor : gp.tickMajor}" stroke-linecap="${gp.lineCap}"/>`;
    }
    return `<div class="gauge" id="g-${s.k}">
      <svg class="dial" width="128" height="106" viewBox="0 0 128 112">
        ${ticks}
        <circle class="dialTrack" cx="64" cy="62" r="${R_G}" fill="none" stroke="${gp.track}" stroke-width="6" stroke-linecap="${gp.lineCap}" stroke-dasharray="${C_G * .75} ${C_G}" transform="rotate(135 64 62)"/>
        <circle class="arcGlow" cx="64" cy="62" r="${R_G}" fill="none" stroke="${gp.arcGlow}" stroke-width="10" stroke-linecap="${gp.lineCap}" stroke-dasharray="0 ${C_G}" transform="rotate(135 64 62)"/>
        <circle class="arc" cx="64" cy="62" r="${R_G}" fill="none" stroke="${gp.arc}" stroke-width="6" stroke-linecap="${gp.lineCap}" stroke-dasharray="0 ${C_G}" transform="rotate(135 64 62)"/>
        <g class="nd"><circle cx="64" cy="${62 - R_G}" r="2.8" fill="${gp.needleFill}"${gp.needleStroke === 'none' ? '' : ` stroke="${gp.needleStroke}" stroke-width="1.4"`}/></g>
      </svg>
      <div class="val num">0<small>%</small></div>
      <div class="lb">${s.lb}</div>
      <svg class="spark" viewBox="0 0 108 18" aria-hidden="true"><polyline class="sp-line" fill="none" stroke="${gp.spark}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" points=""/></svg>
      <div class="sub num"></div>
    </div>`;
  }).join('');
  stats.forEach(s => {
    const el = $('#g-' + s.k);
    s.el = el; s.arc = el.querySelector('.arc'); s.arcGlow = el.querySelector('.arcGlow');
    s.nd = el.querySelector('.nd'); s.val = el.querySelector('.val');
    s.subEl = el.querySelector('.sub'); s.sp = el.querySelector('.sp-line');
    updateSparkline(s, s.v);
  });
})();
interface SystemMetrics {
  cpu: number | null;
  topology: [number, number] | null;
  memory: { usedBytes: number; totalBytes: number } | null;
}
interface GpuMetrics {
  name: string | null;
  usage: number | null;
  available: boolean;
}

function setMetric(s: StatItem, value: number | null, detail: string) {
  if (s.t === null || value === null) s.v = value ?? 0;
  s.t = value;
  if (value !== null) updateSparkline(s, value);
  s.el.classList.toggle('unavailable', value === null);
  s.val.firstChild.nodeValue = value === null ? '--' : String(Math.round(value));
  s.subEl.textContent = detail;
  s.subEl.title = detail;
}

function showSystemMetrics(data: SystemMetrics | null, first: boolean) {
  const cpu = data?.cpu ?? null;
  const topology = data?.topology;
  const label = topology ? `${topology[0]} 核 · ${topology[1]} 线程` : '处理器';
  setMetric(stats[0], cpu, cpu !== null ? label : first && data ? '正在采样' : 'CPU 指标不可用');

  const mem = data?.memory;
  if (mem) {
    const gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1);
    setMetric(stats[1], 100 * mem.usedBytes / mem.totalBytes, `${gib(mem.usedBytes)} / ${gib(mem.totalBytes)} GiB`);
  } else {
    setMetric(stats[1], null, '内存指标不可用');
  }
}

function showGpuMetrics(data: GpuMetrics | null) {
  const name = data?.name?.replace(/^NVIDIA GeForce |^AMD |^Intel\(R\) /i, '');
  let detail = '正在采样';
  if (!data?.available) {
    detail = name ? `不可用 · ${name}` : 'GPU 指标不可用';
  } else if (data.usage !== null) {
    detail = name || '图形处理器';
  }
  setMetric(stats[2], data?.usage ?? null, detail);
  if (data?.name) stats[2].subEl.title = data.name;
}

// Keep one request in flight per source. A late reply from a previous
// visibility period must not update the gauges or restart an old timer.
function metricPoller<T>(source: MetricSource, command: string, show: (data: T | null, first: boolean) => void,
  retrySlowly?: (data: T | null) => boolean) {
  let timer: number;
  let generation = 0;
  let running = false;
  let pending = false;

  async function poll(first: boolean) {
    if (pending) return;
    pending = true;
    const started = generation;
    const data = await invoke<T>(command, { reset: first }).catch(() => null);
    pending = false;
    if (!running) return;
    if (generation !== started) {
      void poll(true);
      return;
    }
    show(data, first);
    const retry = !!retrySlowly?.(data);
    const delay = metricPollInterval(source, currentVisibility, retry);
    timer = window.setTimeout(() => void poll(retry), delay);
  }

  return (active: boolean) => {
    if (running === active) return;
    running = active;
    generation++;
    clearTimeout(timer);
    if (active) void poll(true);
  };
}

const pollSystem = metricPoller<SystemMetrics>('system', 'get_system_metrics', showSystemMetrics);
const pollGpu = metricPoller<GpuMetrics>('gpu', 'get_gpu_metrics', showGpuMetrics, data => !data?.available);

let nextStatsUpdate = 1.2, lastSysHot = false;
function drawStats(dt) {
  if (!nativeWindows && animationTime >= nextStatsUpdate) {
    nextStatsUpdate = animationTime + 1.2;
    for (const s of stats) {
      s.t = clamp(s.t + rand(-9, 9) + (core.state === 'thinking' ? 12 : 0), 6, 97);
      updateSparkline(s, s.t);
    }
  }
  let anyHot = false;
  for (const s of stats) {
    const target = s.t ?? 0;
    const diff = target - s.v;
    if (Math.abs(diff) < .05) s.v = target;
    else s.v += diff * Math.min(1, dt * 2.5);
    const hot = s.v > 80;
    if (hot) anyHot = true;
    if (Math.abs(s.v - s.rendered) < .08 && hot === s.hot) continue;
    s.rendered = s.v;
    const f = s.v / 100;
    const dash = `${(C_G * .75 * f).toFixed(2)} ${C_G.toFixed(2)}`;
    s.arc.setAttribute('stroke-dasharray', dash);
    s.arcGlow.setAttribute('stroke-dasharray', dash);
    s.nd.setAttribute('transform', `rotate(${(-135 + 270 * f).toFixed(1)} 64 62)`);
    const valChild = s.val.firstChild;
    if (!nativeWindows && valChild && valChild.nodeType === Node.TEXT_NODE) valChild.nodeValue = String(Math.round(s.v));
    if (hot !== s.hot) {
      s.hot = hot;
      s.el.classList.toggle('hot', hot);
      const gp = getThemePalette(savedPreferences.theme).gauge;
      s.arc.setAttribute('stroke', hot ? gp.arcHot : gp.arc);
      s.arcGlow.setAttribute('stroke', hot ? gp.arcHotGlow : gp.arcGlow);
      s.sp?.setAttribute('stroke', hot ? gp.sparkHot : gp.spark);
      const needle = s.nd?.querySelector<SVGCircleElement>('circle');
      if (needle && gp.needleStroke !== 'none') {
        needle.setAttribute('stroke', hot ? gp.arcHot : gp.needleStroke);
      }
    }
    if (!nativeWindows) s.subEl.textContent = s.sub(s);
  }
  if (anyHot !== lastSysHot) {
    lastSysHot = anyHot;
    const beacon = $('#sysBeacon');
    if (beacon) beacon.className = anyHot ? 'beacon warn' : 'beacon ok';
  }
}

// Prevent a file drop from navigating the browser preview away from the HUD.
function preventFileNavigation(event: DragEvent) {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
}
addEventListener('dragover', preventFileNavigation);
addEventListener('drop', preventFileNavigation);

/* ---------- 4 AI 核心 ---------- */
const coreCv = $('#core'), cx2 = coreCv.getContext('2d');
const CS = 800;
const core = { state: 'idle', hover: false, boost: 0, rot: 0, act: 0, waves: [], think: 0 };
const hasConic = typeof cx2.createConicGradient === 'function';
function ringStyle(c, r, a0, a1, w, strokeStyle: string) {
  c.strokeStyle = strokeStyle; c.lineWidth = w;
  c.beginPath(); c.arc(0, 0, r, a0, a1); c.stroke();
}
function ring(c, r, a0, a1, w, a, col = '95,244,255') {
  ringStyle(c, r, a0, a1, w, `rgba(${col},${a})`);
}
function makeCoreLayer(d: number, size: number, draw: (c: CanvasRenderingContext2D) => void) {
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(size * d));
  cv.height = Math.max(1, Math.round(size * d));
  const c = cv.getContext('2d');
  c.setTransform(d, 0, 0, d, 0, 0);
  c.translate(size / 2, size / 2);
  draw(c);
  return cv;
}
const TICK_LAYER_SIZE = 780;
const SEG_LAYER_SIZE = 640;
const REACTOR_LAYER_SIZE = 216;
const RADAR_LAYER_SIZE = 720;
const RING_STYLES = {
  brightBase: 'rgba(95,244,255,.18)',
  brightGlow: 'rgba(95,244,255,.12)',
  brightCore: 'rgba(95,244,255,.9)',
  dash280: 'rgba(95,244,255,.5)',
  arcGlow: 'rgba(95,244,255,.08)',
  arcCore: 'rgba(95,244,255,.75)',
  triBase: 'rgba(95,244,255,.3)',
  dash205: 'rgba(95,244,255,.4)',
  equator: 'rgba(95,244,255,.35)',
} as const;
let tickRingCache = null, segRingCache = null, reactorRingCache = null, radarCache = null;
let coreOuterGlow = null, coreCenterGlow = null;
let armillaryStaticCache: HTMLCanvasElement | null = null;
let armillarySunGrad: CanvasGradient | null = null;
function resizeCore() {
  const d = coreDpr(window.devicePixelRatio, currentLayout.scale * (currentLayout.coreSize / CS), savedPreferences.performanceMode);
  coreCv.width = Math.max(1, Math.round(CS * d));
  coreCv.height = Math.max(1, Math.round(CS * d));
  cx2.setTransform(d, 0, 0, d, 0, 0);

  if (savedPreferences.theme === 'ivory') {
    // 暖米白主题：仅保留璇玑星晷静态离屏环，释放冰蓝离屏缓存以控显存
    tickRingCache = null;
    segRingCache = null;
    reactorRingCache = null;
    radarCache = null;
    coreOuterGlow = null;
    coreCenterGlow = null;
    armillaryStaticCache = buildArmillaryStaticLayer(d);
    armillarySunGrad = createArmillarySunGradient(cx2);
    return;
  }

  armillaryStaticCache = null;
  armillarySunGrad = null;

  // 按实际外径裁剪离屏缓存尺寸，大幅减少显存与填充带宽（reactorRingCache 体积缩减 ~93%）
  tickRingCache = makeCoreLayer(d, TICK_LAYER_SIZE, c => {
    for (let i = 0; i < 180; i++) {
      const a = i / 180 * TAU, big = i % 15 === 0, L = big ? 14 : i % 5 ? 4 : 8;
      c.strokeStyle = `rgba(95,244,255,${big ? .9 : .35})`; c.lineWidth = big ? 2 : 1;
      c.beginPath(); c.moveTo(372 * Math.cos(a), 372 * Math.sin(a)); c.lineTo((372 - L) * Math.cos(a), (372 - L) * Math.sin(a)); c.stroke();
    }
    c.fillStyle = 'rgba(168,246,255,.7)'; c.font = '10px Consolas,monospace'; c.textAlign = 'center';
    for (let i = 0; i < 12; i++) {
      const a = i / 12 * TAU;
      c.save(); c.rotate(a); c.fillText(String(i * 30).padStart(3, '0'), 0, -346); c.restore();
    }
    ring(c, 378, 0, TAU, 1, .25);
  });

  segRingCache = makeCoreLayer(d, SEG_LAYER_SIZE, c => {
    for (let i = 0; i < 48; i++) {
      const a = i / 48 * TAU;
      ring(c, 305, a, a + TAU / 48 * .6, 8, i % 6 === 0 ? .55 : .14);
    }
  });

  reactorRingCache = makeCoreLayer(d, REACTOR_LAYER_SIZE, c => {
    for (let i = 0; i < 10; i++) {
      const a = i / 10 * TAU;
      ring(c, 78, a, a + TAU / 10 * .72, 16, .34);
      ring(c, 78, a, a + TAU / 10 * .72, 2, .8);
    }
    ring(c, 96, 0, TAU, 2, .7);
    ring(c, 58, 0, TAU, 1.5, .9);
  });

  radarCache = hasConic ? makeCoreLayer(d, RADAR_LAYER_SIZE, c => {
    const cg = c.createConicGradient(0, 0, 0);
    cg.addColorStop(0, 'rgba(95,244,255,.22)');
    cg.addColorStop(.08, 'rgba(95,244,255,0)');
    cg.addColorStop(1, 'rgba(95,244,255,0)');
    c.fillStyle = cg; c.beginPath(); c.arc(0, 0, 355, 0, TAU); c.fill();
  }) : null;

  coreOuterGlow = cx2.createRadialGradient(0, 0, 40, 0, 0, 380);
  coreOuterGlow.addColorStop(0, 'rgba(80,220,255,.26)');
  coreOuterGlow.addColorStop(.35, 'rgba(30,140,220,.08)');
  coreOuterGlow.addColorStop(1, 'rgba(0,0,0,0)');

  coreCenterGlow = cx2.createRadialGradient(0, 0, 0, 0, 0, 120);
  coreCenterGlow.addColorStop(0, 'rgba(255,255,255,.95)');
  coreCenterGlow.addColorStop(.18, 'rgba(170,250,255,.85)');
  coreCenterGlow.addColorStop(.45, 'rgba(60,200,255,.32)');
  coreCenterGlow.addColorStop(1, 'rgba(0,80,160,0)');
}
const SPH_COUNT = 320;
const SPH = (() => { // 斐波那契球
  const pts = [];
  for (let i = 0; i < SPH_COUNT; i++) {
    const y = 1 - (i / (SPH_COUNT - 1)) * 2, r = Math.sqrt(1 - y * y), th = i * 2.39996;
    pts.push([Math.cos(th) * r, y, Math.sin(th) * r, Math.random()]);
  }
  return pts;
})();
const SPH_COLORS = [
  'rgba(95,244,255,.22)',
  'rgba(95,244,255,.42)',
  'rgba(95,244,255,.64)',
  'rgba(95,244,255,.84)',
  'rgba(255,255,255,.78)',
];
const sphBx = SPH_COLORS.map(() => new Float32Array(SPH_COUNT));
const sphBy = SPH_COLORS.map(() => new Float32Array(SPH_COUNT));
const sphBs = SPH_COLORS.map(() => new Float32Array(SPH_COUNT));
const sphCounts = new Int32Array(SPH_COLORS.length);
function setCoreState(s) {
  core.state = s;
  const label = $('#coreLabel') as HTMLElement | null;
  if (label && !label.classList.contains('engaged') && !label.classList.contains('warn')) {
    $('#coreState').textContent = { idle: '待命', thinking: '思考中…', active: '已激活' }[s];
  }
  $('#cmd').classList.toggle('busy', s === 'thinking');
}
let flashAnimation: Animation | undefined;
function activate() {
  core.act = 1;
  for (let i = 0; i < 4; i++) core.waves.push({ r: 90, d: i * .12, life: 1 });
  const f = $('#flash') as HTMLElement;
  flashAnimation?.cancel();
  f.hidden = false;
  flashAnimation = f.animate([{ opacity: 0 }, { opacity: 1, offset: .12 }, { opacity: 0 }], { duration: 1100, easing: 'ease-out' });
  flashAnimation.onfinish = flashAnimation.oncancel = () => { f.hidden = true; };
  if (raf === null && rafTimer === null) flashAnimation.pause();
  document.body.classList.remove('jolt'); void document.body.offsetWidth; document.body.classList.add('jolt');
  setCoreState('active');
  setTimeout(() => { if (core.state === 'active') setCoreState('idle'); }, 1600);
}
function drawCore(t, dt) {
  const isIvory = savedPreferences.theme === 'ivory';
  if (isIvory) {
    if (!armillaryStaticCache || !armillarySunGrad) return;
  } else if (!tickRingCache || !segRingCache || !reactorRingCache) {
    return;
  }
  const c = cx2;
  const target = core.state === 'thinking' ? 2.2 : core.state === 'active' ? 1.6 : core.hover ? 1 : 0;
  core.boost += (target - core.boost) * Math.min(1, dt * 3);
  core.act = Math.max(0, core.act - dt * .8);
  const B = core.boost, A = core.act, sp = 1 + B * 1.6 + A * 6;
  core.rot += dt * sp;
  const R = core.rot;
  const breathe = 1 + Math.sin(t * 2) * .015 + A * .06;
  const coreRatio = CS / currentLayout.coreSize;
  const orbitBraked = orbitNodes.some(p => p.hover);

  if (core.state === 'thinking') {
    core.think += dt;
    if (core.think > .35) { core.think = 0; core.waves.push({ r: isIvory ? 68 : 100, d: 0, life: .7 }); }
  }

  if (isIvory) {
    c.save();
    c.clearRect(0, 0, CS, CS);
    c.translate(CS / 2, CS / 2);
    c.scale(breathe, breathe);
    drawArmillaryCore(c, {
      t,
      rot: R,
      boost: B,
      act: A,
      breathe,
      orbitRx: currentLayout.orbitRx * coreRatio,
      orbitRy: currentLayout.orbitRy * coreRatio,
      orbitBraked,
      throttled: currentVisibility === 'throttled' || savedPreferences.performanceMode === 'eco',
      staticLayer: armillaryStaticCache!,
      sunGradient: armillarySunGrad!,
      waves: core.waves,
      dt,
    });
    c.restore();

    if (orbitNodes.length) {
      c.save();
      for (const p of orbitNodes) {
        const x = (p.x - currentLayout.coreLeft) * coreRatio, y = (p.y - currentLayout.coreTop) * coreRatio;
        const dx = x - CS / 2, dy = y - CS / 2, L = Math.hypot(dx, dy);
        if (L <= 1) continue;
        const ux = dx / L, uy = dy / L, s0 = 270;
        if (L > s0 + 26) {
          c.strokeStyle = p.hover ? 'rgba(196,114,57,.72)' : 'rgba(116,98,78,.16)';
          c.lineWidth = p.hover ? 1.6 : 1;
          c.beginPath();
          c.moveTo(CS / 2 + ux * s0, CS / 2 + uy * s0);
          c.lineTo(x - ux * 26, y - uy * 26);
          c.stroke();
        }
        const f = ((t * (p.hover ? 1.0 : .36) + p.i * .21) % 1);
        const start = Math.min(s0, L - 26);
        const q = start + Math.max(0, L - 26 - start) * f;
        c.fillStyle = p.hover ? '#C47239' : 'rgba(196,114,57,.65)';
        c.beginPath();
        c.arc(CS / 2 + ux * q, CS / 2 + uy * q, p.hover ? 3.2 : 2.1, 0, TAU);
        c.fill();
      }
      c.restore();
    }
    return;
  }

  c.save();
  c.clearRect(0, 0, CS, CS);
  c.translate(CS / 2, CS / 2);
  c.globalCompositeOperation = 'lighter';
  c.scale(breathe, breathe);

  // 外层辉光（复用缓存渐变）
  c.globalAlpha = clamp(.72 + B * .15 + A * .5, 0, 1);
  c.fillStyle = coreOuterGlow; c.beginPath(); c.arc(0, 0, 380, 0, TAU); c.fill();
  c.globalAlpha = 1;

  // 项目轨道椭圆（磁吸制动时轻微增亮）
  c.save(); c.setLineDash([2, 8]);
  c.strokeStyle = orbitBraked ? 'rgba(95,244,255,.42)' : 'rgba(95,244,255,.22)';
  c.lineWidth = orbitBraked ? 1.3 : 1;
  c.beginPath();
  c.ellipse(0, 0, (currentLayout.orbitRx * coreRatio) / breathe, (currentLayout.orbitRy * coreRatio) / breathe, 0, 0, TAU);
  c.stroke(); c.restore();

  // 雷达扫描扇区（离屏缓存旋转；半遮挡降频态跳过）
  if (radarCache && currentVisibility !== 'throttled') {
    c.save(); c.rotate(R * .5);
    c.globalAlpha = clamp(.75 + B * .2, 0, 1);
    c.drawImage(radarCache, -RADAR_LAYER_SIZE / 2, -RADAR_LAYER_SIZE / 2, RADAR_LAYER_SIZE, RADAR_LAYER_SIZE);
    c.restore();
  }

  // 刻度环 r=372（离屏缓存旋转）
  c.save(); c.rotate(R * .04);
  c.drawImage(tickRingCache, -TICK_LAYER_SIZE / 2, -TICK_LAYER_SIZE / 2, TICK_LAYER_SIZE, TICK_LAYER_SIZE);
  c.restore();

  // 亮弧 r=330（复用常量样式串，零每帧字符串分配）
  ringStyle(c, 330, 0, TAU, 1, RING_STYLES.brightBase);
  for (let i = 0; i < 4; i++) {
    const a = R * .3 + i * TAU / 4;
    ringStyle(c, 330, a, a + .35, 6, RING_STYLES.brightGlow);
    ringStyle(c, 330, a, a + .35, 2, RING_STYLES.brightCore);
  }

  // 分段环 r=305 (反向，离屏缓存旋转)
  c.save(); c.rotate(-R * .2);
  c.globalAlpha = clamp(.92 + B * .08, 0, 1);
  c.drawImage(segRingCache, -SEG_LAYER_SIZE / 2, -SEG_LAYER_SIZE / 2, SEG_LAYER_SIZE, SEG_LAYER_SIZE);
  c.restore();

  // 虚线环 r=280
  c.save(); c.rotate(R * .12); c.setLineDash([1, 5]); ringStyle(c, 280, 0, TAU, 2, RING_STYLES.dash280); c.setLineDash([]); c.restore();

  // 粗弧仪表 r=255
  for (let i = 0; i < 3; i++) {
    const a = R * (.6 + i * .15) + i * 2.1, len = 0.9 + Math.sin(t * (1 + i * .4) + i) * .5 + B * .3;
    ringStyle(c, 255, a, a + len, 12, RING_STYLES.arcGlow);
    ringStyle(c, 255, a, a + len, 4, RING_STYLES.arcCore);
  }

  // 三角标记 r=228
  ringStyle(c, 228, 0, TAU, 1, RING_STYLES.triBase);
  c.save(); c.rotate(-R * .8); c.fillStyle = 'rgba(168,246,255,.9)';
  for (let i = 0; i < 4; i++) { c.rotate(TAU / 4); c.beginPath(); c.moveTo(0, -222); c.lineTo(-6, -212); c.lineTo(6, -212); c.closePath(); c.fill(); }
  c.restore();
  c.save(); c.rotate(R * .5); c.setLineDash([24, 10, 4, 10]); ringStyle(c, 205, 0, TAU, 1.5, RING_STYLES.dash205); c.setLineDash([]); c.restore();

  // 粒子球 r=165（5 桶批量绘制；省电与半遮挡态减半采样）
  const sr = 165 * (1 + Math.sin(t * 6) * .03 * B + A * .35);
  const ay = R * .35, ax = .45 + Math.sin(t * .3) * .2;
  const cyA = Math.cos(ay), syA = Math.sin(ay), cxA = Math.cos(ax), sxA = Math.sin(ax);
  const sphStep = (currentVisibility === 'throttled' || savedPreferences.performanceMode === 'eco') ? 2 : 1;
  sphCounts.fill(0);
  const jittering = B > 1.5;
  for (let i = 0; i < SPH_COUNT; i += sphStep) {
    const p = SPH[i];
    const x = p[0], y = p[1], z = p[2];
    const j = jittering ? (Math.sin(t * 20 + p[3] * 50) * .04) : 0;
    const x1 = x * cyA - z * syA, z1 = x * syA + z * cyA;
    const y1 = y * cxA - z1 * sxA, z2 = y * sxA + z1 * cxA;
    const k = 600 / (600 + z2 * sr) * (1 + j);
    const dep = (1 - z2) * .5;
    const sz = .8 + dep * 1.8;
    const b = p[3] > .93 ? 4 : clamp((dep * 4) | 0, 0, 3);
    const idx = sphCounts[b]++;
    sphBx[b][idx] = x1 * sr * k - sz * .5;
    sphBy[b][idx] = y1 * sr * k - sz * .5;
    sphBs[b][idx] = sz;
  }
  for (let b = 0; b < SPH_COLORS.length; b++) {
    const count = sphCounts[b];
    if (!count) continue;
    c.fillStyle = SPH_COLORS[b];
    const xs = sphBx[b], ys = sphBy[b], ss = sphBs[b];
    for (let i = 0; i < count; i++) c.fillRect(xs[i], ys[i], ss[i], ss[i]);
  }
  // 球外环带（赤道）
  c.save(); c.scale(1, Math.sin(ax) * .9 + .1); ringStyle(c, sr * 1.08, 0, TAU, 1, RING_STYLES.equator); c.restore();

  // 反应堆核心（复用渐变 + 离屏旋转环）
  c.fillStyle = coreCenterGlow; c.beginPath(); c.arc(0, 0, 120, 0, TAU); c.fill();
  c.save(); c.rotate(R * .9);
  c.drawImage(reactorRingCache, -REACTOR_LAYER_SIZE / 2, -REACTOR_LAYER_SIZE / 2, REACTOR_LAYER_SIZE, REACTOR_LAYER_SIZE);
  c.restore();
  c.save(); c.rotate(-R * .25); c.strokeStyle = 'rgba(220,252,255,.85)'; c.lineWidth = 2.5;
  c.beginPath(); for (let i = 0; i < 3; i++) { const a = i / 3 * TAU - Math.PI / 2; i ? c.lineTo(46 * Math.cos(a), 46 * Math.sin(a)) : c.moveTo(46 * Math.cos(a), 46 * Math.sin(a)); } c.closePath(); c.stroke();
  c.restore();
  c.fillStyle = 'rgba(255,255,255,.9)'; c.beginPath(); c.arc(0, 0, 14 + Math.sin(t * 4) * 2 + B * 3, 0, TAU); c.fill();

  // 冲击波（原地压缩，避免每帧分配新数组）
  if (core.waves.length) {
    let keep = 0;
    for (let i = 0; i < core.waves.length; i++) {
      const w = core.waves[i];
      if (w.d > 0) {
        w.d -= dt;
        core.waves[keep++] = w;
        continue;
      }
      w.r += dt * 420; w.life -= dt * .9;
      if (w.life > 0 && w.r < 420) {
        ring(c, w.r, 0, TAU, 10 * w.life, w.life * .25, '170,250,255');
        ring(c, w.r, 0, TAU, 2, w.life * .9, '220,255,255');
        core.waves[keep++] = w;
      }
    }
    core.waves.length = keep;
  }
  c.restore();

  // 连接项目节点的数据线（悬停锁定增亮并加速光点流）
  if (orbitNodes.length) {
    const coreRatio = CS / currentLayout.coreSize;
    c.save(); c.globalCompositeOperation = 'lighter';
    for (const p of orbitNodes) {
      const x = (p.x - currentLayout.coreLeft) * coreRatio, y = (p.y - currentLayout.coreTop) * coreRatio;
      const dx = x - CS / 2, dy = y - CS / 2, L = Math.hypot(dx, dy);
      const ux = dx / L, uy = dy / L, s0 = 100;
      c.strokeStyle = p.hover ? 'rgba(135,252,255,.82)' : 'rgba(95,244,255,.16)';
      c.lineWidth = p.hover ? 1.8 : 1;
      c.beginPath(); c.moveTo(CS / 2 + ux * s0, CS / 2 + uy * s0); c.lineTo(x - ux * 30, y - uy * 30); c.stroke();
      const speed = p.hover ? 1.35 : .48;
      const f = ((t * speed + p.i * .21) % 1), q = s0 + (L - 30 - s0) * f;
      const sz = p.hover ? 4 : 2.8;
      c.fillStyle = p.hover ? '#fff' : 'rgba(200,255,255,.9)';
      c.fillRect(CS / 2 + ux * q - sz / 2, CS / 2 + uy * q - sz / 2, sz, sz);
    }
    c.restore();
  }
}
function inCore(e) {
  const r = coreCv.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width * CS - CS / 2, y = (e.clientY - r.top) / r.height * CS - CS / 2;
  return Math.hypot(x, y) < 260;
}
coreCv.addEventListener('mousemove', e => { core.hover = inCore(e); coreCv.style.cursor = core.hover ? 'pointer' : 'default'; });
coreCv.addEventListener('mouseleave', () => core.hover = false);
let openingVsCode = false;
coreCv.addEventListener('dblclick', async event => {
  if (!inCore(event) || openingVsCode) return;
  activate();
  if (!nativeWindows) {
    flashCoreStatus('预览 · 启动 VS Code');
    return;
  }
  openingVsCode = true;
  flashCoreStatus('正在启动 VS Code…');
  try {
    await invoke('open_vscode');
    flashCoreStatus('已启动 VS Code');
  } catch (error) {
    flashCoreStatus(typeof error === 'string' ? error : '无法启动 VS Code', 'warn');
  } finally {
    openingVsCode = false;
  }
});

/* ---------- 5 磁吸项目轨道 ---------- */
const orbitProjectLimit = 10;
type ProjectLocation =
  | { kind: 'windows'; path: string }
  | { kind: 'wsl'; distro: string; path: string };
interface Project {
  name: string;
  location: ProjectLocation;
}
interface ProjectNode {
  project: Project;
  i: number;
  x: number;
  y: number;
  hover: boolean;
  el: HTMLButtonElement;
}

let savedProjects: Project[] = [];
let orbitNodes: ProjectNode[] = [];
const openingProjects = new Set<Project>();
const projectOrbit = document.querySelector<HTMLDivElement>('#orbit')!;
const addProjectButton = document.querySelector<HTMLButtonElement>('#addProject')!;
const allProjectsButton = document.querySelector<HTMLButtonElement>('#allProjects')!;
const projectDialog = document.querySelector<HTMLDialogElement>('#projectDialog')!;
const closeProjectsButton = document.querySelector<HTMLButtonElement>('#closeProjects')!;
const projectList = document.querySelector<HTMLUListElement>('#projectList')!;
const projectListEmpty = document.querySelector<HTMLParagraphElement>('#projectListEmpty')!;
const projectDialogMessage = document.querySelector<HTMLParagraphElement>('#projectDialogMessage')!;
const projectRemoval = document.querySelector<HTMLDivElement>('#projectRemoval')!;
const cancelProjectRemovalButton = document.querySelector<HTMLButtonElement>('#cancelProjectRemoval')!;
const confirmProjectRemovalButton = document.querySelector<HTMLButtonElement>('#confirmProjectRemoval')!;
let pendingRemoval: { project: Project; control: HTMLButtonElement } | null = null;
let removingProject: Project | null = null;
let orbitA = -Math.PI / 2, orbitSp = .06;

function projectMode(location: ProjectLocation) {
  return location.kind === 'wsl' ? `WSL · ${location.distro}` : 'Windows';
}

function buildProjectNode(project: Project): ProjectNode {
  const { location } = project;
  const el = document.createElement('button');
  const node: ProjectNode = { project, i: 0, x: 0, y: 0, hover: false, el };
  el.type = 'button';
  el.className = 'proj';
  el.title = `双击用 VS Code 打开 ${location.path}`;
  const name = document.createElement('span');
  name.className = 'project-name';
  name.textContent = project.name;
  const info = document.createElement('span');
  info.className = 'pi';
  info.textContent = projectMode(location);
  const path = document.createElement('span');
  path.className = 'path';
  path.textContent = `⟶ ${location.path}`;
  el.append(name, info, path);
  el.addEventListener('mouseenter', () => node.hover = true);
  el.addEventListener('mouseleave', () => node.hover = false);
  el.addEventListener('dblclick', () => void openProject(project, el));
  el.addEventListener('click', event => {
    if (event.detail === 0) void openProject(project, el);
  });
  projectOrbit.appendChild(el);
  return node;
}

function syncProjectOrbit() {
  const recent = new Set(savedProjects.slice(-orbitProjectLimit));
  orbitNodes = orbitNodes.filter(node => {
    if (recent.delete(node.project)) return true;
    node.el.remove();
    return false;
  });
  recent.forEach(project => orbitNodes.push(buildProjectNode(project)));
  orbitNodes.forEach((node, index) => node.i = index);
  const countEl = $('#projectCount');
  if (countEl) countEl.textContent = savedProjects.length ? `(${savedProjects.length})` : '';
  orbitDirty = true;
  drawOrbit(0);
  if (savedPreferences.performanceMode === 'static' && currentVisibility !== 'paused') {
    drawCore(animationTime, 0);
  }
}

function showProjectMessage(message: string, tone: 'ok' | 'warn' = 'ok') {
  if (!projectDialog.open) {
    flashCoreStatus(message, tone);
    return;
  }
  projectDialogMessage.textContent = message;
  projectDialogMessage.hidden = !message;
}

async function openProject(project: Project, control: HTMLButtonElement) {
  if (removingProject === project || openingProjects.has(project) || !savedProjects.includes(project)) return;
  const openedFromList = projectDialog.contains(control);
  openingProjects.add(project);
  control.setAttribute('aria-busy', 'true');
  try {
    const historyError = nativeWindows
      ? await invoke<string | null>('open_vscode_project', { location: project.location })
      : null;
    if (!historyError) {
      const index = savedProjects.indexOf(project);
      if (index >= 0 && index < savedProjects.length - 1) {
        savedProjects.push(savedProjects.splice(index, 1)[0]);
        syncProjectOrbit();
      }
    }
    if (openedFromList && projectDialog.open) projectDialog.close();
    const message = nativeWindows ? `已打开 ${project.name}` : `预览 · 打开 ${project.name}`;
    showProjectMessage(historyError ? `${message}（${historyError}）` : message, historyError ? 'warn' : 'ok');
  } catch (error) {
    showProjectMessage(typeof error === 'string' ? error : '无法打开项目', 'warn');
  } finally {
    control.removeAttribute('aria-busy');
    openingProjects.delete(project);
  }
}

function renderProjectList() {
  const rows = document.createDocumentFragment();
  for (const project of savedProjects.slice().reverse()) {
    const mode = projectMode(project.location);
    const row = document.createElement('li');
    const details = document.createElement('div');
    details.className = 'projectDetails';
    const name = document.createElement('strong');
    name.textContent = project.name;
    const type = document.createElement('span');
    type.textContent = mode;
    const path = document.createElement('p');
    path.textContent = project.location.path;
    details.append(name, type, path);
    const actions = document.createElement('div');
    actions.className = 'projectRowActions';
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = '打开';
    open.setAttribute('aria-label', `打开 ${project.name}（${mode}）`);
    open.addEventListener('click', () => void openProject(project, open));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'projectRemoveButton';
    remove.textContent = '从 HUD 移除';
    remove.setAttribute('aria-label', `从 HUD 移除 ${project.name}（${mode}）`);
    remove.addEventListener('click', () => {
      if (removingProject) return;
      if (openingProjects.has(project)) {
        showProjectMessage('项目正在打开');
        return;
      }
      pendingRemoval = { project, control: remove };
      $('#projectRemovalPrompt').textContent = `从 HUD 移除「${project.name}」？`;
      $('#projectRemovalPath').textContent = `${mode} · ${project.location.path}`;
      projectRemoval.hidden = false;
      showProjectMessage('');
      cancelProjectRemovalButton.focus();
    });
    actions.append(open, remove);
    row.append(details, actions);
    rows.appendChild(row);
  }
  projectList.replaceChildren(rows);
  projectListEmpty.hidden = savedProjects.length !== 0;
}

allProjectsButton.addEventListener('click', async () => {
  await hudReady;
  if (projectDialog.open) return;
  projectDialogMessage.hidden = true;
  renderProjectList();
  projectDialog.showModal();
});
closeProjectsButton.addEventListener('click', () => projectDialog.close());
projectDialog.addEventListener('close', () => {
  pendingRemoval = null;
  projectRemoval.hidden = true;
});

cancelProjectRemovalButton.addEventListener('click', () => {
  pendingRemoval?.control.focus();
  pendingRemoval = null;
  projectRemoval.hidden = true;
});

confirmProjectRemovalButton.addEventListener('click', async () => {
  if (!pendingRemoval || removingProject) return;
  const { project } = pendingRemoval;
  if (openingProjects.has(project)) {
    showProjectMessage('项目正在打开');
    return;
  }
  removingProject = project;
  confirmProjectRemovalButton.disabled = true;
  cancelProjectRemovalButton.disabled = true;
  try {
    if (nativeWindows) await invoke('remove_vscode_project', { location: project.location });
    const index = savedProjects.indexOf(project);
    if (index >= 0) savedProjects.splice(index, 1);
    syncProjectOrbit();
    pendingRemoval = null;
    projectRemoval.hidden = true;
    if (projectDialog.open) {
      renderProjectList();
      closeProjectsButton.focus();
    }
    showProjectMessage(`已从 HUD 移除「${project.name}」`);
  } catch (error) {
    showProjectMessage(typeof error === 'string' ? error : '无法从 HUD 移除项目');
  } finally {
    removingProject = null;
    confirmProjectRemovalButton.disabled = false;
    cancelProjectRemovalButton.disabled = false;
  }
});

addProjectButton.addEventListener('click', async () => {
  if (!nativeWindows) {
    flashCoreStatus('桌面版支持添加本机或 WSL 项目');
    return;
  }
  if (addProjectButton.getAttribute('aria-busy') === 'true') return;
  addProjectButton.setAttribute('aria-busy', 'true');
  try {
    await hudReady;
    const project = await invoke<Project | null>('pick_vscode_project');
    if (project) {
      savedProjects.push(project);
      syncProjectOrbit();
      flashCoreStatus(`已添加 ${project.name}`);
    }
  } catch (error) {
    flashCoreStatus(typeof error === 'string' ? error : '无法选择项目目录', 'warn');
  } finally {
    addProjectButton.removeAttribute('aria-busy');
  }
});

if (!nativeWindows) {
  for (const [name, path] of [
    ['scifi_wallpaper', 'D:/scifi_wallpaper'],
    ['blog-next', 'D:/code/blog-next'],
    ['rust-playground', 'D:/code/rust-playground'],
    ['llm-agent', 'D:/code/llm-agent'],
  ]) {
    savedProjects.push({ name, location: { kind: 'windows', path } });
  }
  savedProjects.push({ name: 'dotfiles', location: { kind: 'wsl', distro: 'Ubuntu-24.04', path: '/home/scm/dotfiles' } });
  syncProjectOrbit();
}

interface HudConfig {
  projects: Project[];
  preferences?: Partial<HudPreferences>;
}

let appDiagnostics: AppDiagnostics = defaultDiagnostics(nativeWindows);
const reportFrontendDiagnostic = createFrontendErrorReporter(payload => {
  if (!nativeWindows) return;
  void invoke('log_frontend_event', {
    level: payload.level,
    scope: payload.scope,
    message: payload.message,
  }).catch(() => {});
});
installGlobalErrorHooks(reportFrontendDiagnostic);

let applyTrendingPreferences: ((prefs: Pick<HudPreferences, 'trendingPeriod' | 'trendingModelId'>) => void) | undefined;
const hudReady = nativeWindows ? invoke<HudConfig>('load_hud_config').then(config => {
  savedProjects = config.projects;
  savedPreferences = normalizePreferences(config.preferences, legacyTrendingModel);
  syncProjectOrbit();
  applyHudPreferences(savedPreferences);
  applyTrendingPreferences?.(savedPreferences);
  return invoke<AppDiagnostics>('get_app_diagnostics').then(raw => {
    appDiagnostics = normalizeDiagnostics(raw, nativeWindows);
    const versionBadge = document.getElementById('appVersionBadge');
    if (versionBadge) versionBadge.textContent = formatVersionBadge(appDiagnostics.version);
    if (appDiagnostics.configRecoveryBackup) {
      flashCoreStatus('配置已自动恢复', 'warn');
    }
  }).catch(() => {});
}).catch(error => {
  console.error('无法读取 HUD 配置', error);
  reportFrontendDiagnostic('error', 'config', String(error));
  flashCoreStatus(typeof error === 'string' ? error : '无法读取配置', 'warn');
}) : Promise.resolve();

let orbitDirty = true;
function drawOrbit(dt) {
  if (!orbitNodes.length) return;
  const focused = document.activeElement;
  const steady = !savedPreferences.orbitRotation
    || savedPreferences.performanceMode === 'static'
    || projectDialog.open
    || orbitNodes.some(p => p.hover || (p.el === focused && p.el.matches(':focus-visible')));
  const tgt = steady ? 0 : .055 * (1 + core.boost);
  orbitSp += (tgt - orbitSp) * Math.min(1, dt * 8);
  if (Math.abs(orbitSp) < 1e-4 && tgt === 0) orbitSp = 0;
  const delta = orbitSp * dt;
  if (!orbitDirty && delta === 0) return;
  orbitDirty = false;
  orbitA += delta;
  for (const p of orbitNodes) {
    const a = orbitA + p.i * TAU / orbitNodes.length;
    p.x = currentLayout.orbitCx + currentLayout.orbitRx * Math.cos(a);
    p.y = currentLayout.orbitCy + currentLayout.orbitRy * Math.sin(a);
    p.el.style.transform = `translate3d(${p.x.toFixed(1)}px,${p.y.toFixed(1)}px,0)`;
  }
}

/* ---------- 6 WSL 终端 ---------- */
const TERM_SCRIPT = [
  ['cmd', 'wsl -l -v'],
  ['out', '  NAME              STATE           VERSION'],
  ['out', '<span class="ok">* Ubuntu-24.04      Running         2</span>'],
  ['out', '  docker-desktop    Stopped         2'],
  ['cmd', 'uname -r'],
  ['out', '5.15.167.4-microsoft-standard-WSL2'],
  ['cmd', 'uptime'],
  ['out', ' 20:08:49 up 3 days,  4:12,  load avg: 0.42 0.37 0.31'],
  ['cmd', 'free -h | grep Mem'],
  ['out', 'Mem:   15Gi   6.2Gi   7.1Gi   12Mi   2.1Gi   8.9Gi'],
  ['cmd', 'git -C ~/code/blog-next status -sb'],
  ['out', '<span class="ok">## main...origin/main</span>  M src/app/page.tsx'],
];
const termOut = $('#termOut');
termOut.innerHTML = '<span id="termHist"></span><span id="termPrompt"></span><span id="termTyped"></span><span class="cur"></span>';
const termHist = $('#termHist'), termPrompt = $('#termPrompt'), termTyped = $('#termTyped');
let termLines: string[] = [], termIdx = 0;
let nextTermStep = termStep;
let nextTermUpdate = 0;
const PROMPT = '<span class="p">jarvis@stark</span>:<span class="p">~</span>$ ';
function renderTermHistory() {
  termHist.innerHTML = termLines.slice(-13).join('\n');
  termPrompt.innerHTML = '';
  termTyped.textContent = '';
}
function renderTermTyping(typed: string) {
  if (!termPrompt.innerHTML) termPrompt.innerHTML = (termLines.length ? '\n' : '') + PROMPT;
  termTyped.textContent = typed;
}
function scheduleTermStep(step: () => void, delayMs: number) {
  nextTermStep = step;
  nextTermUpdate = animationTime + delayMs / 1000;
}
function termStep() {
  if (termIdx >= TERM_SCRIPT.length) {
    termIdx = 0;
    scheduleTermStep(() => {
      termLines = ['<span style="opacity:.5">[session refreshed · ' + new Date().toLocaleTimeString() + ']</span>'];
      renderTermHistory();
      termStep();
    }, 4000);
    return;
  }
  const [type, text] = TERM_SCRIPT[termIdx++];
  if (type === 'out') {
    termLines.push(text);
    renderTermHistory();
    scheduleTermStep(termStep, 140);
    return;
  }
  let i = 0;
  const typeIt = () => {
    renderTermTyping(text.slice(0, i));
    if (i++ < text.length) {
      scheduleTermStep(typeIt, rand(35, 95));
    } else {
      termLines.push(PROMPT + text);
      renderTermHistory();
      scheduleTermStep(termStep, 380);
    }
  };
  scheduleTermStep(typeIt, 600);
}

interface WslDistribution {
  name: string;
  isDefault: boolean;
}

const wslDialog = document.querySelector<HTMLDialogElement>('#wslDialog')!;
const wslList = document.querySelector<HTMLUListElement>('#wslList')!;
const wslMessage = document.querySelector<HTMLParagraphElement>('#wslMessage')!;
const wslDistributionsButton = document.querySelector<HTMLButtonElement>('#wslDistributions')!;
const refreshWslButton = document.querySelector<HTMLButtonElement>('#refreshWsl')!;
const openDefaultWslButton = document.querySelector<HTMLButtonElement>('#openDefaultWsl')!;
let openingWsl = false;

function showWslMessage(message: string) {
  wslMessage.textContent = message;
  wslMessage.hidden = !message;
}

async function openWsl(control: HTMLButtonElement, distro: string | null = null) {
  if (openingWsl) return;
  const fromList = wslList.contains(control);
  if (!nativeWindows) {
    showWslMessage(fromList ? `预览 · 打开 ${distro}` : '');
    if (!fromList) flashHeaderStatus('wslFlash', '✓ 预览终端');
    return;
  }

  openingWsl = true;
  control.setAttribute('aria-busy', 'true');
  if (fromList) showWslMessage('正在请求打开 WSL 终端…');
  try {
    await invoke('open_wsl_terminal', { distro });
    if (fromList && wslDialog.open) wslDialog.close();
    if (fromList) showWslMessage('');
    flashHeaderStatus('wslFlash', distro ? `✓ ${distro}` : '✓ 已启动终端');
  } catch (error) {
    const message = typeof error === 'string' ? error : '无法打开 WSL 终端';
    if (fromList || wslDialog.open) showWslMessage(message);
    if (!wslDialog.open) flashHeaderStatus('wslFlash', message, 'warn', 2400);
  } finally {
    control.removeAttribute('aria-busy');
    openingWsl = false;
  }
}

async function refreshWslDistributions() {
  if (openingWsl || refreshWslButton.hasAttribute('aria-busy')) return;
  refreshWslButton.setAttribute('aria-busy', 'true');
  wslList.replaceChildren();
  showWslMessage('正在读取 WSL 发行版…');
  try {
    const distributions = nativeWindows ? await invoke<WslDistribution[]>('list_wsl_distributions') : [
      { name: 'Ubuntu-24.04', isDefault: true },
      { name: 'docker-desktop', isDefault: false },
    ];
    const rows = document.createDocumentFragment();
    for (const distro of distributions) {
      const row = document.createElement('li');
      const details = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = distro.name;
      details.append(name);
      if (distro.isDefault) {
        const badge = document.createElement('span');
        badge.textContent = '系统默认';
        details.append(badge);
      }
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = '打开';
      open.setAttribute('aria-label', `打开 ${distro.name}`);
      open.addEventListener('click', () => void openWsl(open, distro.name));
      row.append(details, open);
      rows.append(row);
    }
    wslList.append(rows);
    const defaultDistro = distributions.find(d => d.isDefault) ?? distributions[0];
    const distroText = $('#wslDistroText');
    if (distroText) distroText.textContent = defaultDistro ? defaultDistro.name : '发行版';
    showWslMessage(distributions.length ? '' : '没有已安装的 WSL 发行版');
  } catch (error) {
    showWslMessage(typeof error === 'string' ? error : '无法读取 WSL 发行版');
  } finally {
    refreshWslButton.removeAttribute('aria-busy');
  }
}

$('#term').addEventListener('dblclick', event => {
  if (!wslDistributionsButton.contains(event.target)) void openWsl(openDefaultWslButton);
});
openDefaultWslButton.addEventListener('click', event => {
  if (event.detail === 0) void openWsl(openDefaultWslButton);
});
wslDistributionsButton.addEventListener('click', () => {
  if (!wslDialog.open) wslDialog.showModal();
});
refreshWslButton.addEventListener('click', () => void refreshWslDistributions());
$('#closeWsl').addEventListener('click', () => wslDialog.close());
if (!nativeWindows) {
  const logLabel = document.getElementById('wslLogLabel');
  if (logLabel) logLabel.textContent = '预览日志';
  const wslTitle = document.getElementById('wslDialogTitle');
  if (wslTitle) {
    const labelSpan = wslTitle.querySelector('span:last-child');
    if (labelSpan) labelSpan.textContent = 'WSL 发行版 · 预览';
  }
}
void refreshWslDistributions();

/* ---------- 桌面与性能偏好管理 ---------- */
async function savePreferences(patch: Partial<HudPreferences>): Promise<HudPreferences> {
  const next = normalizePreferences({ ...savedPreferences, ...patch }, legacyTrendingModel);
  if (nativeWindows) {
    const persisted = await invoke<HudPreferences>('save_hud_preferences', { preferences: next });
    savedPreferences = normalizePreferences(persisted, legacyTrendingModel);
  } else {
    if (!savePreviewPreferences(next)) throw '浏览器本地存储不可用，未能保存偏好';
    savedPreferences = next;
  }
  applyHudPreferences(savedPreferences);
  return savedPreferences;
}

let appliedPerfMode: PerformanceMode = savedPreferences.performanceMode;
let appliedTheme: HudTheme = savedPreferences.theme;
const perfTracker = new PerfTracker(60);
let perfTrackingEnabled = false;
let latestProcessMetrics: HudProcessMetrics | null = null;
let cloudVaultController: { open(): void; onVisibilityChange(visibility: HudVisibility): void } | null = null;
let cloudVaultLoading: Promise<void> | null = null;

const openCloudVaultBtn = document.getElementById('openCloudVault') as HTMLButtonElement | null;
const cloudVaultDot = document.getElementById('cloudVaultDot') as HTMLElement | null;

function applyCloudDockBadge(
  status: { connected: boolean; accountEmail: string | null; workspaceReady: boolean },
  vaultUnlocked = false,
) {
  if (cloudVaultDot) {
    cloudVaultDot.dataset.state = vaultUnlocked
      ? 'unlocked'
      : status.connected
        ? 'connected'
        : 'disconnected';
  }
  if (openCloudVaultBtn) {
    const account = status.accountEmail ? `（${status.accountEmail}）` : '';
    openCloudVaultBtn.title = vaultUnlocked
      ? `云匣 · 密码本已解锁${account}`
      : status.connected
        ? `云匣 · 已连接 Google Drive${account}`
        : '云匣 · Google Drive 云端文件、笔记与密码本';
  }
}

async function openCloudVaultWorkbench() {
  if (cloudVaultController) {
    cloudVaultController.open();
    return;
  }
  if (!cloudVaultLoading) {
    cloudVaultLoading = import('./cloudVault')
      .then(({ initCloudVault }) => {
        cloudVaultController = initCloudVault({
          nativeWindows,
          getModels,
          onOpenAiSettings: () => {
            (document.getElementById('openSettings') as HTMLButtonElement | null)?.click();
          },
          onStatusChange: applyCloudDockBadge,
          onToast: silentNotify,
        });
        cloudVaultController.onVisibilityChange(currentVisibility);
        cloudVaultController.open();
      })
      .catch(error => {
        console.error('无法加载云匣模块', error);
        flashCoreStatus('云匣模块加载失败', 'warn');
      })
      .finally(() => {
        cloudVaultLoading = null;
      });
  }
  await cloudVaultLoading;
}

openCloudVaultBtn?.addEventListener('click', () => {
  void openCloudVaultWorkbench();
});

function applyHudPreferences(prefs: HudPreferences) {
  const isStatic = prefs.performanceMode === 'static';
  const isEco = prefs.performanceMode === 'eco';
  const modeChanged = prefs.performanceMode !== appliedPerfMode;
  const themeChanged = prefs.theme !== appliedTheme;
  appliedPerfMode = prefs.performanceMode;
  appliedTheme = prefs.theme;
  applyDocumentTheme(prefs.theme);
  document.documentElement.classList.toggle('hud-static', isStatic);
  document.documentElement.classList.toggle('hud-eco', isEco);
  const vignetteEl = $('#vignette') as HTMLElement | null;
  if (vignetteEl) vignetteEl.classList.toggle('with-scan', prefs.backgroundEffects && prefs.theme !== 'ivory');
  const noiseEl = $('#noise') as HTMLElement | null;
  const showNoise = prefs.backgroundEffects && prefs.performanceMode === 'standard' && prefs.theme !== 'ivory';
  if (showNoise) ensureNoise();
  if (noiseEl) noiseEl.hidden = !showNoise;
  if (themeChanged) {
    renderClockSvg(prefs.theme);
    applyGaugeTheme(prefs.theme);
  }
  if (currentScaleMode !== prefs.uiScaleMode) {
    currentScaleMode = prefs.uiScaleMode;
    fit(true);
  } else if (modeChanged || themeChanged) {
    resizeCanvases();
  }
  if (modeChanged) perfTracker.reset();
  bgStaticDrawn = false;
  orbitDirty = true;
  syncAnimationState();
  if (currentVisibility !== 'paused') {
    drawBg(animationTime, 0);
    drawOrbit(0);
    drawCore(animationTime, 0);
    tickClock();
  }
}

function setupDesktopSettings() {
  const settingsDialog = document.getElementById('settingsDialog') as HTMLDialogElement | null;
  const form = document.getElementById('desktopSettings') as HTMLFormElement | null;
  const prefTheme = document.getElementById('prefTheme') as HTMLSelectElement | null;
  const perfMode = document.getElementById('prefPerfMode') as HTMLSelectElement | null;
  const uiScale = document.getElementById('prefUiScale') as HTMLSelectElement | null;
  const autoOcclusion = document.getElementById('prefAutoOcclusion') as HTMLInputElement | null;
  const hideIcons = document.getElementById('prefHideIcons') as HTMLInputElement | null;
  const orbitRotation = document.getElementById('prefOrbitRotation') as HTMLInputElement | null;
  const bgEffects = document.getElementById('prefBgEffects') as HTMLInputElement | null;
  const autostartToggle = document.getElementById('prefAutostart') as HTMLInputElement | null;
  const autostartCard = document.getElementById('autostartCard') as HTMLElement | null;
  const autostartBadge = document.getElementById('autostartStateBadge') as HTMLElement | null;
  const defaultsBtn = document.getElementById('desktopDefaults') as HTMLButtonElement | null;
  const statusEl = document.getElementById('desktopSettingsStatus');
  if (!settingsDialog || !form || !perfMode || !uiScale || !autoOcclusion || !hideIcons || !orbitRotation || !bgEffects || !defaultsBtn || !statusEl) return;

  const themeCards = Array.from(document.querySelectorAll<HTMLButtonElement>('#themeModeCards .theme-card'));
  const perfCards = Array.from(document.querySelectorAll<HTMLButtonElement>('#perfModeCards .perf-card'));
  const scaleButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#uiScaleBlade button'));
  const perfVisibilityBadge = document.getElementById('perfVisibilityBadge');
  const perfFpsBadge = document.getElementById('perfFpsBadge');
  const perfProcessBadge = document.getElementById('perfProcessBadge');
  const appVersionBadge = document.getElementById('appVersionBadge');
  const openLogsDirBtn = document.getElementById('openLogsDir') as HTMLButtonElement | null;
  const copyPerfReportBtn = document.getElementById('copyPerfReport') as HTMLButtonElement | null;
  if (appVersionBadge) appVersionBadge.textContent = formatVersionBadge(appDiagnostics.version);
  let telemetryTimer: number | undefined;
  let telemetryPending = false;
  let telemetrySeq = 0;

  const renderPerfTelemetry = () => {
    if (!perfVisibilityBadge || !perfFpsBadge || !perfProcessBadge) return;
    const snap = perfTracker.snapshot(currentVisibility, savedPreferences.performanceMode);
    const view = formatPerfBadges(snap, latestProcessMetrics, nativeWindows);
    perfVisibilityBadge.textContent = view.visibilityText;
    perfFpsBadge.textContent = view.fpsText;
    perfProcessBadge.textContent = view.processText;
    perfProcessBadge.classList.toggle('live', view.processTone === 'live');
    perfProcessBadge.classList.toggle('cost', view.processTone === 'cost');
  };

  const pollPerfMetrics = () => {
    if (!perfTrackingEnabled) return;
    renderPerfTelemetry();
    if (!nativeWindows || telemetryPending) return;
    telemetryPending = true;
    const seq = telemetrySeq;
    void invoke<HudProcessMetrics>('get_hud_process_metrics')
      .then(metrics => {
        if (seq !== telemetrySeq || !perfTrackingEnabled) return;
        latestProcessMetrics = metrics;
        renderPerfTelemetry();
      })
      .catch(() => {
        if (seq !== telemetrySeq || !perfTrackingEnabled) return;
        if (perfProcessBadge) perfProcessBadge.textContent = '进程树 读取失败';
      })
      .finally(() => {
        telemetryPending = false;
      });
  };

  const setPerfTelemetryActive = (active: boolean) => {
    if (perfTrackingEnabled === active) {
      if (active) renderPerfTelemetry();
      return;
    }
    perfTrackingEnabled = active;
    telemetrySeq++;
    window.clearInterval(telemetryTimer);
    telemetryTimer = undefined;
    if (active) {
      perfTracker.reset();
      latestProcessMetrics = null;
      pollPerfMetrics();
      telemetryTimer = window.setInterval(pollPerfMetrics, 2000);
    }
  };

  if (openLogsDirBtn) {
    openLogsDirBtn.onclick = async () => {
      if (!nativeWindows) {
        statusEl.classList.remove('error');
        statusEl.textContent = '浏览器预览模式无本地日志目录';
        return;
      }
      try {
        await invoke('open_logs_dir');
        flashControl(openLogsDirBtn, 1100);
        flashSettingsSync('✓ 已打开日志目录');
      } catch (error) {
        statusEl.classList.add('error');
        statusEl.textContent = typeof error === 'string' ? error : '无法打开日志目录';
      }
    };
  }

  if (copyPerfReportBtn) {
    copyPerfReportBtn.onclick = async () => {
      const snap = perfTracker.snapshot(currentVisibility, savedPreferences.performanceMode);
      const displayText = formatDisplayTelemetry(
        nativeDisplayInfo,
        innerWidth,
        innerHeight,
        window.devicePixelRatio || 1,
        nativeWindows,
      );
      const report = formatPerfReport(snap, latestProcessMetrics, displayText, nativeWindows, {
        version: formatVersionBadge(appDiagnostics.version),
        theme: savedPreferences.theme === 'ivory' ? '暖米白' : '冰蓝全息',
        configRecoveryBackup: appDiagnostics.configRecoveryBackup,
        previousUncleanExit: appDiagnostics.previousUncleanExit,
      });
      try {
        await navigator.clipboard.writeText(report);
        flashControl(copyPerfReportBtn, 1100);
        flashSettingsSync('✓ 已复制报告');
      } catch {
        statusEl.classList.add('error');
        statusEl.textContent = '无法写入剪贴板，请检查系统权限';
      }
    };
  }

  let pendingWrite = Promise.resolve();
  let pendingAutostart = Promise.resolve();
  let autostartStatus: AutostartStatus = nativeWindows
    ? defaultAutostartStatus(true)
    : loadPreviewAutostart();
  let autostartRequestSeq = 0;

  const renderAutostart = (status: AutostartStatus) => {
    autostartStatus = status;
    if (!autostartToggle || !autostartBadge) return;
    const view = describeAutostartStatus(status, nativeWindows);
    autostartToggle.checked = view.checked;
    autostartToggle.disabled = view.disabled;
    autostartBadge.textContent = view.badgeText;
    autostartBadge.classList.toggle('live', view.badgeTone === 'live');
    autostartBadge.classList.toggle('cost', view.badgeTone === 'cost');
    if (autostartCard) autostartCard.title = view.tip;
  };

  const refreshAutostart = () => {
    if (!autostartToggle || !autostartBadge) return;
    if (!nativeWindows) {
      renderAutostart(loadPreviewAutostart());
      return;
    }
    const seq = ++autostartRequestSeq;
    autostartToggle.disabled = true;
    autostartBadge.textContent = '读取中';
    autostartBadge.classList.remove('live', 'cost');
    void invoke<AutostartStatus>('get_autostart_status')
      .then(raw => {
        if (seq !== autostartRequestSeq) return;
        renderAutostart(normalizeAutostartStatus(raw, true));
      })
      .catch(error => {
        if (seq !== autostartRequestSeq) return;
        renderAutostart(defaultAutostartStatus(false));
        statusEl.classList.add('error');
        statusEl.textContent = typeof error === 'string' ? error : '无法读取开机自启动状态';
      });
  };

  const syncThemeCards = (theme: HudTheme) => {
    for (const card of themeCards) {
      const selected = card.dataset.theme === theme;
      card.classList.toggle('active', selected);
      card.setAttribute('aria-pressed', String(selected));
    }
  };

  const syncPerfCards = (mode: PerformanceMode) => {
    for (const card of perfCards) {
      card.classList.toggle('active', card.dataset.mode === mode);
    }
  };

  const syncScaleButtons = (mode: UiScaleMode) => {
    for (const button of scaleButtons) {
      button.classList.toggle('active', button.dataset.value === mode);
    }
  };

  const readDraft = (): HudPreferences => ({
    ...savedPreferences,
    theme: normalizeHudTheme(prefTheme?.value ?? savedPreferences.theme),
    performanceMode: perfMode.value as PerformanceMode,
    uiScaleMode: normalizeUiScaleMode(uiScale.value),
    autoOcclusionPause: autoOcclusion.checked,
    hideDesktopIcons: hideIcons.checked,
    orbitRotation: orbitRotation.checked,
    backgroundEffects: bgEffects.checked,
  });

  const fillDesktopForm = (prefs: HudPreferences) => {
    if (prefTheme) prefTheme.value = prefs.theme;
    syncThemeCards(prefs.theme);
    perfMode.value = prefs.performanceMode;
    syncPerfCards(prefs.performanceMode);
    uiScale.value = prefs.uiScaleMode;
    syncScaleButtons(prefs.uiScaleMode);
    autoOcclusion.checked = prefs.autoOcclusionPause;
    hideIcons.checked = prefs.hideDesktopIcons;
    orbitRotation.checked = prefs.orbitRotation;
    bgEffects.checked = prefs.backgroundEffects;
    updateDisplayBadges();
  };

  // Instant-Apply: persist and reflect desktop/performance preferences immediately.
  const applyInstant = (draft: HudPreferences) => {
    statusEl.classList.remove('error');
    statusEl.textContent = '';
    setSectionDirty('desktop', false);
    pendingWrite = pendingWrite.then(async () => {
      try {
        await savePreferences(draft);
        flashSettingsSync();
      } catch (error) {
        statusEl.classList.add('error');
        statusEl.textContent = typeof error === 'string' ? error : '保存桌面设置失败';
        fillDesktopForm(savedPreferences);
      }
    });
  };

  const prepareDesktopSettings = () => {
    fillDesktopForm(savedPreferences);
    refreshAutostart();
    setSectionDirty('desktop', false);
    statusEl.classList.remove('error');
    statusEl.textContent = '';
  };

  if (autostartToggle) {
    renderAutostart(autostartStatus);
    autostartToggle.onchange = () => {
      const targetEnabled = autostartToggle.checked;
      const previous = autostartStatus;
      statusEl.classList.remove('error');
      statusEl.textContent = '';
      autostartToggle.disabled = true;
      autostartRequestSeq++;
      pendingAutostart = pendingAutostart.then(async () => {
        try {
          if (nativeWindows) {
            const raw = await invoke<AutostartStatus>('set_autostart_enabled', { enabled: targetEnabled });
            const next = normalizeAutostartStatus(raw, true);
            renderAutostart(next);
            flashSettingsSync(next.enabled ? '✓ 已启用开机自启动' : '✓ 已关闭开机自启动');
          } else {
            if (!savePreviewAutostart(targetEnabled)) throw '浏览器本地存储不可用，未能保存自启动模拟状态';
            const next = loadPreviewAutostart();
            renderAutostart(next);
            flashSettingsSync(next.enabled ? '✓ 已启用开机自启动（预览）' : '✓ 已关闭开机自启动（预览）');
          }
        } catch (error) {
          renderAutostart(previous);
          statusEl.classList.add('error');
          statusEl.textContent = typeof error === 'string' ? error : '更新开机自启动设置失败';
        }
      });
    };
  }

  for (const card of themeCards) {
    card.onclick = () => {
      const theme = normalizeHudTheme(card.dataset.theme);
      if (theme === (prefTheme?.value ?? savedPreferences.theme)) return;
      if (prefTheme) prefTheme.value = theme;
      syncThemeCards(theme);
      applyInstant({ ...readDraft(), theme });
    };
  }
  for (const card of perfCards) {
    card.onclick = () => {
      const mode = card.dataset.mode as PerformanceMode | undefined;
      if (!mode || mode === perfMode.value) return;
      perfMode.value = mode;
      syncPerfCards(mode);
      applyInstant(readDraft());
    };
  }
  for (const button of scaleButtons) {
    button.onclick = () => {
      const mode = normalizeUiScaleMode(button.dataset.value);
      if (mode === uiScale.value) return;
      uiScale.value = mode;
      syncScaleButtons(mode);
      applyInstant(readDraft());
    };
  }
  for (const control of [prefTheme, perfMode, uiScale, autoOcclusion, hideIcons, orbitRotation, bgEffects]) {
    if (!control) continue;
    control.onchange = () => {
      if (prefTheme) syncThemeCards(normalizeHudTheme(prefTheme.value));
      syncPerfCards(perfMode.value as PerformanceMode);
      syncScaleButtons(normalizeUiScaleMode(uiScale.value));
      applyInstant(readDraft());
    };
  }
  defaultsBtn.onclick = () => {
    const next = { ...savedPreferences, ...defaultPreferences(), trendingPeriod: savedPreferences.trendingPeriod, trendingModelId: savedPreferences.trendingModelId };
    fillDesktopForm(next);
    applyInstant(next);
  };
  settingsDialog.addEventListener('prepare-settings', prepareDesktopSettings);
  settingsDialog.addEventListener('settings-section-changed', event => {
    const section = (event as CustomEvent<string>).detail;
    setPerfTelemetryActive(settingsDialog.open && section === 'desktop');
  });
  settingsDialog.addEventListener('close', () => setPerfTelemetryActive(false));
  registerSectionReset('desktop', prepareDesktopSettings);
  form.onsubmit = event => {
    event.preventDefault();
    applyInstant(readDraft());
  };
}

/* ---------- AI 对话与各面板 ---------- */
setupSettings(nativeWindows, silentNotify);
const { getModels, askQuestion } = setupChat(nativeWindows, busy => setCoreState(busy ? 'thinking' : 'idle'), silentNotify);
const syncHorizon = setupHorizon(nativeWindows, silentNotify, askQuestion, getModels);
const trendingController = setupTrending(nativeWindows, getModels, silentNotify, {
  get: () => ({
    trendingPeriod: savedPreferences.trendingPeriod,
    trendingModelId: savedPreferences.trendingModelId,
  }),
  save: async patch => {
    await savePreferences(patch);
  },
});
const syncTrending = trendingController.sync;
applyTrendingPreferences = trendingController.applyPreferences;
const syncNews = setupNews(nativeWindows, getModels, silentNotify);
setupDesktopSettings();

/* ---------- 主循环与可见状态（30fps 标准 / 15fps 省电 / 静态节能 / 部分遮挡 12fps / 全遮挡暂停） ---------- */
let hostVisibility: HudVisibility = 'active';
let raf: number | null = null;
let rafTimer: number | null = null;
let staticTimer: number | null = null;
let metricsActive = false;
let lastDraw = 0, clockAcc = 0, animationTime = 0;

function stopFrameLoop() {
  if (raf !== null) { cancelAnimationFrame(raf); raf = null; }
  if (rafTimer !== null) { window.clearTimeout(rafTimer); rafTimer = null; }
}

function scheduleNextFrame(minInterval: number) {
  if (!Number.isFinite(minInterval)) return;
  const delay = scheduleDelayMs(minInterval);
  if (delay > 0) {
    rafTimer = window.setTimeout(() => {
      rafTimer = null;
      if (raf === null && currentVisibility !== 'paused' && savedPreferences.performanceMode !== 'static') {
        raf = requestAnimationFrame(loop);
      }
    }, delay);
  } else {
    raf = requestAnimationFrame(loop);
  }
}

function renderStaticFrame() {
  drawBg(animationTime, 0);
  orbitDirty = true;
  drawOrbit(0);
  drawCore(animationTime, 0);
  drawStats(1);
  tickClock();
}

function loop(now) {
  raf = null;
  const minInterval = targetFrameIntervalMs(currentVisibility, savedPreferences.performanceMode);
  if (!Number.isFinite(minInterval)) {
    lastDraw = 0;
    return;
  }
  if (!shouldRenderFrame(now, lastDraw, minInterval)) {
    raf = requestAnimationFrame(loop);
    return;
  }
  const intervalMs = lastDraw > 0 ? now - lastDraw : 0;
  const dt = lastDraw > 0 ? clamp(intervalMs / 1000, 0, .1) : 1 / 30;
  lastDraw = now;
  animationTime += dt;
  const measure = perfTrackingEnabled;
  const t0 = measure ? performance.now() : 0;
  drawBg(animationTime, dt);
  drawOrbit(dt);
  drawCore(animationTime, dt);
  drawStats(dt);
  if (currentVisibility === 'active' && animationTime >= nextTermUpdate) nextTermStep();
  const clockStep = currentVisibility === 'throttled' ? 1 : savedPreferences.performanceMode === 'eco' ? .5 : .25;
  clockAcc += dt;
  if (clockAcc >= clockStep) { clockAcc = 0; tickClock(); }
  if (measure) perfTracker.record(performance.now() - t0, intervalMs);
  scheduleNextFrame(minInterval);
}

function syncAnimationState() {
  const nextVisibility = effectiveVisibility(
    document.hidden,
    hostVisibility,
    savedPreferences.autoOcclusionPause,
  );
  currentVisibility = nextVisibility;
  const paused = nextVisibility === 'paused';
  const throttled = nextVisibility === 'throttled';
  const isStatic = savedPreferences.performanceMode === 'static';
  document.documentElement.classList.toggle('hud-paused', paused);
  document.documentElement.classList.toggle('hud-throttled', throttled);
  document.documentElement.classList.toggle('hud-static', isStatic);
  bgStaticDrawn = false;
  syncHorizon(!paused);
  syncNews(!paused);
  syncTrending(!paused);
  cloudVaultController?.onVisibilityChange(nextVisibility);

  if (nativeWindows) {
    if (!paused && !metricsActive) {
      for (const s of stats) setMetric(s, null, '正在采样');
    }
    metricsActive = !paused;
    pollSystem(!paused);
    pollGpu(!paused);
  }

  if (paused) {
    stopFrameLoop();
    if (staticTimer !== null) { window.clearInterval(staticTimer); staticTimer = null; }
    lastDraw = 0;
    if (flashAnimation?.playState === 'running') flashAnimation.pause();
  } else if (isStatic) {
    stopFrameLoop();
    lastDraw = 0;
    renderStaticFrame();
    if (staticTimer === null) {
      staticTimer = window.setInterval(() => {
        tickClock();
        drawStats(1);
      }, 1000);
    }
  } else {
    if (staticTimer !== null) { window.clearInterval(staticTimer); staticTimer = null; }
    if (raf === null && rafTimer === null) {
      if (flashAnimation?.playState === 'paused') flashAnimation.play();
      clockAcc = 0;
      tickClock();
      lastDraw = 0;
      raf = requestAnimationFrame(loop);
    } else if (nextVisibility === 'active') {
      if (rafTimer !== null) {
        window.clearTimeout(rafTimer);
        rafTimer = null;
        if (raf === null) raf = requestAnimationFrame(loop);
      }
      clockAcc = 0;
      tickClock();
    }
  }
}

async function watchHudVisibility() {
  let receivedVisibility = false;
  let receivedAny = false;
  await listen<HudVisibility>('hud-visibility-changed', ({ payload }) => {
    receivedVisibility = true;
    receivedAny = true;
    hostVisibility = normalizeVisibility(payload);
    syncAnimationState();
  });
  await listen<boolean>('fullscreen-coverage-changed', ({ payload }) => {
    if (receivedVisibility) return;
    receivedAny = true;
    hostVisibility = normalizeVisibility(payload);
    syncAnimationState();
  });
  const initial = await invoke<HudVisibility>('hud_visibility')
    .catch(() => invoke<boolean>('fullscreen_covered'));
  if (!receivedAny) {
    hostVisibility = normalizeVisibility(initial);
    syncAnimationState();
  }
}

async function watchDisplayInfo() {
  await listen<DisplayTelemetry>('hud-display-changed', ({ payload }) => {
    nativeDisplayInfo = payload;
    updateDisplayBadges();
    fit(false);
  });
  const initial = await invoke<DisplayTelemetry>('get_display_info').catch(() => null);
  if (initial) {
    nativeDisplayInfo = initial;
    updateDisplayBadges();
  }
}

document.addEventListener('visibilitychange', syncAnimationState);
addEventListener('resize', () => fit(false));
fit(true);
applyHudPreferences(savedPreferences);
if (isTauri()) {
  void watchHudVisibility().catch(error => console.error('无法读取窗口遮挡状态', error));
}
if (nativeWindows) {
  void watchDisplayInfo().catch(error => console.error('无法读取显示器信息', error));
}
})();
