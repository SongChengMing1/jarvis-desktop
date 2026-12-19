import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ACTIVE_FPS,
  MAX_BG_PIXELS,
  THROTTLED_FPS,
  bgCanvasScale,
  bgDpr,
  coreDpr,
  effectiveVisibility,
  metricPollInterval,
  normalizeVisibility,
  shouldRenderFrame,
  targetFrameIntervalMs,
} from '../src/hudPerf.ts';

test('visibility normalization supports three-state strings and legacy booleans', () => {
  assert.equal(normalizeVisibility('active'), 'active');
  assert.equal(normalizeVisibility('throttled'), 'throttled');
  assert.equal(normalizeVisibility('paused'), 'paused');
  assert.equal(normalizeVisibility(true), 'paused');
  assert.equal(normalizeVisibility(false), 'active');
  assert.equal(normalizeVisibility(undefined), 'active');
});

test('document hidden always overrides host visibility to paused', () => {
  assert.equal(effectiveVisibility(true, 'active'), 'paused');
  assert.equal(effectiveVisibility(true, 'throttled'), 'paused');
  assert.equal(effectiveVisibility(false, 'throttled'), 'throttled');
  assert.equal(effectiveVisibility(false, 'paused'), 'paused');
  assert.equal(effectiveVisibility(false, 'active'), 'active');
});

test('frame pacing caps 60Hz/144Hz monitors to 30fps active and 12fps throttled', () => {
  const activeStep = targetFrameIntervalMs('active');
  const throttledStep = targetFrameIntervalMs('throttled');
  assert.equal(Math.round(1000 / activeStep), ACTIVE_FPS);
  assert.equal(Math.round(1000 / throttledStep), THROTTLED_FPS);
  assert.equal(targetFrameIntervalMs('paused'), Infinity);

  // Simulate 144Hz monitor for 1 second in active mode.
  let draws = 0;
  let lastDraw = 0;
  for (let frame = 0; frame < 144; frame++) {
    const now = 1000 + frame * (1000 / 144);
    if (shouldRenderFrame(now, lastDraw, activeStep)) {
      draws++;
      lastDraw = now;
    }
  }
  assert.ok(draws >= 28 && draws <= 31, `expected ~30 draws on 144Hz, got ${draws}`);

  // Simulate 60Hz monitor with slight vsync jitter (-1ms) stays at 30fps instead of dropping to 20fps.
  assert.equal(shouldRenderFrame(1032.3, 1000, activeStep), true);
  assert.equal(shouldRenderFrame(1016.6, 1000, activeStep), false);

  // Throttled mode runs at ~12fps, paused renders 0 frames.
  let throttledDraws = 0;
  lastDraw = 0;
  for (let frame = 0; frame < 60; frame++) {
    const now = 1000 + frame * (1000 / 60);
    if (shouldRenderFrame(now, lastDraw, throttledStep)) {
      throttledDraws++;
      lastDraw = now;
    }
  }
  assert.ok(throttledDraws >= 11 && throttledDraws <= 13, `expected ~12 throttled draws, got ${throttledDraws}`);
  assert.equal(shouldRenderFrame(2000, 1000, Infinity), false);
});

test('canvas DPR caps and metric polling intervals match performance budget', () => {
  assert.equal(bgDpr(), 1);
  assert.equal(bgCanvasScale(1920, 1080), 1);
  assert.equal(bgCanvasScale(2560, 1440), 1);
  const scale4k = bgCanvasScale(3840, 2160);
  assert.ok(scale4k < 1 && scale4k >= 0.5);
  assert.ok(Math.round(3840 * scale4k) * Math.round(2160 * scale4k) <= MAX_BG_PIXELS * 1.01);
  assert.equal(coreDpr(2, 1), 1.5);
  assert.equal(coreDpr(1.25, 1), 1.25);
  assert.equal(coreDpr(2, 0.4), 0.75);

  assert.equal(metricPollInterval('system', 'active', false), 2000);
  assert.equal(metricPollInterval('gpu', 'active', false), 2500);
  assert.equal(metricPollInterval('system', 'throttled', false), 5000);
  assert.equal(metricPollInterval('gpu', 'throttled', false), 5000);
  assert.equal(metricPollInterval('gpu', 'active', true), 30000);
});

test('styles avoid backdrop-filter and full-screen background-position repaint animations', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /backdrop-filter\s*:/);
  assert.doesNotMatch(css, /@keyframes\s+scanMove/);
  assert.doesNotMatch(css, /@keyframes\s+noiseJump/);
  assert.match(css, /\.hud-throttled\b/);
});
