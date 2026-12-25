import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  CAPSULE_META,
  capsuleFromPointer,
  defaultCapsuleConfig,
  normalizeCapsuleConfig,
  resolveCapsuleTop,
} from '../src/capsule.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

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

test('side capsule removes CSS/OS shadows and keeps tightened geometry aligned across CSS, TS, and Rust', () => {
  const workbenchCss = fs.readFileSync(path.join(ROOT, 'src/workbench.css'), 'utf8');
  const capsuleRs = fs.readFileSync(path.join(ROOT, 'src-tauri/src/capsule.rs'), 'utf8');
  const desktopRs = fs.readFileSync(path.join(ROOT, 'src-tauri/src/desktop.rs'), 'utf8');
  const win32Rs = fs.readFileSync(path.join(ROOT, 'src-tauri/src/desktop/win32.rs'), 'utf8');

  // Unused capsule shadow CSS tokens are cleaned up.
  assert.doesNotMatch(workbenchCss, /--ov-shadow-capsule/);

  // Every #edgeCapsule CSS rule has no drop-shadow and no non-none box-shadow.
  const capsuleRules = [...workbenchCss.matchAll(/(?:html\[data-view="capsule"\]\s+)?#edgeCapsule[^{]*\{[^}]*\}/g)]
    .map(match => match[0]);
  assert.ok(capsuleRules.length >= 6, 'expected #edgeCapsule CSS rules');
  for (const rule of capsuleRules) {
    assert.doesNotMatch(rule, /drop-shadow\s*\(/i);
    for (const shadowMatch of rule.matchAll(/box-shadow\s*:\s*([^;]+)/gi)) {
      assert.equal(shadowMatch[1].trim().toLowerCase(), 'none', `unexpected box-shadow in rule: ${rule}`);
    }
  }

  // Native capsule view sits flush at top: 0 with tightened 40x96 logical window matching 36x96 pill + hover slide.
  assert.match(workbenchCss, /#edgeCapsule\s*\{[\s\S]*?width:\s*36px;\s*height:\s*96px;/);
  assert.match(workbenchCss, /html\[data-view="capsule"\]\s+#edgeCapsule\s*\{\s*top:\s*0\s*!important;\s*\}/);

  const rustWidth = Number(capsuleRs.match(/CAPSULE_LOGICAL_WIDTH:\s*u32\s*=\s*(\d+)/)?.[1]);
  const rustHeight = Number(capsuleRs.match(/CAPSULE_LOGICAL_HEIGHT:\s*u32\s*=\s*(\d+)/)?.[1]);
  assert.equal(rustWidth, CAPSULE_META.windowWidth);
  assert.equal(rustHeight, CAPSULE_META.windowHeight);
  assert.equal(CAPSULE_META.width, 36);
  assert.equal(CAPSULE_META.height, 96);
  assert.equal(rustWidth, 40);
  assert.equal(rustHeight, 96);
  assert.ok(rustWidth >= CAPSULE_META.width + 3, 'window width must preserve hover translate3d(±3px) room');

  // Native edge-capsule window keeps Tauri shadow disabled and disables Windows 11 DWM border/corner shadow.
  const capsuleBuilder = desktopRs.match(/fn ensure_capsule_window[\s\S]*?\.build\(\)/)?.[0] ?? '';
  assert.match(capsuleBuilder, /\.transparent\(true\)/);
  assert.match(capsuleBuilder, /\.shadow\(false\)/);
  assert.match(win32Rs, /DWMWCP_DONOTROUND/);
  assert.match(win32Rs, /DWMWA_BORDER_COLOR/);
  assert.match(win32Rs, /DWMWA_COLOR_NONE/);
});
