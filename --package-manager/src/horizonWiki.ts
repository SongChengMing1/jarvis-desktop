import { horizonCards } from './horizonCards.ts';
import { wikiField } from './horizonFields.ts';
import type { HorizonCard } from './horizonData.ts';

export const wikiStorageKey = 'horizon.wiki.v1';
const topics = ['效应', '悖论', '定律', '算法', '偏差', '原理', '法则', '博弈', '模型', '现象'];

interface Article {
  page: number;
  title: string;
  term: string;
  extract: string;
  categories?: string[];
}

export interface WikiBatch {
  articles: Article[];
  next: number;
}

interface WikiCache {
  topic: number;
  offsets: number[];
  articles: Article[];
}

function validArticle(value: Article) {
  return value && Number.isSafeInteger(value.page) && value.page > 0
    && typeof value.title === 'string' && value.title.trim().length > 0 && value.title.length <= 40
    && !/[<>\[\]{}#|]|列表|消歧|電影|电影|電視劇|电视剧|專輯|专辑|歌曲/.test(value.title)
    && typeof value.term === 'string' && value.term.length <= 150
    && typeof value.extract === 'string' && value.extract.trim().length >= 20 && value.extract.length <= 1000
    && !/可能[是指][:：]|可以指[:：]|<[^>]+>/.test(value.extract)
    && !/[\uD800-\uDFFF]/u.test(value.title);
}

function categoryNames(article: Article) {
  if (!Array.isArray(article.categories)) return [];
  return article.categories.filter(name => typeof name === 'string' && name.length <= 64).slice(0, 24);
}

function offset(value: number) {
  return Number.isInteger(value) && value > 0 && value <= 9990 ? value : 0;
}

export function readWiki(raw: string | null): WikiCache {
  const data: Partial<WikiCache> = JSON.parse(raw ?? '{}') ?? {};
  const topic = Number.isInteger(data.topic) && topics[data.topic] ? data.topic : 0;
  return {
    topic,
    offsets: topics.map((_, i) => offset(data.offsets?.[i])),
    articles: Array.isArray(data.articles) ? data.articles.filter(validArticle) : [],
  };
}

export function wikiQuery(cache: WikiCache) {
  return { keyword: topics[cache.topic], offset: cache.offsets[cache.topic] };
}

function key(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\s_·.-]+/g, '');
}

function wikiCard(article: Article): HorizonCard {
  const { page, title, term, extract } = article;
  return {
    id: 'zhwiki:' + page, title, term,
    field: wikiField(title, term, extract, categoryNames(article)),
    glyph: 'M50 24C39 16 23 16 12 19V65Q33 60 50 70Q67 60 88 65V19Q68 14 50 24V70',
    question: '这个概念可以解释什么？',
    summary: extract,
    example: '',
    prompt: '请用一个日常场景解释「' + title + '」，再给一个看似相似却不适用的例子。两者的关键区别是什么？',
    source: 'https://zh.wikipedia.org/wiki/' + encodeURIComponent(title),
  };
}

// Index each spelling, including English article names that differ from the display term.
export function buildLibrary(cache: WikiCache) {
  const cards = new Map(horizonCards.map(card => [card.id, card]));
  const names = new Map<string, string>();
  const wiki = new Map<string, HorizonCard>();
  for (const card of horizonCards) {
    const article = card.source.split('/wiki/')[1];
    for (const name of [card.title, card.term, article, card.id]) {
      if (name) names.set(key(name), card.id);
    }
  }
  for (const article of cache.articles) {
    const entry = wikiCard(article);
    const id = names.get(key(entry.title)) ?? names.get(key(entry.term)) ?? entry.id;
    if (wiki.has(id)) continue;
    if (!cards.has(id)) cards.set(id, entry);
    wiki.set(id, entry);
    names.set(key(entry.title), id);
    if (entry.term) names.set(key(entry.term), id);
  }
  return { cards, wiki };
}

export function mergeWiki(cache: WikiCache, batch: WikiBatch) {
  if (!Array.isArray(batch?.articles)) throw new Error('百科响应格式异常');
  // An empty but valid search page still advances the cursor.
  const incoming = batch.articles.filter(validArticle);
  // Repeated pages can enrich a pre-classification cache without changing IDs or order.
  const pages = new Map(cache.articles.map(item => [item.page, item]));
  for (const item of incoming) {
    const prior = pages.get(item.page);
    const categories = categoryNames(item);
    if (!prior) pages.set(item.page, { ...item, categories });
    else if (categories.length) pages.set(item.page, { ...prior, categories });
  }
  const articles = [...pages.values()];
  const offsets = [...cache.offsets];
  offsets[cache.topic] = offset(batch.next);
  return { articles, topic: (cache.topic + 1) % topics.length, offsets };
}

export const previewWiki: WikiBatch = {
  next: 0,
  articles: [
    { page: 1, title: '蝴蝶效应', term: 'Butterfly effect', categories: ['混沌理论'],
      extract: '在某些动力系统中，初始状态的微小差异会随时间显著放大，让长期预测变得困难。' },
    { page: 2, title: '曼德拉效應', term: 'Mandela effect', categories: ['認知心理學'],
      extract: '许多人对同一件事形成了相似的错误记忆，并且确信记忆中的细节真实发生过。' },
    { page: 3, title: '錨定效應', term: 'Anchoring effect',
      extract: '做数量估计时，先接触到的数字有时会影响随后给出的判断。' },
  ],
};
