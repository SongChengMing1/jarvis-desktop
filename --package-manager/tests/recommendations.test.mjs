import assert from 'node:assert/strict';
import test from 'node:test';
import { horizonCards as cards } from '../src/horizonCards.ts';
import { restoreReading, startDay, markRead, markAsked, feedbackSummary, toggleSave } from '../src/horizonData.ts';
import { allocate, balanced, domains, domainOf, eligible, lanes, mix, planDay, preferences, validShares } from '../src/horizonRecommendations.ts';
import { parseProfile, parseRank } from '../src/horizonAi.ts';

test('balanced four-way slots, no job, and custom settings', () => {
  const p = preferences({ job: '软件工程师' });
  const state = restoreReading(null, cards);
  assert.deepEqual(mix(p), balanced);
  const batch = planDay(state, cards, p);
  assert.deepEqual(lanes.map(k => batch.picks.filter(p => p.lane === k).length), [1, 2, 1, 1]);
  assert.equal(new Set(batch.picks.map(p => p.id)).size, 5);
  assert.equal(batch.picks.find(p => p.lane === 'explore').options.length, 1);
  assert.deepEqual(mix(preferences()), { direct: 0, cross: 0, general: 80, explore: 20 });
  const custom = preferences({ mode: 'custom', job: '教师', count: 7, shares: { direct: 20, cross: 15, general: 40, explore: 25 } });
  assert.equal(planDay(state, cards, custom).picks.length, 7);
  assert.equal(mix(custom).cross, 15);
  custom.job = '';
  assert.deepEqual(mix(custom), { direct: 0, cross: 0, general: 75, explore: 25 });
});

test('all 5% slider combinations accrue correct shares over 20 slots across restarts', () => {
  for (let direct = 0; direct <= 100; direct += 5) {
    for (let cross = 0; cross <= 100 - direct; cross += 5) {
      for (let general = 0; general <= 100 - direct - cross; general += 5) {
        const shares = { direct, cross, general, explore: 100 - direct - cross - general };
        let rotation;
        const list = [];
        for (const size of [2, 5, 4, 1, 3, 5]) {
          const next = allocate(size, shares, rotation);
          list.push(...next.order);
          rotation = structuredClone(next.rotation);
        }
        for (const k of lanes) assert.equal(list.filter(v => v === k).length, shares[k] / 5);
      }
    }
  }
});

test('locks and exclusions survive new profiles, read cards and duplicate ids cannot fill a gap', t => {
  const p = preferences({ job: '软件工程师', count: 3 });
  p.fields.计算机科学.weight = 0;
  const state = restoreReading(JSON.stringify({ known: [cards[2].id], history: [cards[0].id] }), cards);
  const pool = [...cards.slice(0, 5), cards[1]];
  assert.deepEqual(eligible(state, pool, p).map(c => c.id), [cards[1].id, cards[4].id]);
  assert.equal(planDay(state, pool, p).picks.length, 2);
  t.mock.method(Math, 'random', () => 0.65);
  const prefs = preferences({ mode: 'custom', shares: { direct: 0, cross: 0, general: 100, explore: 0 }, count: 3 });
  prefs.fields.数学与统计.weight = 3;
  prefs.fields.经济与商业.weight = 1;
  const profile = { fields: Object.fromEntries(domains.map(d => [d, { score: d === '数学与统计' ? 0 : 100 }])) };
  const available = [cards[1], cards[4]];
  assert.equal(planDay(state, available, prefs, profile).picks[0].id, cards[1].id);
  prefs.fields.数学与统计.weight = -1;
  assert.equal(planDay(state, available, prefs, profile).picks[0].id, cards[4].id);
});

test('exploration prefers recently unseen domains and ignores role scoring', () => {
  const pool = [cards[0], cards[1], { ...cards[0], id: 'seen', title: '旧设计', term: 'Previous design' }];
  const p = preferences({ mode: 'custom', shares: { direct: 0, cross: 0, general: 0, explore: 100 } });
  const state = restoreReading('{"history":["seen"]}', pool);
  p.fields.艺术与设计.weight = 3;
  p.fields.数学与统计.weight = 1;
  assert.equal(eligible(state, pool, p).length, 2);
  assert.equal(planDay(state, pool, p).picks[0].id, pool[1].id);
});

test('a read concept also filters normalized aliases from another source', () => {
  const pool = [...cards.slice(0, 2), { ...cards[0], id: 'verified:other', title: 'Progressive_disclosure' }];
  const state = restoreReading('{"history":["verified:other"]}', pool);
  assert.deepEqual(eligible(state, pool, preferences()), [cards[1]]);
});

test('ranking validates the slot, handles partial bad output and rejects unauthorized replacements', () => {
  const slot = id => ({ id, options: [id], lane: 'explore', reason: '随机探索' });
  const slots = cards.slice(0, 2).map(c => slot(c.id));
  const item = { reason: '说明', example: '示例', prompt: '问题' };
  const catalog = new Map(cards.map(c => [c.id, c]));
  const bad = { ...item, id: cards[1].id, slot: 0 };
  assert.throws(() => parseRank({ items: [bad] }, slots, catalog));
  const result = parseRank({ items: [bad, { ...item, slot: 1, id: cards[1].id }] }, slots, catalog);
  assert.deepEqual(result.picks, slots);
  assert.deepEqual(Object.keys(result.notes), [cards[1].id]);
});

test('profile requires all domain reasons and clamps dynamic changes by rejecting out-of-range shares', () => {
  const fields = Object.fromEntries(domains.map(d => [d, { score: 78, reason: '说明', kind: 'cross' }]));
  const v = { tasks: '任务', needs: '需求', potential: '潜在', transfer: '迁移', unfamiliar: '探索', fields };
  assert.equal(validShares(balanced, true), true);
  const profile = parseProfile({ ...v, shares: { direct: 40, cross: 40, general: 10, explore: 10 } }, 1234, balanced);
  assert.deepEqual(profile.shares, balanced);
  assert.throws(() => parseProfile({ ...v, fields: {} }, 1234));
  assert.throws(() => parseProfile(null, 1234));
});

test('feedback aggregates distinct concepts, honors unsave, decay and expiry', () => {
  const state = restoreReading(null, cards);
  const id = cards[1].id;
  markRead(state, id);
  toggleSave(state, id);
  assert.equal(feedbackSummary(state, cards, Date.now()).samples, 1);
  toggleSave(state, id);
  assert.equal(feedbackSummary(state, cards, Date.now()).samples, 0);
  markAsked(state, id);
  markAsked(state, id);
  assert.deepEqual(state.asked, [id]);
  const day = 86400000;
  const now = Date.now();
  const stats = feedbackSummary(state, cards, now);
  assert.equal(stats.samples, 1);
  assert.deepEqual(stats.related, [cards[1].title]);
  assert.equal(stats.fields[0].domain, domainOf(cards[1]));
  assert.ok(feedbackSummary(state, cards, now + 14 * day).fields[0].interest < stats.fields[0].interest);
  assert.equal(feedbackSummary(state, cards, now + 29 * day).samples, 0);
});

test('prepared batches survive restart but are rechecked against new reads and exclusions', () => {
  const p = preferences();
  const state = restoreReading(null, cards);
  const planned = planDay(state, cards, p);
  const batch = { ...planned, day: '2026-12-15', notes: {} };
  const restored = restoreReading(JSON.stringify(state), cards);
  startDay(restored, cards, batch.day, p, undefined, batch);
  assert.deepEqual(restored.daily, planned.picks.map(c => c.id));
  markRead(state, planned.picks[0].id);
  p.fields[domainOf(cards.find(c => c.id === planned.picks[1].id))].weight = 0;
  startDay(state, cards, batch.day, p, undefined, batch);
  for (const pick of planned.picks.slice(0, 2)) assert.ok(!state.daily.includes(pick.id));
  assert.equal(state.daily.length, 5);
});
