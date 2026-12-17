import { setupTrending } from './trending';
import { setupSettings } from './settings';
import { setupNews } from './news';
import { setupChat } from './chat';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { setupHorizon } from './horizon';

(() => {
'use strict';
const $ = s => document.querySelector(s);
const TAU = Math.PI * 2;
const DPR = () => Math.min(window.devicePixelRatio || 1, 2);
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const nativeWindows = isTauri() && /Windows/i.test(navigator.userAgent);

document.addEventListener('contextmenu', event => {
  if (event.target instanceof HTMLElement && event.target.matches('input, textarea, [contenteditable="true"]')) return;
  event.preventDefault();
});

/* ---------- 舞台缩放 ---------- */
const stage = $('#stage');
let scale = 1;
function fit() {
  scale = Math.min(innerWidth / 1920, innerHeight / 1080);
  const ox = (innerWidth - 1920 * scale) / 2, oy = (innerHeight - 1080 * scale) / 2;
  stage.style.transform = `translate(${ox}px,${oy}px) scale(${scale})`;
  resizeBg(); resizeCore();
}

/* ---------- Toast ---------- */
function toast(msg, sub = 'J.A.R.V.I.S') {
  const el = document.createElement('div');
  el.className = 'toast';
  const label = document.createElement('small');
  label.textContent = sub;
  el.appendChild(label);
  el.appendChild(document.createTextNode(msg));
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 2500);
}

/* ---------- 噪点纹理 ---------- */
(function makeNoise() {
  const c = document.createElement('canvas'); c.width = c.height = 160;
  const x = c.getContext('2d'), d = x.createImageData(160, 160);
  for (let i = 0; i < d.data.length; i += 4) { const v = Math.random() * 255; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; }
  x.putImageData(d, 0, 0);
  $('#noise').style.background = `url(${c.toDataURL()})`;
})();

/* ---------- 背景：六边形网格 + 尘埃 + 扫描带 ---------- */
const bg = $('#bg'), bgx = bg.getContext('2d');
let hexCache = null, dust = [];
function resizeBg() {
  const d = DPR();
  bg.width = innerWidth * d; bg.height = innerHeight * d;
  bgx.setTransform(d, 0, 0, d, 0, 0);
  // 缓存六边形网格
  hexCache = document.createElement('canvas');
  hexCache.width = bg.width; hexCache.height = bg.height;
  const h = hexCache.getContext('2d'); h.setTransform(d, 0, 0, d, 0, 0);
  const R = 26 * Math.max(scale, .6), w = Math.sqrt(3) * R;
  const cx = innerWidth / 2, cy = innerHeight * .42, maxD = Math.hypot(cx, cy);
  for (let row = -1; row * R * 1.5 < innerHeight + R; row++) {
    for (let col = -1; col * w < innerWidth + w; col++) {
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
  dust = Array.from({ length: 90 }, () => ({ x: rand(0, innerWidth), y: rand(0, innerHeight), v: rand(4, 18), s: rand(.5, 1.8), p: rand(0, TAU) }));
}
function drawBg(t, dt) {
  const W = innerWidth, H = innerHeight;
  bgx.setTransform(1, 0, 0, 1, 0, 0);
  bgx.fillStyle = '#02060d'; bgx.fillRect(0, 0, bg.width, bg.height);
  bgx.setTransform(DPR(), 0, 0, DPR(), 0, 0);
  // 中央辉光
  const g = bgx.createRadialGradient(W / 2, H * .42, 0, W / 2, H * .42, H * .8);
  g.addColorStop(0, `rgba(20,110,170,${.22 + .1 * core.boost})`); g.addColorStop(.5, 'rgba(6,30,60,.15)'); g.addColorStop(1, 'rgba(0,0,0,0)');
  bgx.fillStyle = g; bgx.fillRect(0, 0, W, H);
  bgx.globalAlpha = .9 + .1 * Math.sin(t * 3);
  bgx.drawImage(hexCache, 0, 0, W, H);
  bgx.globalAlpha = 1;
  // 扫描带
  const sy = (t * 60) % (H + 300) - 150;
  const sg = bgx.createLinearGradient(0, sy - 120, 0, sy + 4);
  sg.addColorStop(0, 'rgba(95,244,255,0)'); sg.addColorStop(1, 'rgba(95,244,255,.06)');
  bgx.fillStyle = sg; bgx.fillRect(0, sy - 120, W, 124);
  bgx.fillStyle = 'rgba(160,250,255,.12)'; bgx.fillRect(0, sy + 3, W, 1);
  // 尘埃
  for (const p of dust) {
    p.y -= p.v * dt; p.x += Math.sin(t + p.p) * 6 * dt;
    if (p.y < -5) { p.y = H + 5; p.x = rand(0, W); }
    bgx.fillStyle = `rgba(150,240,255,${.25 + .25 * Math.sin(t * 2 + p.p)})`;
    bgx.fillRect(p.x, p.y, p.s, p.s);
  }
}

/* ---------- 1 时钟 ---------- */
const clkRing = $('#clkRing');
(function buildClock() {
  let s = '<circle cx="70" cy="70" r="66" fill="none" stroke="rgba(95,244,255,.25)"/>';
  for (let i = 0; i < 60; i++) {
    const a = i / 60 * TAU - Math.PI / 2, L = i % 5 ? 4 : 9;
    s += `<line x1="${70 + 60 * Math.cos(a)}" y1="${70 + 60 * Math.sin(a)}" x2="${70 + (60 - L) * Math.cos(a)}" y2="${70 + (60 - L) * Math.sin(a)}" stroke="rgba(95,244,255,${i % 5 ? .35 : .9})" stroke-width="${i % 5 ? 1 : 1.6}"/>`;
  }
  s += '<circle id="secArc" cx="70" cy="70" r="44" fill="none" stroke="#5ff4ff" stroke-width="3" stroke-dasharray="276.46" stroke-dashoffset="276.46" transform="rotate(-90 70 70)" style="filter:drop-shadow(0 0 4px #5ff4ff)"/>';
  s += '<circle cx="70" cy="70" r="36" fill="none" stroke="rgba(95,244,255,.2)" stroke-dasharray="2 4"/>';
  s += '<g id="secHand"><polygon points="70,8 66,16 74,16" fill="#fff" style="filter:drop-shadow(0 0 4px #5ff4ff)"/></g>';
  s += '<text id="secTxt" x="70" y="76" text-anchor="middle" fill="#fff" font-family="Consolas,monospace" font-size="20">00</text>';
  s += '<text x="70" y="94" text-anchor="middle" fill="#5ff4ff" font-family="Consolas,monospace" font-size="8" letter-spacing="2">SEC</text>';
  clkRing.innerHTML = s;
})();
const WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
function tickClock() {
  const n = new Date(), p = v => String(v).padStart(2, '0');
  const sec = n.getSeconds() + n.getMilliseconds() / 1000;
  $('#clkT').innerHTML = `${p(n.getHours())}<span>:</span>${p(n.getMinutes())}`;
  $('#clkD').textContent = `${n.getFullYear()}.${p(n.getMonth() + 1)}.${p(n.getDate())}`;
  const start = new Date(n.getFullYear(), 0, 1);
  const wk = Math.ceil(((Number(n) - Number(start)) / 864e5 + start.getDay() + 1) / 7);
  $('#clkW').textContent = `${WEEK[n.getDay()]} · 第 ${wk} 周 · DAY ${Math.floor((Number(n) - Number(start)) / 864e5) + 1}`;
  $('#secTxt').textContent = p(n.getSeconds());
  $('#secArc').setAttribute('stroke-dashoffset', 276.46 * (1 - sec / 60));
  $('#secHand').setAttribute('transform', `rotate(${sec * 6} 70 70)`);
}

/* ---------- 2 系统状态 ---------- */
const R_G = 52, C_G = TAU * R_G;
interface StatItem {
  k: string;
  lb: string;
  v: number;
  t: number | null;
  sub: (s: StatItem) => string;
  el?: HTMLElement;
  arc?: HTMLElement;
  nd?: HTMLElement;
  val?: HTMLElement;
  subEl?: HTMLElement;
}
const stats: StatItem[] = [
  { k: 'cpu', lb: 'CPU', v: 24, t: 24, sub: () => '16 核 · 24 线程' },
  { k: 'mem', lb: 'MEMORY', v: 48, t: 48, sub: s => `${(s.v / 100 * 32).toFixed(1)} / 32 GiB` },
  { k: 'gpu', lb: 'GPU', v: 35, t: 35, sub: () => 'RTX 4080' },
];
(function buildGauges() {
  $('#gauges').innerHTML = stats.map(s => {
    let ticks = '';
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * TAU * .75 + Math.PI * .75;
      ticks += `<line x1="${70 + 64 * Math.cos(a)}" y1="${70 + 64 * Math.sin(a)}" x2="${70 + 60 * Math.cos(a)}" y2="${70 + 60 * Math.sin(a)}" stroke="rgba(95,244,255,${i % 5 ? .3 : .8})"/>`;
    }
    return `<div class="gauge" id="g-${s.k}">
      <svg width="140" height="120" viewBox="0 0 140 130">
        ${ticks}
        <circle cx="70" cy="70" r="${R_G}" fill="none" stroke="rgba(95,244,255,.12)" stroke-width="7" stroke-dasharray="${C_G * .75} ${C_G}" transform="rotate(135 70 70)"/>
        <circle class="arc" cx="70" cy="70" r="${R_G}" fill="none" stroke="#5ff4ff" stroke-width="7" stroke-dasharray="0 ${C_G}" transform="rotate(135 70 70)" style="filter:drop-shadow(0 0 5px #5ff4ff)"/>
        <circle cx="70" cy="70" r="42" fill="none" stroke="rgba(95,244,255,.25)" stroke-dasharray="1 3"/>
        <g class="nd"><circle cx="70" cy="18" r="3" fill="#fff"/></g>
      </svg>
      <div class="val">0<small>%</small></div><div class="lb">${s.lb}</div><div class="sub"></div>
    </div>`;
  }).join('');
  stats.forEach(s => {
    const el = $('#g-' + s.k);
    s.el = el; s.arc = el.querySelector('.arc'); s.nd = el.querySelector('.nd'); s.val = el.querySelector('.val'); s.subEl = el.querySelector('.sub');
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
function metricPoller<T>(command: string, show: (data: T | null, first: boolean) => void,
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
    const retry = retrySlowly?.(data);
    timer = window.setTimeout(() => void poll(!!retry), retry ? 30000 : 1000);
  }

  return (active: boolean) => {
    if (running === active) return;
    running = active;
    generation++;
    clearTimeout(timer);
    if (active) void poll(true);
  };
}

const pollSystem = metricPoller<SystemMetrics>('get_system_metrics', showSystemMetrics);
const pollGpu = metricPoller<GpuMetrics>('get_gpu_metrics', showGpuMetrics, data => !data?.available);

let nextStatsUpdate = 1.2;
function drawStats(dt) {
  if (!nativeWindows && animationTime >= nextStatsUpdate) {
    nextStatsUpdate += 1.2;
    for (const s of stats) {
      s.t = clamp(s.t + rand(-9, 9) + (core.state === 'thinking' ? 12 : 0), 6, 97);
    }
  }
  for (const s of stats) {
    s.v += ((s.t ?? 0) - s.v) * Math.min(1, dt * 2.5);
    const f = s.v / 100;
    s.arc.setAttribute('stroke-dasharray', `${C_G * .75 * f} ${C_G}`);
    s.nd.setAttribute('transform', `rotate(${-135 + 270 * f} 70 70)`);
    const ndChild = s.nd.firstElementChild;
    if (ndChild) ndChild.setAttribute('cy', String(70 - R_G));
    const valChild = s.val.firstChild;
    if (!nativeWindows && valChild && valChild.nodeType === Node.TEXT_NODE) valChild.nodeValue = String(Math.round(s.v));
    s.el.classList.toggle('hot', s.v > 85);
    s.arc.setAttribute('stroke', s.v > 85 ? '#ffb648' : '#5ff4ff');
    if (!nativeWindows) s.subEl.textContent = s.sub(s);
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
function resizeCore() {
  const d = DPR() * Math.max(scale, .5);
  coreCv.width = CS * d; coreCv.height = CS * d;
  cx2.setTransform(d, 0, 0, d, 0, 0);
}
const SPH = (() => { // 斐波那契球
  const N = 520, pts = [];
  for (let i = 0; i < N; i++) {
    const y = 1 - (i / (N - 1)) * 2, r = Math.sqrt(1 - y * y), th = i * 2.39996;
    pts.push([Math.cos(th) * r, y, Math.sin(th) * r, Math.random()]);
  }
  return pts;
})();
const hasConic = typeof cx2.createConicGradient === 'function';
function ring(c, r, a0, a1, w, a, col = '95,244,255') {
  c.strokeStyle = `rgba(${col},${a})`; c.lineWidth = w;
  c.beginPath(); c.arc(0, 0, r, a0, a1); c.stroke();
}
function setCoreState(s) {
  core.state = s;
  $('#coreState').textContent = { idle: 'STANDBY 待命', thinking: 'PROCESSING 思考中…', active: 'ENGAGED 激活' }[s];
  $('#cmd').classList.toggle('busy', s === 'thinking');
}
let flashAnimation: Animation | undefined;
function activate() {
  core.act = 1;
  for (let i = 0; i < 4; i++) core.waves.push({ r: 90, d: i * .12, life: 1 });
  const f = $('#flash');
  flashAnimation?.cancel();
  flashAnimation = f.animate([{ opacity: 0 }, { opacity: 1, offset: .12 }, { opacity: 0 }], { duration: 1100, easing: 'ease-out' });
  if (raf === null) flashAnimation.pause();
  document.body.classList.remove('jolt'); void document.body.offsetWidth; document.body.classList.add('jolt');
  setCoreState('active');
  setTimeout(() => { if (core.state === 'active') setCoreState('idle'); }, 1600);
}
function drawCore(t, dt) {
  const c = cx2;
  const target = core.state === 'thinking' ? 2.2 : core.state === 'active' ? 1.6 : core.hover ? 1 : 0;
  core.boost += (target - core.boost) * Math.min(1, dt * 3);
  core.act = Math.max(0, core.act - dt * .8);
  const B = core.boost, A = core.act, sp = 1 + B * 1.6 + A * 6;
  core.rot += dt * sp;
  const R = core.rot;
  c.save();
  c.clearRect(0, 0, CS, CS);
  c.translate(CS / 2, CS / 2);
  c.globalCompositeOperation = 'lighter';
  const breathe = 1 + Math.sin(t * 2) * .015 + A * .06;
  c.scale(breathe, breathe);

  // 外层辉光
  const glow = c.createRadialGradient(0, 0, 40, 0, 0, 380);
  glow.addColorStop(0, `rgba(80,220,255,${.18 + B * .08 + A * .3})`); glow.addColorStop(.35, 'rgba(30,140,220,.06)'); glow.addColorStop(1, 'rgba(0,0,0,0)');
  c.fillStyle = glow; c.beginPath(); c.arc(0, 0, 380, 0, TAU); c.fill();

  // 项目轨道椭圆
  c.save(); c.setLineDash([2, 8]); c.strokeStyle = 'rgba(95,244,255,.22)'; c.lineWidth = 1;
  c.beginPath(); c.ellipse(0, 0, ORX / breathe, ORY / breathe, 0, 0, TAU); c.stroke(); c.restore();

  // 雷达扫描扇区
  if (hasConic) {
    const cg = c.createConicGradient(R * .5, 0, 0);
    cg.addColorStop(0, `rgba(95,244,255,${.16 + B * .08})`); cg.addColorStop(.08, 'rgba(95,244,255,0)'); cg.addColorStop(1, 'rgba(95,244,255,0)');
    c.fillStyle = cg; c.beginPath(); c.arc(0, 0, 355, 0, TAU); c.fill();
  }

  // 刻度环 r=372
  c.save(); c.rotate(R * .04);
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
  c.restore();
  ring(c, 378, 0, TAU, 1, .25);

  // 亮弧 r=330
  ring(c, 330, 0, TAU, 1, .18);
  for (let i = 0; i < 4; i++) { const a = R * .3 + i * TAU / 4; ring(c, 330, a, a + .35, 6, .12); ring(c, 330, a, a + .35, 2, .9); }

  // 分段环 r=305 (反向)
  c.save(); c.rotate(-R * .2);
  for (let i = 0; i < 48; i++) { const a = i / 48 * TAU; ring(c, 305, a, a + TAU / 48 * .6, 8, (i % 6 === 0 ? .55 : .14) + B * .05); }
  c.restore();

  // 虚线环 r=280
  c.save(); c.rotate(R * .12); c.setLineDash([1, 5]); ring(c, 280, 0, TAU, 2, .5); c.setLineDash([]); c.restore();

  // 粗弧仪表 r=255
  for (let i = 0; i < 3; i++) {
    const a = R * (.6 + i * .15) + i * 2.1, len = 0.9 + Math.sin(t * (1 + i * .4) + i) * .5 + B * .3;
    ring(c, 255, a, a + len, 12, .08); ring(c, 255, a, a + len, 4, .75);
  }

  // 三角标记 r=228
  ring(c, 228, 0, TAU, 1, .3);
  c.save(); c.rotate(-R * .8); c.fillStyle = 'rgba(168,246,255,.9)';
  for (let i = 0; i < 4; i++) { c.rotate(TAU / 4); c.beginPath(); c.moveTo(0, -222); c.lineTo(-6, -212); c.lineTo(6, -212); c.closePath(); c.fill(); }
  c.restore();
  c.save(); c.rotate(R * .5); c.setLineDash([24, 10, 4, 10]); ring(c, 205, 0, TAU, 1.5, .4); c.setLineDash([]); c.restore();

  // 粒子球 r=165
  const sr = 165 * (1 + Math.sin(t * 6) * .03 * B + A * .35);
  const ay = R * .35, ax = .45 + Math.sin(t * .3) * .2;
  const cyA = Math.cos(ay), syA = Math.sin(ay), cxA = Math.cos(ax), sxA = Math.sin(ax);
  for (const p of SPH) {
    let x = p[0], y = p[1], z = p[2];
    const j = B > 1.5 ? (Math.sin(t * 20 + p[3] * 50) * .04) : 0;
    let x1 = x * cyA - z * syA, z1 = x * syA + z * cyA;
    let y1 = y * cxA - z1 * sxA, z2 = y * sxA + z1 * cxA;
    const k = 600 / (600 + z2 * sr) * (1 + j);
    const px = x1 * sr * k, py = y1 * sr * k, dep = (1 - z2) / 2;
    const al = .15 + dep * .7, sz = .8 + dep * 1.8;
    c.fillStyle = p[3] > .93 ? `rgba(255,255,255,${al})` : `rgba(95,244,255,${al})`;
    c.fillRect(px - sz / 2, py - sz / 2, sz, sz);
  }
  // 球外环带（赤道）
  c.save(); c.scale(1, Math.sin(ax) * .9 + .1); ring(c, sr * 1.08, 0, TAU, 1, .35); c.restore();

  // 反应堆核心
  const cg2 = c.createRadialGradient(0, 0, 0, 0, 0, 120);
  cg2.addColorStop(0, 'rgba(255,255,255,.95)'); cg2.addColorStop(.18, `rgba(170,250,255,${.8 + A * .2})`);
  cg2.addColorStop(.45, `rgba(60,200,255,${.28 + B * .1})`); cg2.addColorStop(1, 'rgba(0,80,160,0)');
  c.fillStyle = cg2; c.beginPath(); c.arc(0, 0, 120, 0, TAU); c.fill();
  c.save(); c.rotate(R * .9);
  for (let i = 0; i < 10; i++) { const a = i / 10 * TAU; ring(c, 78, a, a + TAU / 10 * .72, 16, .32 + B * .08); ring(c, 78, a, a + TAU / 10 * .72, 2, .8); }
  c.restore();
  ring(c, 96, 0, TAU, 2, .7); ring(c, 58, 0, TAU, 1.5, .9);
  c.save(); c.rotate(-R * .25); c.strokeStyle = 'rgba(220,252,255,.85)'; c.lineWidth = 2.5;
  c.beginPath(); for (let i = 0; i < 3; i++) { const a = i / 3 * TAU - Math.PI / 2; i ? c.lineTo(46 * Math.cos(a), 46 * Math.sin(a)) : c.moveTo(46 * Math.cos(a), 46 * Math.sin(a)); } c.closePath(); c.stroke();
  c.restore();
  c.fillStyle = 'rgba(255,255,255,.9)'; c.beginPath(); c.arc(0, 0, 14 + Math.sin(t * 4) * 2 + B * 3, 0, TAU); c.fill();

  // 思考：数据脉冲环
  if (core.state === 'thinking') {
    core.think += dt;
    if (core.think > .35) { core.think = 0; core.waves.push({ r: 100, d: 0, life: .7 }); }
  }
  // 冲击波
  for (const w of core.waves) {
    if (w.d > 0) { w.d -= dt; continue; }
    w.r += dt * 420; w.life -= dt * .9;
    if (w.life > 0) { ring(c, w.r, 0, TAU, 10 * w.life, w.life * .25, '170,250,255'); ring(c, w.r, 0, TAU, 2, w.life * .9, '220,255,255'); }
  }
  core.waves = core.waves.filter(w => w.life > 0 && w.r < 420);
  c.restore();

  // 连接项目节点的数据线（不受呼吸缩放影响）
  c.save(); c.globalCompositeOperation = 'lighter';
  for (const p of orbitNodes) {
    const x = p.x - 560, y = p.y - 50, dx = x - CS / 2, dy = y - CS / 2, L = Math.hypot(dx, dy);
    const ux = dx / L, uy = dy / L, s0 = 100;
    c.strokeStyle = p.hover ? 'rgba(160,250,255,.7)' : 'rgba(95,244,255,.16)'; c.lineWidth = p.hover ? 1.5 : 1;
    c.beginPath(); c.moveTo(CS / 2 + ux * s0, CS / 2 + uy * s0); c.lineTo(x - ux * 30, y - uy * 30); c.stroke();
    const f = ((t * .5 + p.i * .21) % 1), q = s0 + (L - 30 - s0) * f;
    c.fillStyle = 'rgba(200,255,255,.9)'; c.fillRect(CS / 2 + ux * q - 1.5, CS / 2 + uy * q - 1.5, 3, 3);
  }
  c.restore();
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
  const label = '能量核心';
  if (!nativeWindows) {
    toast('预览 · 启动 VS Code', label);
    return;
  }
  openingVsCode = true;
  try {
    await invoke('open_vscode');
    toast('已请求打开 VS Code', label);
  } catch (error) {
    toast(typeof error === 'string' ? error : '无法启动 VS Code', label);
  } finally {
    openingVsCode = false;
  }
});

/* ---------- 5 项目轨道 ---------- */
const ORX = 335, ORY = 300, OCX = 960, OCY = 450;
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
  drawOrbit(0);
}

function showProjectMessage(message: string, label = '全部项目') {
  if (!projectDialog.open) {
    toast(message, label);
    return;
  }
  projectDialogMessage.textContent = message;
  projectDialogMessage.hidden = !message;
}

async function openProject(project: Project, control: HTMLButtonElement) {
  const label = `项目 · ${project.name}`;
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
    const message = nativeWindows ? '已请求 VS Code 打开项目' : '预览 · 用 VS Code 打开项目';
    showProjectMessage(historyError ? `${message}。${historyError}` : message, label);
  } catch (error) {
    showProjectMessage(typeof error === 'string' ? error : '无法打开项目', label);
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
    toast('在 Windows 桌面版中可以添加本机或 WSL 项目');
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
    }
  } catch (error) {
    toast(typeof error === 'string' ? error : '无法选择项目目录');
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
}

const hudReady = nativeWindows ? invoke<HudConfig>('load_hud_config').then(config => {
  savedProjects = config.projects;
  syncProjectOrbit();
}).catch(error => {
  toast(typeof error === 'string' ? error : '无法读取 HUD 配置');
}) : Promise.resolve();

function drawOrbit(dt) {
  const focused = document.activeElement;
  const steady = projectDialog.open || orbitNodes.some(p => p.hover || (p.el === focused && p.el.matches(':focus-visible')));
  const tgt = steady ? 0 : .06 * (1 + core.boost);
  orbitSp += (tgt - orbitSp) * Math.min(1, dt * 4);
  orbitA += orbitSp * dt;
  for (const p of orbitNodes) {
    const a = orbitA + p.i * TAU / orbitNodes.length;
    p.x = OCX + ORX * Math.cos(a); p.y = OCY + ORY * Math.sin(a);
    p.el.style.left = p.x + 'px'; p.el.style.top = p.y + 'px';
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
let termLines: string[] = [], termIdx = 0;
let nextTermStep = termStep;
let nextTermUpdate = 0;
const PROMPT = '<span class="p">jarvis@stark</span>:<span class="p">~</span>$ ';
function renderTerm(cur?: string) { termOut.innerHTML = termLines.slice(-13).join('\n') + (cur !== undefined ? '\n' + cur : '') + '<span class="cur"></span>'; }
function scheduleTermStep(step: () => void, delayMs: number) {
  nextTermStep = step;
  nextTermUpdate = animationTime + delayMs / 1000;
}
function termStep() {
  if (termIdx >= TERM_SCRIPT.length) {
    termIdx = 0;
    scheduleTermStep(() => {
      termLines = ['<span style="opacity:.5">[session refreshed · ' + new Date().toLocaleTimeString() + ']</span>'];
      renderTerm();
      termStep();
    }, 4000);
    return;
  }
  const [type, text] = TERM_SCRIPT[termIdx++];
  if (type === 'out') {
    termLines.push(text);
    renderTerm();
    scheduleTermStep(termStep, 140);
    return;
  }
  let i = 0;
  const typeIt = () => {
    renderTerm(PROMPT + text.slice(0, i));
    if (i++ < text.length) {
      scheduleTermStep(typeIt, rand(35, 95));
    } else {
      termLines.push(PROMPT + text);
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
  const label = distro ? `WSL · ${distro}` : 'WSL · 系统默认';
  const fromList = wslList.contains(control);
  if (!nativeWindows) {
    showWslMessage(fromList ? `预览 · 打开 ${distro}` : '');
    if (!fromList) toast('预览 · 打开默认 WSL 终端', label);
    return;
  }

  openingWsl = true;
  control.setAttribute('aria-busy', 'true');
  if (fromList) showWslMessage('正在请求打开 WSL 终端…');
  try {
    await invoke('open_wsl_terminal', { distro });
    if (fromList && wslDialog.open) wslDialog.close();
    if (fromList) showWslMessage('');
    toast('已请求打开 WSL 终端', label);
  } catch (error) {
    const message = typeof error === 'string' ? error : '无法打开 WSL 终端';
    if (fromList || wslDialog.open) showWslMessage(message);
    if (!wslDialog.open) toast(message, label);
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
  $('#wslLogLabel').textContent = '预览日志';
  $('#wslDialogTitle').textContent = 'WSL 发行版 · 预览';
}
void refreshWslDistributions();

/* ---------- AI 对话与各面板 ---------- */
setupSettings(nativeWindows, toast);
const { getModels, askQuestion } = setupChat(nativeWindows, busy => setCoreState(busy ? 'thinking' : 'idle'), toast);
const syncHorizon = setupHorizon(nativeWindows, toast, askQuestion, getModels);
const syncTrending = setupTrending(nativeWindows, getModels, toast);
const syncNews = setupNews(nativeWindows, getModels, toast);

/* ---------- 主循环与暂停状态 ---------- */
let coveredByFullscreen = false;
let raf: number | null = null;
let last = 0, clockAcc = 0, animationTime = 0;
function loop(now) {
  const dt = clamp((now - last) / 1000, 0, .05);
  last = now;
  animationTime += dt;
  drawBg(animationTime, dt);
  drawOrbit(dt);
  drawCore(animationTime, dt);
  drawStats(dt);
  if (animationTime >= nextTermUpdate) nextTermStep();
  clockAcc += dt; if (clockAcc > .1) { clockAcc = 0; tickClock(); }
  raf = requestAnimationFrame(loop);
}

function syncAnimationState() {
  const paused = document.hidden || coveredByFullscreen;
  document.documentElement.classList.toggle('hud-paused', paused);
  syncHorizon(!paused);
  syncNews(!paused);
  syncTrending(!paused);

  if (nativeWindows) {
    if (!paused && raf === null) {
      for (const s of stats) setMetric(s, null, '正在采样');
    }
    pollSystem(!paused);
    pollGpu(!paused);
  }

  if (paused) {
    if (raf !== null) cancelAnimationFrame(raf);
    raf = null;
    if (flashAnimation?.playState === 'running') flashAnimation.pause();
  } else if (raf === null) {
    if (flashAnimation?.playState === 'paused') flashAnimation.play();
    tickClock();
    last = performance.now();
    raf = requestAnimationFrame(loop);
  }
}

async function watchFullscreenCoverage() {
  let receivedEvent = false;
  await listen<boolean>('fullscreen-coverage-changed', ({ payload }) => {
    receivedEvent = true;
    coveredByFullscreen = payload;
    syncAnimationState();
  });
  const initial = await invoke<boolean>('fullscreen_covered');
  if (!receivedEvent) {
    coveredByFullscreen = initial;
    syncAnimationState();
  }
}

document.addEventListener('visibilitychange', syncAnimationState);
addEventListener('resize', fit);
fit();
syncAnimationState();
if (isTauri()) {
  void watchFullscreenCoverage().catch(error => console.error('无法读取全屏状态', error));
}
setTimeout(() => toast('系统上线。欢迎回来，先生。', 'J.A.R.V.I.S · ONLINE'), 600);
})();
