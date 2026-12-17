import assert from 'node:assert/strict';
import test from 'node:test';
import { needsRefresh, periods, previewRepos, validSnapshot } from '../src/trendingData.ts';

test('周期榜单使用独立的新增 Star，允许缺少新增数', () => {
  for (const period of Object.keys(periods)) {
    const repos = previewRepos(period);
    assert.ok(validSnapshot({ time: Date.now(), repos }));
    assert.ok(repos.length > 5);
    repos[0].gain = null;
    assert.ok(validSnapshot({ time: Date.now(), repos }));
  }
  assert.notEqual(previewRepos('weekly')[0].gain, previewRepos('daily')[0].gain);
});

test('拒绝无效缓存以及可能改变跳转目标的仓库路径', () => {
  const repo = previewRepos('daily')[0];
  for (const path of ['../bad', '//example.com', 'org/..', 'org/name/issues', 'org/a?x', 'org/%2e', 'org/']) {
    assert.equal(validSnapshot({ time: 1, repos: [{ ...repo, path }] }), false);
  }
  for (const repos of [[], [null], [{ ...repo, stars: -1 }], [{ ...repo, gain: '12' }]]) {
    assert.equal(validSnapshot({ time: 1, repos }), false);
  }
  assert.equal(validSnapshot(null), false);
});

test('缓存六小时后更新，失败后十五分钟再自动尝试', () => {
  const now = 100_000_000;
  assert.ok(needsRefresh(0, 0, now));
  assert.ok(!needsRefresh(now - 1000, 0, now));
  assert.ok(needsRefresh(now - 21600000, 0, now));
  assert.ok(!needsRefresh(0, now - 899999, now));
  assert.ok(needsRefresh(0, now - 900000, now));
});
