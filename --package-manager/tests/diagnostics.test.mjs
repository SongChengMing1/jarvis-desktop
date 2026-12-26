import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APP_FALLBACK_VERSION,
  createFrontendErrorReporter,
  defaultDiagnostics,
  describeUnknownReason,
  formatVersionBadge,
  normalizeDiagnostics,
  sanitizeSensitiveText,
} from '../src/diagnostics.ts';

test('diagnostics normalizes payload and formats version badge cleanly', () => {
  const preview = defaultDiagnostics(false);
  assert.equal(preview.version, APP_FALLBACK_VERSION);
  assert.equal(preview.os, 'browser');
  assert.equal(preview.previousUncleanExit, false);

  const normalized = normalizeDiagnostics({
    version: ' 2.0.0-alpha.1 ',
    os: 'windows',
    arch: 'x86_64',
    logDir: 'C:\\Users\\demo\\AppData\\Local\\com.scm.jarvis-desktop\\logs',
    logPath: 'C:\\Users\\demo\\AppData\\Local\\com.scm.jarvis-desktop\\logs\\hud.log',
    configRecoveryBackup: 'hud.json.corrupt-123.bak',
    previousUncleanExit: true,
  }, true);
  assert.equal(normalized.version, '2.0.0-alpha.1');
  assert.equal(normalized.configRecoveryBackup, 'hud.json.corrupt-123.bak');
  assert.equal(normalized.previousUncleanExit, true);
  assert.equal(formatVersionBadge('2.0.0-alpha.1'), 'v2.0.0-alpha.1');
  assert.equal(formatVersionBadge('v2.0.0-alpha.1'), 'v2.0.0-alpha.1');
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

test('describeUnknownReason and sanitizeSensitiveText redact secrets and avoid dumping raw objects', () => {
  const leakedObj = { password: 'MyTopSecretPassword', masterPassword: 'vault-master', token: 'sk-live-1234567890abcdef' };
  const desc = describeUnknownReason(leakedObj);
  assert.equal(desc, '[Object]');
  assert.doesNotMatch(desc, /MyTopSecretPassword|vault-master|sk-live-/);

  const errDesc = describeUnknownReason(new Error('auth failed: {"password": "Secret123", "token": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig"}'));
  assert.doesNotMatch(errDesc, /Secret123|eyJhbGci/);
  assert.match(errDesc, /\[REDACTED\]/);

  const sanitized = sanitizeSensitiveText('Bearer tok_abcdefghij12345 1//0gRefreshTokenExample123456 sk-test-1234567890abcdef');
  assert.doesNotMatch(sanitized, /tok_abcdefghij|0gRefreshToken|sk-test-/);
});
