import { invoke } from '@tauri-apps/api/core';
import type { HorizonCard } from './horizonData.ts';
import { validEntry, verifiedCard, type Entry } from './horizonDiscovery.ts';
import { wikiField } from './horizonFields.ts';
import { buildLibrary, mergeWiki, previewWiki, readWiki, wikiQuery, wikiStorageKey, type WikiBatch } from './horizonWiki.ts';

export const sourceNames = { wiki: '中文维基百科', wikidata: 'Wikidata', openalex: 'OpenAlex' };
export type Source = keyof typeof sourceNames;
const keys = { wiki: wikiStorageKey, wikidata: 'horizon.wikidata.v1', openalex: 'horizon.openalex.v1' };
const preferencesKey = 'horizon.sources.v1';

interface Topic {
  id: string;
  title: string;
  field: string;
  subfield: string;
  description: string;
  keywords: string[];
}

interface Entity {
  id: string;
  title: string;
  aliases: string[];
  links: { id: string; kind: string; label: string }[];
}

interface TopicCache { topics: Topic[]; next: number }
type Site = 'zhwiki' | 'enwiki';
interface LinkCache {
  entries: { cardId: string; entity: Entity }[];
  site: Site;
  enwiki: number;
  zhwiki: number;
}

const fields = new Map(Object.entries({
  'Agricultural and Biological Sciences': '农业与生物学', 'Arts and Humanities': '人文艺术',
  'Biochemistry, Genetics and Molecular Biology': '生物化学与遗传学',
  'Business, Management and Accounting': '商业与管理', 'Chemical Engineering': '化学工程',
  Chemistry: '化学', 'Computer Science': '计算机科学', 'Decision Sciences': '决策科学',
  'Earth and Planetary Sciences': '地球与行星科学', 'Economics, Econometrics and Finance': '经济学',
  Energy: '能源', Engineering: '工程学', 'Environmental Science': '环境科学',
  'Immunology and Microbiology': '免疫与微生物学', 'Materials Science': '材料科学',
  Mathematics: '数学', Medicine: '医学', Neuroscience: '神经科学', Nursing: '护理学',
  'Pharmacology, Toxicology and Pharmaceutics': '药学与毒理学', 'Physics and Astronomy': '物理与天文学',
  Psychology: '心理学', 'Social Sciences': '社会科学', Veterinary: '兽医学',
  Dentistry: '口腔医学', 'Health Professions': '健康科学',
}));

const previewTopic: Topic = {
  id: 'T11636', title: 'Artificial Intelligence in Healthcare and Education',
  field: 'Medicine', subfield: 'Health Informatics',
  description: 'This research topic explores how AI tools are used in healthcare and education, including the challenges of evaluating their impact.',
  keywords: ['Artificial intelligence', 'Medical education'],
};
const previewEntity: Entity = {
  id: 'Q243754', title: 'Binary search', aliases: ['二分搜索', '折半查找'],
  links: [{ id: 'Q755673', kind: '类型', label: '搜索算法' }],
};

function stringList(items: unknown): items is string[] {
  return Array.isArray(items) && items.every(item => typeof item === 'string');
}

function validTopic(item: Topic) {
  return item && typeof item.id === 'string' && /^T\d{1,15}$/.test(item.id)
    && [item.title, item.field, item.description].every(v => typeof v === 'string' && v.trim())
    && typeof item.subfield === 'string' && stringList(item.keywords);
}

function validEntity(item: Entity) {
  return item && typeof item.id === 'string' && /^Q\d{1,15}$/.test(item.id)
    && typeof item.title === 'string' && stringList(item.aliases)
    && Array.isArray(item.links) && item.links.every(link => link && typeof link.id === 'string'
      && /^Q\d{1,15}$/.test(link.id) && typeof link.label === 'string' && typeof link.kind === 'string');
}

function topicCard(topic: Topic): HorizonCard {
  return {
    id: 'openalex:' + topic.id, title: topic.title, term: topic.subfield,
    field: fields.get(topic.field) ?? topic.field, summary: topic.description,
    glyph: 'M17 25L50 10 83 25 50 40Z M26 31V52Q50 70 74 52V31 M83 25V59 M23 74H77',
    question: '这个研究方向在解决什么问题？',
    example: '',
    prompt: '用中文解释研究主题「' + topic.title + '」，举一个具体的研究问题，区分已有结论和仍待验证的假设。',
    source: 'https://openalex.org/' + topic.id,
  };
}

function readTopics(value: Partial<TopicCache>): TopicCache {
  const next = Number.isInteger(value?.next) && value.next > 0 && value.next <= 1000 ? value.next : 1;
  return { next, topics: Array.isArray(value?.topics) ? value.topics.filter(validTopic) : [] };
}

function readLinks(value: Partial<LinkCache>): LinkCache {
  const cursor = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  return {
    site: value?.site === 'enwiki' ? 'enwiki' : 'zhwiki',
    enwiki: cursor(value?.enwiki), zhwiki: cursor(value?.zhwiki),
    entries: Array.isArray(value?.entries)
      ? value.entries.filter(item => typeof item?.cardId === 'string' && validEntity(item.entity)) : [],
  };
}

function catalog(wikiCache: ReturnType<typeof readWiki>, links: LinkCache, topics: TopicCache, showLinks: boolean, entries: Entry[]) {
  const { cards, wiki } = buildLibrary(wikiCache);
  const wikidata = new Map<string, Entity>();
  for (const { cardId, entity } of links.entries) {
    const card = cards.get(cardId);
    if (!card) continue;
    wikidata.set(cardId, entity);
    if (showLinks && card.field === '综合知识') {
      const clues = entity.links.map(link => link.label).concat(entity.aliases);
      const field = wikiField(card.title, card.term, card.summary, clues);
      // Only change the generated wiki card, never a shared built-in record.
      if (card === wiki.get(cardId)) card.field = field;
    }
  }
  const openalex = new Map<string, Topic>();
  for (const topic of topics.topics) {
    const card = topicCard(topic);
    cards.set(card.id, card);
    openalex.set(card.id, topic);
  }
  const verified = new Map<string, Entry>();
  for (const item of entries) {
    const card = verifiedCard(item);
    cards.set(card.id, card);
    verified.set(card.id, item);
  }
  return { cards, wiki, wikidata, openalex, verified };
}

// Resolve existing Wikipedia pages in batches. Reading history never determines
// which titles are sent. Only accept a result for an exact sitelink in this batch.
async function linkBatch(native: boolean, cache: LinkCache, cards: Map<string, HorizonCard>) {
  const site = native && cache.site === 'zhwiki' && [...cards.keys()].some(id => id.startsWith('zhwiki:'))
    ? 'zhwiki' : 'enwiki';
  const prefix = site === 'zhwiki' ? 'https://zh.wikipedia.org/wiki/' : 'https://en.wikipedia.org/wiki/';
  const pool = [...cards.values()].filter(card => card.source.startsWith(prefix));
  if (!pool.length) throw new Error('尚无可关联的百科条目');
  const start = cache[site] % pool.length;
  const batch = native ? pool.slice(start, start + 5) : pool.filter(card => card.id === 'binary-search-algorithm');
  const titles = batch.map(card => decodeURIComponent(card.source.slice(prefix.length)).replace(/_/g, ' '));
  const result = native ? await invoke<Entity[]>('fetch_wikidata', { site, titles }) : [previewEntity];
  const entries = new Map(cache.entries.map(item => [item.cardId, item]));
  for (const entity of result.filter(validEntity)) {
    const card = batch[titles.indexOf(entity.title)];
    if (card) entries.set(card.id, { cardId: card.id, entity });
  }
  const next: LinkCache = { ...cache, entries: [...entries.values()], site: site === 'zhwiki' ? 'enwiki' : 'zhwiki' };
  next[site] = (start + batch.length) % pool.length;
  return next;
}

export function createSources(native: boolean, toast: (message: string) => void) {
  function restore<T>(key: string, parse: (text: string | null) => T): T {
    try { return parse(localStorage.getItem(key)); }
    catch { toast('部分知识源缓存无法读取，其他来源仍可使用'); return parse(null); }
  }
  let encyclopedia = restore(keys.wiki, readWiki);
  let links = restore(keys.wikidata, raw => readLinks(JSON.parse(raw ?? '{}')));
  let research = restore(keys.openalex, raw => readTopics(JSON.parse(raw ?? '{}')));
  const prefs = restore(preferencesKey, raw => JSON.parse(raw ?? '{}'));
  const enabled = { wiki: prefs?.wiki !== false, wikidata: prefs?.wikidata !== false, openalex: prefs?.openalex !== false };
  const verifiedKey = native ? 'horizon.verified.v1' : 'horizon.verified.demo';
  let entries: Entry[] = restore(verifiedKey, raw => {
    const value = JSON.parse(raw ?? '[]');
    return Array.isArray(value) ? value.filter(validEntry) : [];
  });
  let data = catalog(encyclopedia, links, research, enabled.wikidata, entries);

  function addVerified(items: Entry[]) {
    const merged = new Map(entries.map(item => [item.source, item]));
    for (const item of items.filter(validEntry)) merged.set(item.source, item);
    const next = [...merged.values()];
    localStorage.setItem(verifiedKey, JSON.stringify(next));
    entries = next;
    data = catalog(encyclopedia, links, research, enabled.wikidata, entries);
  }

  function toggle(source: Source, on: boolean) {
    localStorage.setItem(preferencesKey, JSON.stringify({ ...enabled, [source]: on }));
    enabled[source] = on;
    if (source === 'wikidata') data = catalog(encyclopedia, links, research, on, entries);
  }

  function candidates() {
    return [...data.cards.values()].filter(card =>
      (enabled.wiki || !card.id.startsWith('zhwiki:')) && (enabled.openalex || !data.openalex.has(card.id)));
  }

  async function sync(source: Source) {
    let wikiNext = encyclopedia;
    let linksNext = links;
    let researchNext = research;
    if (source === 'wiki') {
      const batch = native ? await invoke<WikiBatch>('fetch_horizon', wikiQuery(encyclopedia)) : previewWiki;
      wikiNext = mergeWiki(encyclopedia, batch);
    } else if (source === 'wikidata') {
      linksNext = await linkBatch(native, links, data.cards);
    } else {
      const batch = native ? await invoke<TopicCache>('fetch_openalex', { page: research.next })
        : { topics: [previewTopic], next: 1 };
      if (!Array.isArray(batch?.topics) || !batch.topics.every(validTopic)) throw new Error('研究主题数据不完整');
      const items = new Map(research.topics.map(item => [item.id, item]));
      for (const topic of batch.topics) items.set(topic.id, topic);
      researchNext = readTopics({ next: batch.next, topics: [...items.values()] });
    }
    const next = catalog(wikiNext, linksNext, researchNext, enabled.wikidata, entries);
    const added = next.cards.size - data.cards.size;
    const linked = next[source].size - data[source].size - added;
    const payload = { wiki: wikiNext, wikidata: linksNext, openalex: researchNext };
    try { localStorage.setItem(keys[source], JSON.stringify(payload[source])); }
    catch { throw new Error('无法保存知识源缓存，请检查存储空间'); }
    encyclopedia = wikiNext;
    links = linksNext;
    research = researchNext;
    data = next;
    if (source === 'wikidata') {
      return '新增关联 ' + linked + ' 张，已关联 ' + data.wikidata.size + ' 张。下次将继续匹配其他卡片。';
    }
    const detail = source === 'wiki' ? '，补充出处 ' + linked + ' 条' : '';
    return '新增 ' + added + ' 张' + detail + '。今日顺序不变。';
  }

  return { get data() { return data; }, enabled, toggle, candidates, sync, addVerified };
}
