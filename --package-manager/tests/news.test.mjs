import assert from 'node:assert/strict';
import test from 'node:test';
import { builtins, collect, feedAddress, migrateSources, nextRefreshAt, parseTranslations, translatedStories, translationBatches, untranslatedTitles, uniqueStories } from '../src/newsData.ts';

const now = Date.parse('2026-12-12T10:00:00Z');
const items = [
  { title: '大模型发布', link: 'https://example.org/a?utm_source=test#top', date: 'Sat, 12 Dec 2026 09:10:00 GMT' },
  { title: 'AI research', link: 'https://example.org/b', date: '2026-12-12T09:20:00Z' },
  { title: '新手机上市', link: 'https://example.org/c', date: 'unknown' },
  { title: 'AI unsafe', link: 'javascript:alert(1)', date: 'unknown' },
];

test('HTTPS subscriptions and safe original links', () => {
  assert.equal(feedAddress(' https://example.org/atom '), 'https://example.org/atom');
  for (const url of ['file:///feed', 'https://user:pwd@example.org', 'http://example.org', 'bad']) {
    assert.throws(() => feedAddress(url));
  }
  const stories = collect(builtins[0], items, now);
  assert.equal(stories.length, 3);
  assert.equal(stories[0].link, 'https://example.org/a');
  assert.equal(stories[2].time, 0);
});

test('defaults and upgrade remove only the old built-in subscription', () => {
  assert.deepEqual(builtins.map(s => s.name), ['量子位', 'OpenAI', 'Google DeepMind', 'Hugging Face']);
  const old = { name: 'IT之家', url: 'https://www.ithome.com/rss/', enabled: true };
  const keep = [{ ...builtins[0], enabled: false }, { ...old, name: '自定义' }, { ...old, url: 'https://example.org/feed' }];
  assert.deepEqual(migrateSources([old, ...keep]), keep);
});

test('automatic refresh waits six hours after success or failure', () => {
  const sixHours = 21600000;
  assert.equal(nextRefreshAt(), 0);
  assert.equal(nextRefreshAt({ updated: now }), now + sixHours);
  assert.equal(nextRefreshAt({ updated: now, failedAt: now + 1000 }), now + 1000 + sixHours);
});

test('merges by title or URL and sorts by date', () => {
  const stories = collect(builtins[1], items.slice(0, 2), now);
  assert.equal(stories.length, 2);
  const ranked = uniqueStories([...stories, { ...stories[0], link: 'https://different.org/' }, { ...stories[1], title: '不同标题' }]);
  assert.deepEqual(ranked.map(s => s.title), ['AI research', '大模型发布']);
});

test('translate only uncached foreign titles, at most 20 per batch', () => {
  const stories = collect(builtins[0], items, now);
  assert.deepEqual(untranslatedTitles(stories, new Map()), ['AI research']);
  const cached = new Map([['AI research', 'AI 研究']]);
  assert.deepEqual(untranslatedTitles(stories, cached), []);
  const more = Array.from({ length: 22 }, (_, i) => ({ title: 'Release ' + i }));
  const batches = translationBatches(untranslatedTitles(more, cached));
  assert.deepEqual(batches.map(batch => batch.length), [20, 2]);
  assert.deepEqual(batches.flat(), more.map(item => item.title));
  assert.equal(parseTranslations(['Release'], '[{"id":0,"title":"Release"}]').size, 0);
});

test('partial and reordered translations preserve every story, URL and position', () => {
  const stories = [...collect(builtins[0], items, now),
    { title: 'News', link: 'https://example.org/d' }, { title: 'Update', link: 'https://example.org/e' }];
  const titles = untranslatedTitles(stories, new Map());
  const results = parseTranslations(titles, JSON.stringify([
    { id: 2, title: '更新', link: 'https://other.example' }, { id: 0, title: 'AI 研究' },
  ]));
  const translated = translatedStories(stories, results);
  assert.deepEqual(translated.map(s => s.title), ['大模型发布', 'AI 研究', '新手机上市', 'News', '更新']);
  assert.deepEqual(translated.map(s => s.link), stories.map(s => s.link));
  assert.equal(translated[1].original, 'AI research');
  assert.deepEqual(untranslatedTitles(stories, results), ['News']);
  assert.deepEqual(translatedStories(stories, new Map()), stories);
});

test('invalid translation responses cannot supply arbitrary indices', () => {
  for (const bad of ['oops', '{}', '[]', '[{"id":999,"title":"x"}]', '[{"id":0,"title":"x"},{"id":0,"title":"y"}]']) {
    assert.throws(() => parseTranslations(['One', 'Two'], bad));
  }
});
