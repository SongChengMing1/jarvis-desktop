import { invoke } from '@tauri-apps/api/core';
import type { HorizonCard } from './horizonData.ts';
import { domains, type Domain } from './horizonRecommendations.ts';

const sites = {
  mdn: 'https://developer.mozilla.org/en-US/docs/Glossary/',
  nist: 'https://csrc.nist.gov/glossary/term/',
  sep: 'https://plato.stanford.edu/entries/',
  mathworld: 'https://mathworld.wolfram.com/',
  scholarpedia: 'https://www.scholarpedia.org/article/',
  wiki: 'https://en.wikipedia.org/wiki/',
};

interface Proposal {
  site: keyof typeof sites;
  slug: string;
  term: string;
  clues: string[];
  field: Domain;
}
interface Evidence { title: string; source: string; excerpt: string }
export interface Entry extends Evidence { field: Domain }

const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s_·.-]+/g, '');

export function validEntry(item: Entry) {
  return item && domains.includes(item.field) && typeof item.title === 'string' && !!item.title.trim() && item.title.length <= 120
    && typeof item.excerpt === 'string' && item.excerpt.length >= 40 && item.excerpt.length <= 400
    && typeof item.source === 'string' && Object.values(sites).some(prefix =>
      item.source.startsWith(prefix) && /^[\w()-]+(?:\.html|\/)?$/.test(item.source.slice(prefix.length)));
}

export function verifiedCard(item: Entry): HorizonCard {
  return {
    id: 'verified:' + item.source, title: item.title, term: new URL(item.source).hostname, field: item.field,
    glyph: 'M15 23H85V75H15Z M26 38H70 M26 50H48 M50 59L60 69L78 47',
    question: '这个概念适用于哪些场景？', summary: item.excerpt, example: '',
    prompt: '请用中文解释「' + item.title + '」，并举一个可检验的应用实例。', source: item.source,
  };
}

export function parseProposals(value: unknown): Proposal[] {
  if (!Array.isArray(value)) return [];
  return value.filter(p => p && Object.prototype.hasOwnProperty.call(sites, p.site) && typeof p.term === 'string'
    && /^[a-zA-Z][a-zA-Z0-9 ()'-]{1,99}$/.test(p.term) && domains.includes(p.field)
    && typeof p.slug === 'string' && /^[\w()-]{1,110}$/.test(p.slug)
    && Array.isArray(p.clues) && p.clues.length >= 1 && p.clues.length <= 4
    && p.clues.every((s: unknown) => typeof s === 'string' && /^[a-zA-Z]{4,32}$/.test(s)))
    .slice(0, 12).map(({ site, slug, term, field, clues }) => ({ site, slug, term, field, clues }));
}

export function conceptNames(cards: HorizonCard[], aliases: string[]) {
  const names = new Set(aliases.map(key));
  for (const c of cards) {
    names.add(key(c.title));
    if (c.term && !c.id.startsWith('openalex:') && !c.id.startsWith('verified:')) names.add(key(c.term));
    const slug = c.source.split('/wiki/')[1];
    if (slug) {
      try { names.add(key(decodeURIComponent(slug))); }
      catch { names.add(key(slug)); }
    }
  }
  return names;
}

export const discoveryPrompt = `提出 10 个互不依赖的真实公共知识概念，优先补充库存薄弱的领域。不要编造地址、带入个人信息或产生同一专题。
返回 {"ideas":[{"site":"mdn","slug":"Cache","term":"Cache","clues":["resource","response"],"field":"计算机科学"}]}。
term 必须与英文条目 h1 完全一致，clues 为预计在定义中出现的 2 至 4 个相关英文单词（每个 4 至 32 个字母）。
site 与 slug 仅允许 mdn（MDN Glossary 最后一段）、nist（CSRC glossary/term 末段）、sep（Stanford Encyclopedia of Philosophy entries 末段）、
mathworld（Wolfram MathWorld 去掉 .html）、scholarpedia（article 末段）、wiki（英文维基百科词条，下划线替代空格）。优先使用专业站点。
只填公开条目名，slug 仅限英文字母、数字、下划线、连字符和圆括号。field 必须是提供的领域。`;

export const demoIdea: Proposal = { site: 'mdn', slug: 'Debounce', term: 'Debounce', clues: ['calls'], field: '计算机科学' };

export async function verifyIdeas(native: boolean, ideas: Proposal[], names: Set<string>, valid: () => boolean) {
  const entries: Entry[] = [];
  const pending: Proposal[] = [];
  // Bound each round even when every endpoint is offline. Try a different
  // authority on the next round, never publish a model-written description.
  for (const p of ideas.slice(0, 12)) {
    if (!valid()) break;
    if (names.has(key(p.term))) continue;
    const { site, slug, term, clues } = p;
    let result: Evidence | null = null;
    if (native) {
      try { result = await invoke<Evidence | null>('verify_concept', { query: { site, slug, term, clues } }); }
      catch { /* A failed page cannot qualify, but other candidates can. */ }
    } else if (term === demoIdea.term && site === demoIdea.site && slug === demoIdea.slug) {
      result = { title: term, source: sites.mdn + slug, excerpt: '浏览器模拟资料 · 防抖会把短时间内连续触发的多次调用合并，在输入暂停后执行一次操作。' };
    }
    const expected = sites[site] + slug + (site === 'mathworld' ? '.html' : site === 'sep' ? '/' : '');
    const entry = result && { ...result, field: p.field };
    if (validEntry(entry) && entry.source === expected && key(entry.title) === key(term)) {
      names.add(key(entry.title));
      entries.push(entry);
    } else if (site !== 'wiki') {
      pending.push({ ...p, site: 'wiki', slug: term.replace(/ /g, '_') });
    }
  }
  return { entries, pending };
}
