import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultEdgePillsLayout,
  EDGE_MODULES,
  normalizeEdgePillsLayout,
  placementFromPointer,
  resolveEdgePillsLayout,
} from '../src/edgePills.ts';

test('default edge pills dock on the right edge in non-overlapping vertical order', () => {
  const layout = defaultEdgePillsLayout();
  const resolved = resolveEdgePillsLayout(layout, { workHeight: 960, topMargin: 24, bottomMargin: 24, gap: 12 });

  for (const mod of EDGE_MODULES) {
    assert.equal(resolved[mod].side, 'right');
    assert.ok(resolved[mod].y >= 24);
    assert.ok(resolved[mod].y + resolved[mod].height <= 936);
  }
  assert.ok(resolved.news.y + resolved.news.height + 12 <= resolved.trending.y);
  assert.ok(resolved.trending.y + resolved.trending.height + 12 <= resolved.cloud.y);
});

test('overlapping pills dragged onto the same left edge auto-separate within bounds', () => {
  const crowded = {
    news: { side: 'left', yRatio: 0.99 },
    trending: { side: 'left', yRatio: 0.99 },
    cloud: { side: 'left', yRatio: 0.99 },
  };
  const resolved = resolveEdgePillsLayout(crowded, {
    workHeight: 720,
    topMargin: 24,
    bottomMargin: 24,
    gap: 12,
    priority: 'cloud',
  });
  const sorted = Object.values(resolved).sort((a, b) => a.y - b.y);
  for (const item of sorted) {
    assert.equal(item.side, 'left');
    assert.ok(item.y >= 24);
    assert.ok(item.y + item.height <= 696);
  }
  assert.ok(sorted[0].y + sorted[0].height + 12 <= sorted[1].y);
  assert.ok(sorted[1].y + sorted[1].height + 12 <= sorted[2].y);
});

test('pointer placement strictly docks left or right and clamps vertical ratio', () => {
  const leftTop = placementFromPointer(120, -40, 1920, 1000, 120, 24, 24);
  assert.equal(leftTop.side, 'left');
  assert.equal(leftTop.yRatio, 0);

  const rightBottom = placementFromPointer(1700, 2400, 1920, 1000, 120, 24, 24);
  assert.equal(rightBottom.side, 'right');
  assert.equal(rightBottom.yRatio, 1);
});

test('normalizeEdgePillsLayout sanitizes corrupt or partial configs cleanly', () => {
  const normalized = normalizeEdgePillsLayout({
    news: { side: 'top', yRatio: Number.NaN },
    trending: { side: 'left', yRatio: 5 },
    cloud: { side: 'right', yRatio: -2 },
  });
  assert.equal(normalized.news.side, 'right');
  assert.equal(normalized.news.yRatio, 0.2);
  assert.equal(normalized.trending.side, 'left');
  assert.equal(normalized.trending.yRatio, 1);
  assert.equal(normalized.cloud.side, 'right');
  assert.equal(normalized.cloud.yRatio, 0);
});
