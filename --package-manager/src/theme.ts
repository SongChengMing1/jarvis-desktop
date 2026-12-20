export type HudTheme = 'jarvis' | 'ivory';

export const VALID_HUD_THEMES: readonly HudTheme[] = ['jarvis', 'ivory'];

export function normalizeHudTheme(value: unknown): HudTheme {
  return value === 'ivory' ? 'ivory' : 'jarvis';
}

export function applyDocumentTheme(theme: HudTheme) {
  if (typeof document === 'undefined' || !document.documentElement) return;
  document.documentElement.dataset.theme = theme;
}

export interface ClockSvgPalette {
  outerRing: string;
  tickMajor: string;
  tickMinor: string;
  secArc: string;
  secArcGlow: string;
  innerDash: string;
  handFill: string;
  secText: string;
  secLabel: string;
  handShape: 'triangle' | 'dot';
  lineCap: 'butt' | 'round';
  textWeight: string;
}

export interface GaugeSvgPalette {
  tickMajor: string;
  tickMinor: string;
  track: string;
  arc: string;
  arcGlow: string;
  arcHot: string;
  arcHotGlow: string;
  spark: string;
  sparkHot: string;
  needleFill: string;
  needleStroke: string;
  lineCap: 'butt' | 'round';
}

export interface ThemePalette {
  id: HudTheme;
  label: string;
  dustColors: readonly [string, string, string, string];
  hasScanStrip: boolean;
  clock: ClockSvgPalette;
  gauge: GaugeSvgPalette;
}

const JARVIS_PALETTE: ThemePalette = {
  id: 'jarvis',
  label: '冰蓝全息',
  dustColors: [
    'rgba(150,240,255,.16)',
    'rgba(150,240,255,.30)',
    'rgba(150,240,255,.42)',
    'rgba(150,240,255,.54)',
  ],
  hasScanStrip: true,
  clock: {
    outerRing: 'rgba(95,244,255,.25)',
    tickMajor: 'rgba(95,244,255,.9)',
    tickMinor: 'rgba(95,244,255,.35)',
    secArc: '#5ff4ff',
    secArcGlow: 'rgba(95,244,255,.24)',
    innerDash: 'rgba(95,244,255,.2)',
    handFill: '#fff',
    secText: '#fff',
    secLabel: '#5ff4ff',
    handShape: 'triangle',
    lineCap: 'butt',
    textWeight: '400',
  },
  gauge: {
    tickMajor: 'rgba(95,244,255,.78)',
    tickMinor: 'rgba(95,244,255,.26)',
    track: 'rgba(95,244,255,.11)',
    arc: '#5ff4ff',
    arcGlow: 'rgba(95,244,255,.22)',
    arcHot: '#ffb648',
    arcHotGlow: 'rgba(255,182,72,.26)',
    spark: '#5ff4ff',
    sparkHot: '#ffb648',
    needleFill: '#fff',
    needleStroke: 'none',
    lineCap: 'butt',
  },
};

const IVORY_PALETTE: ThemePalette = {
  id: 'ivory',
  label: '暖米白 · 璇玑',
  dustColors: [
    'rgba(196,114,57,.10)',
    'rgba(196,114,57,.17)',
    'rgba(176,144,104,.22)',
    'rgba(196,114,57,.28)',
  ],
  hasScanStrip: false,
  clock: {
    outerRing: 'rgba(116,98,78,.16)',
    tickMajor: 'rgba(196,114,57,.82)',
    tickMinor: 'rgba(116,98,78,.22)',
    secArc: '#C47239',
    secArcGlow: 'rgba(196,114,57,.16)',
    innerDash: 'rgba(116,98,78,.16)',
    handFill: '#C47239',
    secText: '#241F1A',
    secLabel: '#84786B',
    handShape: 'dot',
    lineCap: 'round',
    textWeight: '600',
  },
  gauge: {
    tickMajor: 'rgba(196,114,57,.62)',
    tickMinor: 'rgba(116,98,78,.22)',
    track: 'rgba(116,98,78,.13)',
    arc: '#C47239',
    arcGlow: 'rgba(196,114,57,.15)',
    arcHot: '#D47E1A',
    arcHotGlow: 'rgba(212,126,26,.22)',
    spark: '#C47239',
    sparkHot: '#D47E1A',
    needleFill: '#FFFDF9',
    needleStroke: '#C47239',
    lineCap: 'round',
  },
};

export function getThemePalette(theme: HudTheme): ThemePalette {
  return theme === 'ivory' ? IVORY_PALETTE : JARVIS_PALETTE;
}

/* =========================================================
   WARM IVORY BACKGROUND (Parchment Gradient + Micro-Dot Grid)
   ========================================================= */
export function drawIvoryBackground(h: CanvasRenderingContext2D, W: number, H: number, layoutScale: number) {
  const base = h.createLinearGradient(0, 0, W, H);
  base.addColorStop(0, '#F6F0E6');
  base.addColorStop(0.55, '#F1EAE0');
  base.addColorStop(1, '#E9E0D2');
  h.fillStyle = base;
  h.fillRect(0, 0, W, H);

  const sun = h.createRadialGradient(W * 0.5, H * 0.42, 0, W * 0.5, H * 0.42, H * 0.72);
  sun.addColorStop(0, 'rgba(255,253,248,.82)');
  sun.addColorStop(0.55, 'rgba(216,148,92,.075)');
  sun.addColorStop(1, 'rgba(233,224,210,0)');
  h.fillStyle = sun;
  h.fillRect(0, 0, W, H);

  const step = Math.max(22, Math.round(30 * Math.max(layoutScale, 0.75)));
  const offset = Math.floor(step / 2);
  h.fillStyle = 'rgba(130,112,92,.13)';
  for (let x = offset; x < W; x += step) {
    for (let y = offset; y < H; y += step) {
      h.fillRect(x, y, 1.4, 1.4);
    }
  }
}

export function createIvoryBoostGradient(bgx: CanvasRenderingContext2D, W: number, H: number): CanvasGradient {
  const g = bgx.createRadialGradient(W / 2, H * 0.42, 0, W / 2, H * 0.42, H * 0.75);
  g.addColorStop(0, 'rgba(196,114,57,.16)');
  g.addColorStop(0.45, 'rgba(216,148,92,.06)');
  g.addColorStop(1, 'rgba(242,235,224,0)');
  return g;
}

/* =========================================================
   WARM IVORY CENTRAL CORE — 璇玑星晷 (24 Solar Terms Armillary)
   Static bezel & cardinal labels pre-rendered offscreen;
   zero per-frame array/string allocations in the hot draw loop.
   ========================================================= */
const TAU = Math.PI * 2;
export const ARMILLARY_STATIC_SIZE = 720;

const ARM_STAR_COUNT = 24;
const ARM_STAR_X = new Float32Array(ARM_STAR_COUNT);
const ARM_STAR_Y = new Float32Array(ARM_STAR_COUNT);
const ARM_STAR_Z = new Float32Array(ARM_STAR_COUNT);
const ARM_STAR_BIG = new Uint8Array(ARM_STAR_COUNT);
const ARM_PROJ_X = new Float32Array(ARM_STAR_COUNT);
const ARM_PROJ_Y = new Float32Array(ARM_STAR_COUNT);
const ARM_PROJ_DEP = new Float32Array(ARM_STAR_COUNT);

for (let i = 0; i < ARM_STAR_COUNT; i++) {
  const phi = Math.acos(1 - (2 * (i + 0.5)) / ARM_STAR_COUNT);
  const theta = Math.PI * (1 + Math.sqrt(5)) * i;
  ARM_STAR_X[i] = Math.sin(phi) * Math.cos(theta);
  ARM_STAR_Y[i] = Math.cos(phi);
  ARM_STAR_Z[i] = Math.sin(phi) * Math.sin(theta);
  ARM_STAR_BIG[i] = i % 4 === 0 ? 1 : 0;
}

// Pre-computed depth-bucketed stroke palettes (avoids per-segment template string allocation).
const RING_PRIMARY_BUCKETS = [
  'rgba(196,114,57,.16)',
  'rgba(196,114,57,.30)',
  'rgba(196,114,57,.46)',
  'rgba(196,114,57,.62)',
  'rgba(196,114,57,.78)',
] as const;

const RING_SECONDARY_BUCKETS = [
  'rgba(116,98,78,.11)',
  'rgba(116,98,78,.20)',
  'rgba(116,98,78,.31)',
  'rgba(116,98,78,.42)',
  'rgba(116,98,78,.54)',
] as const;

const STAR_BIG_BUCKETS = [
  'rgba(196,114,57,.30)',
  'rgba(196,114,57,.52)',
  'rgba(196,114,57,.74)',
  'rgba(196,114,57,.92)',
] as const;

const STAR_SMALL_BUCKETS = [
  'rgba(116,98,78,.18)',
  'rgba(116,98,78,.30)',
  'rgba(116,98,78,.42)',
  'rgba(116,98,78,.54)',
] as const;

export function buildArmillaryStaticLayer(d: number): HTMLCanvasElement {
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(ARMILLARY_STATIC_SIZE * d));
  cv.height = Math.max(1, Math.round(ARMILLARY_STATIC_SIZE * d));
  const c = cv.getContext('2d');
  if (!c) return cv;
  c.setTransform(d, 0, 0, d, 0, 0);
  c.translate(ARMILLARY_STATIC_SIZE / 2, ARMILLARY_STATIC_SIZE / 2);

  // Soft warm zenith halo
  const glow = c.createRadialGradient(0, 0, 20, 0, 0, 320);
  glow.addColorStop(0, 'rgba(255,253,249,.94)');
  glow.addColorStop(0.45, 'rgba(196,114,57,.085)');
  glow.addColorStop(1, 'rgba(242,235,224,0)');
  c.fillStyle = glow;
  c.beginPath();
  c.arc(0, 0, 320, 0, TAU);
  c.fill();

  // Outer 24 solar-term ring (廿四节气环)
  c.strokeStyle = 'rgba(116,98,78,.18)';
  c.lineWidth = 1;
  c.beginPath();
  c.arc(0, 0, 268, 0, TAU);
  c.stroke();

  c.strokeStyle = 'rgba(116,98,78,.11)';
  c.beginPath();
  c.arc(0, 0, 250, 0, TAU);
  c.stroke();

  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * TAU - Math.PI / 2;
    const cardinal = i % 6 === 0;
    const px = Math.cos(a) * 268;
    const py = Math.sin(a) * 268;
    if (cardinal) {
      c.save();
      c.translate(px, py);
      c.rotate(Math.PI / 4);
      c.fillStyle = '#C47239';
      c.fillRect(-3.4, -3.4, 6.8, 6.8);
      c.restore();
    } else {
      c.fillStyle = i % 3 === 0 ? 'rgba(196,114,57,.48)' : 'rgba(116,98,78,.36)';
      c.beginPath();
      c.arc(px, py, i % 3 === 0 ? 2 : 1.5, 0, TAU);
      c.fill();
    }
  }

  // Four seasonal cardinal markers in refined Song/Serif typography
  c.fillStyle = 'rgba(104,88,72,.78)';
  c.font = '500 13px "Songti SC","SimSun","STSong","Microsoft YaHei UI",serif';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  const terms: readonly [string, number, number][] = [
    ['春分', 0, -292],
    ['夏至', 298, 0],
    ['秋分', 0, 292],
    ['冬至', -298, 0],
  ];
  for (const [txt, tx, ty] of terms) c.fillText(txt, tx, ty);

  return cv;
}

export function createArmillarySunGradient(c: CanvasRenderingContext2D): CanvasGradient {
  const g = c.createRadialGradient(-8, -8, 3, 0, 0, 38);
  g.addColorStop(0, '#E69F68');
  g.addColorStop(0.66, '#C47239');
  g.addColorStop(1, '#A45320');
  return g;
}

function drawTiltedArmillaryRing(
  c: CanvasRenderingContext2D,
  rad: number,
  tiltX: number,
  tiltY: number,
  spin: number,
  primary: boolean,
  segs: number,
) {
  const cosX = Math.cos(tiltX);
  const sinX = Math.sin(tiltX);
  const cosY = Math.cos(tiltY);
  const sinY = Math.sin(tiltY);
  const buckets = primary ? RING_PRIMARY_BUCKETS : RING_SECONDARY_BUCKETS;
  const maxB = buckets.length - 1;

  let prevX = 0;
  let prevY = 0;
  let prevZ = 0;
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * TAU + spin;
    const x0 = Math.cos(a) * rad;
    const y0 = Math.sin(a) * rad;
    const y1 = y0 * cosX;
    const z1 = y0 * sinX;
    const x2 = x0 * cosY + z1 * sinY;
    const z2 = -x0 * sinY + z1 * cosY;
    if (i > 0) {
      const depth = ((prevZ + z2) * 0.5 + rad) / (2 * rad);
      const bi = Math.max(0, Math.min(maxB, (depth * buckets.length) | 0));
      c.strokeStyle = buckets[bi];
      c.lineWidth = primary ? (1.0 + depth * 1.5) : (0.75 + depth * 1.0);
      c.beginPath();
      c.moveTo(prevX, prevY);
      c.lineTo(x2, y1);
      c.stroke();
    }
    prevX = x2;
    prevY = y1;
    prevZ = z2;
  }
}

export interface ArmillaryDrawOptions {
  t: number;
  rot: number;
  boost: number;
  act: number;
  breathe: number;
  orbitRx: number;
  orbitRy: number;
  orbitBraked: boolean;
  throttled: boolean;
  staticLayer: HTMLCanvasElement;
  sunGradient: CanvasGradient;
  waves: { r: number; d: number; life: number }[];
  dt: number;
}

export function drawArmillaryCore(c: CanvasRenderingContext2D, opts: ArmillaryDrawOptions) {
  const { t, rot, boost, act, breathe, orbitRx, orbitRy, orbitBraked, throttled, staticLayer, sunGradient, waves, dt } = opts;

  // 1. Pre-rendered zenith halo + 24 solar-term ring + 春分/夏至/秋分/冬至
  c.drawImage(
    staticLayer,
    -ARMILLARY_STATIC_SIZE / 2,
    -ARMILLARY_STATIC_SIZE / 2,
    ARMILLARY_STATIC_SIZE,
    ARMILLARY_STATIC_SIZE,
  );

  // 2. Project orbit ellipse (brightens warmly on magnetic hover brake)
  c.save();
  c.setLineDash([4, 7]);
  c.strokeStyle = orbitBraked ? 'rgba(196,114,57,.52)' : 'rgba(116,98,78,.18)';
  c.lineWidth = orbitBraked ? 1.4 : 1.1;
  c.beginPath();
  c.ellipse(0, 0, orbitRx / breathe, orbitRy / breathe, 0, 0, TAU);
  c.stroke();
  c.restore();

  // 3. Three tilted 3D armillary rings (赤道 / 黄道 / 子午环)
  const segs = throttled ? 40 : 64;
  const rSpin = rot * 0.42;
  drawTiltedArmillaryRing(c, 214, 1.06, rSpin * 0.38, rSpin * 0.22, true, segs);
  drawTiltedArmillaryRing(c, 194, 0.72, -rSpin * 0.30 + 0.8, -rSpin * 0.16, false, segs);
  drawTiltedArmillaryRing(c, 158, 1.24, rSpin * 0.24 + 1.9, rSpin * 0.32, false, segs);

  // 4. Projected celestial star sphere + gossamer constellation lines
  const starRot = rSpin * 0.48;
  const cosS = Math.cos(starRot);
  const sinS = Math.sin(starRot);
  const starR = 162 * (1 + Math.sin(t * 4) * 0.015 * boost + act * 0.12);
  for (let i = 0; i < ARM_STAR_COUNT; i++) {
    const x = ARM_STAR_X[i];
    const z = ARM_STAR_Z[i];
    const rx = x * cosS - z * sinS;
    const rz = x * sinS + z * cosS;
    ARM_PROJ_X[i] = rx * starR;
    ARM_PROJ_Y[i] = ARM_STAR_Y[i] * starR;
    ARM_PROJ_DEP[i] = (rz + 1) * 0.5;
  }

  c.strokeStyle = 'rgba(196,114,57,.18)';
  c.lineWidth = 0.85;
  c.beginPath();
  for (let i = 0; i < ARM_STAR_COUNT; i++) {
    if (!ARM_STAR_BIG[i]) continue;
    const next = (i + 4) % ARM_STAR_COUNT;
    if (ARM_PROJ_DEP[i] > 0.42 && ARM_PROJ_DEP[next] > 0.42) {
      c.moveTo(ARM_PROJ_X[i], ARM_PROJ_Y[i]);
      c.lineTo(ARM_PROJ_X[next], ARM_PROJ_Y[next]);
    }
  }
  c.stroke();

  for (let i = 0; i < ARM_STAR_COUNT; i++) {
    const dep = ARM_PROJ_DEP[i];
    const bi = Math.max(0, Math.min(3, (dep * 4) | 0));
    const big = ARM_STAR_BIG[i] === 1;
    c.fillStyle = big ? STAR_BIG_BUCKETS[bi] : STAR_SMALL_BUCKETS[bi];
    c.beginPath();
    c.arc(ARM_PROJ_X[i], ARM_PROJ_Y[i], big ? (1.7 + dep * 1.5) : (1.0 + dep * 0.9), 0, TAU);
    c.fill();
  }

  // 5. Center cinnabar-amber sun disc (朱轮)
  const pulse = Math.sin(t * 2.2) * 1.8 + boost * 2.5 + act * 4;
  const sunR = 32 + pulse * 0.55;
  c.fillStyle = sunGradient;
  c.beginPath();
  c.arc(0, 0, sunR, 0, TAU);
  c.fill();

  c.strokeStyle = '#FFFDF9';
  c.lineWidth = 2.2;
  c.beginPath();
  c.arc(0, 0, sunR + 6, 0, TAU);
  c.stroke();

  c.strokeStyle = boost > 0.5 ? 'rgba(196,114,57,.64)' : 'rgba(196,114,57,.38)';
  c.lineWidth = 1.1;
  c.beginPath();
  c.arc(0, 0, sunR + 15, 0, TAU);
  c.stroke();

  // 6. Activation / thinking warm amber ripples
  if (waves.length) {
    let keep = 0;
    for (let i = 0; i < waves.length; i++) {
      const w = waves[i];
      if (w.d > 0) {
        w.d -= dt;
        waves[keep++] = w;
        continue;
      }
      w.r += dt * 360;
      w.life -= dt * 0.85;
      if (w.life > 0 && w.r < 390) {
        c.strokeStyle = `rgba(196,114,57,${(w.life * 0.22).toFixed(3)})`;
        c.lineWidth = 8 * w.life;
        c.beginPath();
        c.arc(0, 0, w.r, 0, TAU);
        c.stroke();

        c.strokeStyle = `rgba(196,114,57,${(w.life * 0.68).toFixed(3)})`;
        c.lineWidth = 1.6;
        c.beginPath();
        c.arc(0, 0, w.r, 0, TAU);
        c.stroke();
        waves[keep++] = w;
      }
    }
    waves.length = keep;
  }
}
