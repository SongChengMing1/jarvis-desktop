export interface Source {
  name: string;
  url: string;
  enabled: boolean;
}
export interface RawStory {
  title: string;
  link: string;
  date: string;
}
export interface Story {
  title: string;
  link: string;
  time: number;
  source: string;
  original?: string;
}

export const builtins: Source[] = [
  { name: '量子位', url: 'https://www.qbitai.com/feed', enabled: true },
  { name: 'OpenAI', url: 'https://openai.com/news/rss.xml', enabled: true },
  { name: 'Google DeepMind', url: 'https://deepmind.google/blog/rss.xml', enabled: true },
  { name: 'Hugging Face', url: 'https://huggingface.co/blog/feed.xml', enabled: true },
];

export function feedAddress(value: string) {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.href.length > 2048) {
    throw new Error('订阅地址须为 HTTPS，不能包含账号密码或片段');
  }
  return url.href;
}

export const refreshPeriod = 6 * 60 * 60 * 1000;

export function nextRefreshAt(data?: { updated: number; failedAt?: number }) {
  return data ? (data.failedAt ?? data.updated) + refreshPeriod : 0;
}

export function migrateSources(sources: Source[]) {
  return sources.filter(source => source.url !== 'https://www.ithome.com/rss/' || source.name !== 'IT之家');
}

export function collect(source: Source, items: RawStory[], now: number): Story[] {
  const results: Story[] = [];
  for (const { title, link, date } of items) {
    if (!title) continue;
    let url: URL;
    try { url = new URL(link); } catch { continue; }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
    url.hash = '';
    const tracking: string[] = [];
    url.searchParams.forEach((_, key) => { if (/^utm_|^(fbclid|gclid)$/i.test(key)) tracking.push(key); });
    tracking.forEach(key => url.searchParams.delete(key));
    const published = Date.parse(date);
    const time = Number.isFinite(published) && published <= now + 300000 ? published : 0;
    results.push({ title, link: url.href, source: source.name, time });
  }
  return results;
}

export function uniqueStories(stories: Story[]) {
  const titles = new Set<string>();
  const links = new Set<string>();
  return stories.slice().sort((a, b) => b.time - a.time).filter(item => {
    const title = item.title.toLowerCase().replace(/[\s，。！？、：:!?]/gu, '');
    if (links.has(item.link) || titles.has(title)) return false;
    links.add(item.link);
    titles.add(title);
    return true;
  });
}

export function untranslatedTitles(stories: Story[], translations: Map<string, string>) {
  return stories.map(item => item.title).filter(title =>
    !translations.has(title) && /\p{L}/u.test(title) &&
    (!/\p{Script=Han}/u.test(title) || /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(title))
  );
}

export function translationBatches(titles: string[]) {
  const batches: string[][] = [];
  for (let i = 0; i < titles.length; i += 20) batches.push(titles.slice(i, i + 20));
  return batches;
}

export function parseTranslations(titles: string[], response: string) {
  const raw = response.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const rows = JSON.parse(raw);
  const translations = new Map<string, string>();
  const seen = new Set<number>();
  if (!Array.isArray(rows) || !rows.length || rows.length > titles.length) throw new Error('翻译结果格式无效');
  for (const row of rows) {
    if (!Number.isInteger(row?.id) || row.id < 0 || row.id >= titles.length || seen.has(row.id) ||
      typeof row.title !== 'string' || !row.title.trim() || row.title.length > 600) {
      throw new Error('翻译结果格式无效');
    }
    seen.add(row.id);
    if (/\p{Script=Han}/u.test(row.title)) translations.set(titles[row.id], row.title.trim());
  }
  return translations;
}

export function translatedStories(stories: Story[], translations: Map<string, string>) {
  return stories.map(item => {
    const title = translations.get(item.title);
    return title && title !== item.title ? { ...item, title, original: item.title } : item;
  });
}
