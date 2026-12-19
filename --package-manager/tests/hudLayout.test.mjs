import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RESOLUTION_MATRIX,
  VALID_UI_SCALE_MODES,
  computeHudLayout,
  formatDisplayTelemetry,
  normalizeUiScaleMode,
} from '../src/hudLayout.ts';

test('uiScaleMode normalizes valid modes and defaults invalid inputs to auto', () => {
  for (const mode of VALID_UI_SCALE_MODES) {
    assert.equal(normalizeUiScaleMode(mode), mode);
  }
  assert.equal(normalizeUiScaleMode('huge'), 'auto');
  assert.equal(normalizeUiScaleMode(''), 'auto');
  assert.equal(normalizeUiScaleMode(null), 'auto');
  assert.equal(normalizeUiScaleMode(undefined), 'auto');
  assert.equal(normalizeUiScaleMode(123), 'auto');
});

test('all 13 target resolutions × 4 scale modes fill viewport with zero clipping and zero overlap', () => {
  assert.equal(RESOLUTION_MATRIX.length, 13);

  for (const preset of RESOLUTION_MATRIX) {
    const scales = {};
    for (const mode of VALID_UI_SCALE_MODES) {
      const l = computeHudLayout(preset.width, preset.height, mode);
      const ctx = `${preset.name} (${preset.width}×${preset.height}) [${mode}]`;
      scales[mode] = l.scale;

      // Full-bleed viewport fill.
      assert.ok(Math.abs(l.stageWidth * l.scale - preset.width) <= 1.5, `${ctx}: stageWidth*scale mismatch`);
      assert.ok(Math.abs(l.stageHeight * l.scale - preset.height) <= 1.5, `${ctx}: stageHeight*scale mismatch`);
      assert.ok(l.dialogScale >= 0.88 && l.dialogScale <= 1.35, `${ctx}: dialogScale out of bounds: ${l.dialogScale}`);

      // Stage bounds: zero clipping for all 6 panels, core, orbit cards, actions, label, cmd, reply, chat.
      assert.ok(l.leftColX >= 0, `${ctx}: leftColX < 0`);
      assert.ok(l.rightColX + l.rightColW <= l.stageWidth + 0.5, `${ctx}: right panel clipped`);
      assert.ok(l.padY >= 0, `${ctx}: padY < 0`);
      assert.ok(l.termTop + l.termH <= l.stageHeight + 0.5, `${ctx}: term clipped`);
      assert.ok(l.ghTop + l.ghH <= l.stageHeight + 0.5, `${ctx}: gh clipped`);
      assert.ok(l.coreLeft >= l.centerLeft - 1 && l.coreLeft + l.coreSize <= l.centerRight + 1, `${ctx}: core clipped horizontally`);
      assert.ok(l.coreTop >= 0 && l.coreTop + l.coreSize <= l.stageHeight + 0.5, `${ctx}: core clipped vertically`);

      const projHalfW = l.projWidth / 2;
      assert.ok(l.orbitCx - l.orbitRx - projHalfW >= l.leftColX + l.leftColW, `${ctx}: orbit overlaps left column`);
      assert.ok(l.orbitCx + l.orbitRx + projHalfW <= l.rightColX, `${ctx}: orbit overlaps right column`);
      assert.ok(l.orbitCy - l.orbitRy >= 0, `${ctx}: orbit top clipped`);
      assert.ok(l.orbitCy + l.orbitRy <= l.stageHeight, `${ctx}: orbit bottom clipped`);

      assert.ok(l.cmdLeft >= l.leftColX + l.leftColW, `${ctx}: cmd overlaps left column`);
      assert.ok(l.cmdLeft + l.cmdWidth <= l.rightColX, `${ctx}: cmd overlaps right column`);
      assert.ok(l.cmdTop + l.cmdH <= l.stageHeight + 0.5, `${ctx}: cmd clipped`);

      assert.ok(l.replyLeft >= 0 && l.replyLeft + l.replyWidth <= l.stageWidth + 0.5, `${ctx}: reply clipped`);
      assert.ok(l.replyBottom >= l.stageHeight - l.cmdTop, `${ctx}: reply overlaps cmd`);

      assert.ok(l.chatRight >= 0 && l.chatRight + l.chatWidth <= l.stageWidth + 0.5, `${ctx}: chat clipped horizontally`);
      assert.ok(l.chatTop >= 0 && l.chatTop + l.chatHeight <= l.stageHeight + 0.5, `${ctx}: chat clipped vertically`);

      // Zero horizontal overlap between left, center, and right columns.
      assert.ok(l.leftColX + l.leftColW < l.centerLeft, `${ctx}: left overlaps center`);
      assert.ok(l.centerRight < l.rightColX, `${ctx}: center overlaps right`);

      // Zero vertical overlap in left, right, and center columns.
      assert.ok(l.padY + l.topPanelH < l.horizonTop, `${ctx}: clock overlaps horizon`);
      assert.ok(l.horizonTop + l.horizonH < l.termTop, `${ctx}: horizon overlaps term`);
      assert.ok(l.padY + l.topPanelH < l.newsTop, `${ctx}: sys overlaps news`);
      assert.ok(l.newsTop + l.newsH < l.ghTop, `${ctx}: news overlaps gh`);
      assert.ok(l.orbitCy + l.orbitRy < l.actionsTop, `${ctx}: orbit overlaps actions`);
      assert.ok(l.actionsTop < l.coreLabelTop, `${ctx}: actions overlaps coreLabel`);
      assert.ok(l.coreLabelTop < l.cmdTop, `${ctx}: coreLabel overlaps cmd`);
    }

    // Monotonic scaling across modes for every preset.
    assert.ok(scales.compact <= scales.auto, `${preset.name}: expected compact <= auto`);
    assert.ok(scales.auto <= scales.comfortable, `${preset.name}: expected auto <= comfortable`);
    assert.ok(scales.comfortable <= scales.large, `${preset.name}: expected comfortable <= large`);
  }
});

test('1080p work area lands at crisp 1.00x scale in auto mode', () => {
  const layout = computeHudLayout(1920, 1032, 'auto');
  assert.equal(layout.scale, 1);
  assert.equal(layout.stageWidth, 1920);
  assert.equal(layout.stageHeight, 1032);
  assert.equal(layout.compact, false);
});

test('formatDisplayTelemetry renders native monitor info and preview fallback', () => {
  assert.equal(
    formatDisplayTelemetry(
      { monitorWidth: 2560, monitorHeight: 1440, workWidth: 2560, workHeight: 1392, scaleFactor: 1.25 },
      2048,
      1104,
      1.25,
      true,
    ),
    '2560×1440 · DPI 125%',
  );
  assert.equal(
    formatDisplayTelemetry(null, 1920, 1032, 1, true),
    '工作区 1920×1032 · 100%',
  );
  assert.equal(
    formatDisplayTelemetry(null, 1536, 816, 1.25, false),
    '预览 1536×816 · 125%',
  );
});
