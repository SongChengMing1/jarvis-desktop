import assert from 'node:assert/strict';
import test from 'node:test';
import {
  capsuleFromPointer,
  defaultCapsuleConfig,
  normalizeCapsuleConfig,
  resolveCapsuleTop,
} from '../src/capsule.ts';

test('default capsule docks cleanly on right edge within vertical bounds', () => {
  const cfg = defaultCapsuleConfig();
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.side, 'right');
  const top = resolveCapsuleTop(cfg, 960, 96, 54, 24);
  assert.ok(top >= 54);
  assert.ok(top + 96 <= 936);
});

test('pointer placement switches left/right side across midpoint and clamps vertical bounds', () => {
  const leftTop = capsuleFromPointer(120, -40, 1920, 1000, true, 96, 54, 24);
  assert.equal(leftTop.side, 'left');
  assert.equal(leftTop.yRatio, 0);
  assert.equal(leftTop.enabled, true);

  const rightBottom = capsuleFromPointer(1700, 2400, 1920, 1000, false, 96, 54, 24);
  assert.equal(rightBottom.side, 'right');
  assert.equal(rightBottom.yRatio, 1);
  assert.equal(rightBottom.enabled, false);
});

test('normalizeCapsuleConfig sanitizes corrupt or partial configs cleanly', () => {
  const normalized = normalizeCapsuleConfig({
    enabled: 'invalid',
    side: 'top',
    yRatio: Number.NaN,
  });
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.side, 'right');
  assert.equal(normalized.yRatio, 0.38);

  const clamped = normalizeCapsuleConfig({
    enabled: false,
    side: 'left',
    yRatio: 5,
  });
  assert.equal(clamped.enabled, false);
  assert.equal(clamped.side, 'left');
  assert.equal(clamped.yRatio, 1);
});
