import assert from 'node:assert/strict';
import test from 'node:test';
import { createSources } from '../src/horizonSources.ts';
import { localDay, restoreReading, startDay, markRead, toggleSave } from '../src/horizonData.ts';
import { domains, preferences } from '../src/horizonRecommendations.ts';
import { createAdvisor } from '../src/horizonAi.ts';
import { parseProposals, verifyIdeas, conceptNames, demoIdea, validEntry } from '../src/horizonDiscovery.ts';

const model = { id: 'a', name: '模型', baseUrl: 'https://example.org/v1', model: 'demo', protocol: 'responses' };
function mount(t) {
  const store = new Map();
  const requests = [];
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 14, 19).getTime() });
  const bridge = {
    async invoke(name, args) {
      requests.push([name, args]);
      if (name === 'verify_concept') {
        return { title: 'Debounce', source: 'https://developer.mozilla.org/en-US/docs/Glossary/Debounce',
          excerpt: 'Demo evidence fixture that describes the concept of combining several calls.' };
      }
      const data = JSON.parse(args.prompt.split('\n').at(-1));
      if (data.domains) {
        const fields = Object.fromEntries(domains.map((name, i) => [name, {
          kind: i < 3 ? 'direct' : 'cross', score: 90 - i, reason: '分析理由',
        }]));
        return JSON.stringify({ tasks: '工作', needs: '直接', potential: '潜在', transfer: '迁移', unfamiliar: '陌生',
          fields, shares: { direct: 15, cross: 45, general: 20, explore: 20 } });
      }
      if (data.sets) return JSON.stringify({ items: data.sets.map(({ slot, options }) => ({
        slot, id: options.at(-1).id, reason: '推荐理由', example: '职业应用示例', prompt: '如何验证这个想法？',
      })) });
      return JSON.stringify({ ideas: [demoIdea] });
    },
  };
  const localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  for (const [k,v] of Object.entries({ localStorage, window: { __TAURI_INTERNALS__: bridge } })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    t.after(() => old ? Object.defineProperty(globalThis, k, old) : delete globalThis[k]);
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
  }
  const sources = createSources(true, assert.fail);
  const state = restoreReading(null, sources.candidates());
  startDay(state, sources.candidates(), localDay(new Date()));
  markRead(state, state.current);
  const models = [model];
  const start = () => createAdvisor(true, () => models, state, sources, () => {}, assert.fail);
  const p = preferences({ version: 2, job: '独立职业', work: '个人资料', ai: true, model, discovery: true });
  const ai = start();
  return { sources, state, start, ai, requests, p, bridge, models, store };
}

test('opt in, isolated daily batch, checked source, budget and restart idempotence', async t => {
  const { ai, requests, state, p, sources, start } = mount(t);
  const today = state.daily.slice();
  await ai.run();
  assert.equal(requests.length, 0);
  ai.save(p);
  await Promise.all([ai.run('save'), ai.run()]);
  assert.equal(requests.filter(([cmd]) => cmd === 'horizon_ai').length, 4);
  assert.equal(sources.data.verified.size, 1);
  assert.equal(createSources(true, assert.fail).data.verified.size, 1);
  assert.equal(ai.profile.tasks, '工作');
  assert.equal(ai.profile.shares, undefined);
  assert.equal(ai.next.day, '2026-12-15');
  assert.deepEqual(state.daily, today);
  assert.equal(state.notes[state.current].example, '职业应用示例');
  assert.ok(!JSON.stringify(requests.find(([cmd]) => cmd === 'verify_concept')).includes(p.work));
  const restarted = start();
  assert.deepEqual(restarted.next, ai.next);
  await restarted.run();
  await restarted.run('profile');
  assert.equal(requests.length, 5);
  assert.match(restarted.summary(), /上限/);
  t.mock.timers.tick(86400000);
  startDay(state, sources.candidates(), localDay(new Date()), p, restarted.profile, restarted.next);
  assert.deepEqual(state.daily, ai.next.picks.map(v => v.id));
  assert.ok(state.daily.every(id => state.notes[id]));
});

test('failure, nonmatching model and disabled automation never switch to another service', async t => {
  const { ai, p, models, requests, bridge, state } = mount(t);
  ai.save(p);
  models[0] = { ...model, baseUrl: 'https://other.example.org' };
  await ai.run();
  assert.equal(requests.length, 0);
  models[0] = model;
  let n = 0;
  bridge.invoke = async () => ++n === 1 ? 'bad json' : Promise.reject('offline');
  await ai.run();
  await ai.run();
  assert.equal(n, 4);
  assert.equal(ai.profile, undefined);
  assert.equal(ai.next, undefined);
  assert.equal(state.daily.length, 5);
  ai.save(preferences());
  await ai.run('profile');
  assert.equal(n, 4);
});

test('changing authorization while a request is pending discards its response', async t => {
  const { ai, p, requests, bridge } = mount(t);
  let release;
  const original = bridge.invoke;
  bridge.invoke = (...args) => new Promise(resolve => { release = () => resolve(original(...args)); });
  ai.save(p);
  const running = ai.run();
  ai.save(preferences());
  release();
  await running;
  assert.equal(ai.profile, undefined);
  assert.equal(requests.length, 1);
  assert.equal(ai.prefs.ai, false);
});

test('weekly feedback needs explicit consent, adequate samples and seven days', async t => {
  const { ai, p, requests, state, sources } = mount(t);
  p.mode = 'dynamic';
  p.feedback = true;
  p.discovery = false;
  ai.save(p);
  await ai.run();
  assert.equal(ai.profile.shares, undefined);
  for (const id of state.daily.slice(0, 3)) { markRead(state, id); toggleSave(state, id); }
  for (const days of [6, 1]) {
    t.mock.timers.tick(days * 86400000);
    startDay(state, sources.candidates(), localDay(new Date()), p, ai.profile, ai.next);
    await ai.run();
    if (days === 6) assert.equal(ai.profile.shares, undefined);
  }
  assert.equal(ai.profile.shares.cross, 45);
  const profiles = requests.filter(([, args]) => args.prompt.includes('"domains":'));
  assert.equal(profiles.length, 2);
  assert.ok(!profiles[0][1].prompt.includes('"feedback":'));
  assert.match(profiles[1][1].prompt, /"samples":3/);
});

test('unverified proposals, aliases, forged addresses and raw model summaries are not published', async t => {
  const { bridge, requests } = mount(t);
  const list = parseProposals([null, { ...demoIdea, slug: '../x' }, { ...demoIdea, site: 'unknown' },
    { ...demoIdea, url: 'https://example.org', excerpt: 'fake' }]);
  assert.deepEqual(list, [demoIdea]);
  await verifyIdeas(true, list, conceptNames([], ['DEBOUNCE']), () => true);
  assert.equal(requests.length, 0);
  assert.equal(validEntry({ ...demoIdea, source: 'https://example.org' }), false);
  bridge.invoke = async () => ({ title: 'Other', source: 'https://developer.mozilla.org/en-US/docs/Glossary/Debounce',
    excerpt: 'An unrelated article under a similar URL cannot qualify.' });
  const first = await verifyIdeas(true, list, new Set(), () => true);
  assert.equal(first.entries.length, 0);
  assert.equal(first.pending[0].site, 'wiki');
  const second = await verifyIdeas(true, first.pending, new Set(), () => true);
  assert.deepEqual(second, { entries: [], pending: [] });
});

test('discovery refills an empty day before ranking tomorrow', async t => {
  const { state, p, sources, models } = mount(t);
  state.history = sources.candidates().map(c => c.id);
  state.daily = [];
  state.current = '';
  const ai = createAdvisor(true, () => models, state, sources, () => {}, assert.fail, () => {
    state.day = '';
    startDay(state, sources.candidates(), localDay(new Date()), p, ai.profile);
    markRead(state, state.current);
  });
  ai.save(p);
  await ai.run('save');
  assert.match(state.current, /^verified:/);
  assert.equal(state.notes[state.current].example, '职业应用示例');
  assert.equal(ai.next, undefined);
});
