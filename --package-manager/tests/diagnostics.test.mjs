import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APP_FALLBACK_VERSION,
  createFrontendErrorReporter,
  defaultDiagnostics,
  formatVersionBadge,
  normalizeDiagnostics,
} from '../src/diagnostics.ts';
import { formatPerfReport } from '../src/hudPerf.ts';

test('diagnostics normalizes payload and formats version badge cleanly', () => {
  const preview = defaultDiagnostics(false);
  assert.equal(preview.version, APP_FALLBACK_VERSION);
  assert.equal(preview.os, 'browser');
  assert.equal(preview.previousUncleanExit, false);

  const normalized = normalizeDiagnostics({
    version: ' 0.9.0-beta.1 ',
    os: 'windows',
    arch: 'x86_64',
    logDir: 'C:\\Users\\demo\\AppData\\Local\\com.scm.jarvis-desktop\\logs',
    logPath: 'C:\\Users\\demo\\AppData\\Local\\com.scm.jarvis-desktop\\logs\\hud.log',
    configRecoveryBackup: 'hud.json.corrupt-123.bak',
    previousUncleanExit: true,
  }, true);
  assert.equal(normalized.version, '0.9.0-beta.1');
  assert.equal(normalized.configRecoveryBackup, 'hud.json.corrupt-123.bak');
  assert.equal(normalized.previousUncleanExit, true);
  assert.equal(formatVersionBadge('0.9.0-beta.1'), 'v0.9.0-beta.1');
  assert.equal(formatVersionBadge('v0.9.0-beta.1'), 'v0.9.0-beta.1');
});

test('frontend error reporter deduplicates and rate-limits bursts', () => {
  let nowMs = 1_000;
  const emitted = [];
  const report = createFrontendErrorReporter(
    payload => emitted.push(payload),
    { maxPerWindow: 3, windowMs: 10_000, dedupeMs: 5_000, now: () => nowMs },
  );

  assert.equal(report('error', 'runtime', 'TypeError: boom'), true);
  assert.equal(report('error', 'runtime', 'TypeError: boom'), false);
  assert.equal(report('error', 'runtime', '   '), false);

  nowMs += 1_000;
  assert.equal(report('warn', 'config', 'fallback triggered'), true);
  nowMs += 1_000;
  assert.equal(report('error', 'promise', 'network timeout'), true);
  // 4th distinct event inside 10s window is dropped by rate limit.
  nowMs += 1_000;
  assert.equal(report('error', 'promise', 'fourth error'), false);

  // After window slides, reporting resumes.
  nowMs += 10_000;
  assert.equal(report('error', 'runtime', 'TypeError: boom'), true);
  assert.equal(emitted.length, 4);
});

test('formatPerfReport appends Beta version, theme, and recovery metadata when provided', () => {
  const snap = {
    visibility: 'active',
    mode: 'standard',
    fps: 30,
    avgDrawMs: 1.8,
    p95DrawMs: 3.1,
    maxDrawMs: 5.2,
    samples: 45,
  };
  const report = formatPerfReport(snap, null, '1920×1080 @ 100%', true, {
    version: 'v0.9.0-beta.1',
    theme: '暖米白',
    configRecoveryBackup: 'hud.json.corrupt-100.bak',
    previousUncleanExit: true,
  });
  assert.match(report, /- 版本：v0\.9\.0-beta\.1 · 主题 暖米白/);
  assert.match(report, /- 异常恢复：配置已自动修复备份 \(hud\.json\.corrupt-100\.bak\)；检测到上次异常退出/);
});
