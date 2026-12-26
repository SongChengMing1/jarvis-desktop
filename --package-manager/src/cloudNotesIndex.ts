export type NoteSyncState = 'synced' | 'dirty' | 'offline_draft' | 'conflict';

export interface CloudNoteNode {
  id: string;
  remoteId: string | null;
  name: string;
  parentId: string | null;
  isFolder: boolean;
  syncState: NoteSyncState;
  remoteModifiedTime: string | null;
  localUpdatedAt: number;
  size: number;
}

export interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  tags: string[];
  aliases: string[];
  body: string;
  rawFrontmatter: string;
  bodyLineOffset: number;
}

export interface WikilinkRef {
  target: string;
  heading: string;
  alias: string;
  raw: string;
}

export interface HeadingRef {
  level: number;
  text: string;
  id: string;
  line: number;
}

export interface NoteIndexEntry {
  id: string;
  title: string;
  parentId: string | null;
  aliases: string[];
  frontmatterTags: string[];
  tags: string[];
  links: WikilinkRef[];
  headings: HeadingRef[];
  body: string;
  excerpt: string;
  titleLower?: string;
  aliasesLower?: string[];
  tagsLower?: string[];
  bodyLower?: string;
}

export interface BacklinkHit {
  fromId: string;
  fromTitle: string;
  snippet: string;
}

export interface VaultKnowledgeIndex {
  byId: Map<string, NoteIndexEntry>;
  titleMap: Map<string, string>;
  tagMap: Map<string, Set<string>>;
  backlinksMap: Map<string, BacklinkHit[]>;
}

export interface SearchHit {
  noteId: string;
  title: string;
  snippet: string;
  matchedIn: 'title' | 'tag' | 'body';
}

export interface VaultAiContext {
  existingTags: { name: string; count: number }[];
  noteCatalog: { title: string; aliases: string[]; tags: string[] }[];
  neighborNotes: { title: string; relation: 'outlink' | 'backlink'; excerpt: string; content?: string }[];
}

export function noteTitleFromName(name: string): string {
  return name.replace(/\.md$/i, '');
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MAX_NOTE_SEGMENT_LEN = 120;

export function isWindowsReservedName(name: string): boolean {
  return WINDOWS_RESERVED_NAME_RE.test(name.trim());
}

export function sanitizeNoteSegment(raw: string): string {
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw.trim())) return '';
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!cleaned || isWindowsReservedName(cleaned)) return '';
  return cleaned.slice(0, MAX_NOTE_SEGMENT_LEN).replace(/[. ]+$/g, '').trim();
}

export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const normalized = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const m = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) {
    return {
      hasFrontmatter: false,
      tags: [],
      aliases: [],
      body: normalized,
      rawFrontmatter: '',
      bodyLineOffset: 0,
    };
  }
  const yaml = m[1];
  const rawFrontmatter = m[0];
  const body = normalized.slice(rawFrontmatter.length);
  const bodyLineOffset = rawFrontmatter.split(/\r?\n/).length - 1;

  const parseArrayField = (key: string): string[] => {
    const inline = yaml.match(new RegExp(`^${key}:\\s*\\[(.*)\\]\\s*$`, 'm'));
    if (inline) {
      return inline[1]
        .split(',')
        .map(item => item.trim().replace(/^['"#]+|['"]+$/g, '').trim())
        .filter(Boolean);
    }
    const block = yaml.match(new RegExp(`^${key}:\\s*\\r?\\n((?:[ \\t]*-[ \\t]*.+(?:\\r?\\n|$))+)`, 'm'));
    if (block) {
      return block[1]
        .split(/\r?\n/)
        .map(line => line.replace(/^[ \t]*-[ \t]*/, '').trim().replace(/^['"#]+|['"]+$/g, '').trim())
        .filter(Boolean);
    }
    const single = yaml.match(new RegExp(`^${key}:\\s*([^\\[\\n#][^\\n]*)$`, 'm'));
    if (single && single[1].trim()) {
      return [single[1].trim().replace(/^['"#]+|['"]+$/g, '').trim()].filter(Boolean);
    }
    return [];
  };

  return {
    hasFrontmatter: true,
    tags: [...new Set(parseArrayField('tags'))],
    aliases: [...new Set(parseArrayField('aliases'))],
    body,
    rawFrontmatter,
    bodyLineOffset,
  };
}

export function setFrontmatterTags(raw: string, nextTags: string[]): string {
  const clean = [...new Set(nextTags.map(t => t.replace(/^#+/, '').trim()).filter(Boolean))];
  const fm = parseFrontmatter(raw);
  const tagLine = `tags: [${clean.join(', ')}]`;
  if (fm.hasFrontmatter) {
    let inner = fm.rawFrontmatter.replace(/^---\r?\n/, '').replace(/\r?\n---(?:\r?\n|$)/, '');
    if (/^tags:/m.test(inner)) {
      inner = inner.replace(/^tags:.*(?:\r?\n[ \t]*-[ \t]*.+)*/m, tagLine);
    } else {
      inner = inner.trim() ? `${tagLine}\n${inner.trim()}` : tagLine;
    }
    return `---\n${inner.trim()}\n---\n${fm.body}`;
  }
  if (!clean.length) return raw;
  return `---\n${tagLine}\n---\n${raw}`;
}

export function toggleTaskLine(raw: string, absLineIndex: number, checked: boolean): string {
  const lines = raw.split('\n');
  if (absLineIndex < 0 || absLineIndex >= lines.length) return raw;
  const line = lines[absLineIndex];
  const updated = line.replace(/^(\s*[-*]\s+)\[([ xX])\]/, `$1[${checked ? 'x' : ' '}]`);
  if (updated === line) return raw;
  lines[absLineIndex] = updated;
  return lines.join('\n');
}

function stripCodeForParsing(body: string): string {
  return body.replace(/```[\s\S]*?```/g, match => match.replace(/[^\n]/g, ' ')).replace(/`[^`\n]*`/g, ' ');
}

export function extractInlineTags(body: string): string[] {
  const stripped = stripCodeForParsing(body);
  const out = new Set<string>();
  const re = /(?:^|[\s(（【\[])#([\p{L}\p{N}_/-]{1,48})/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped))) {
    const tag = m[1].replace(/[.,;:!?。，；：！？]+$/, '');
    if (tag && !/^\d+$/.test(tag)) out.add(tag);
  }
  return [...out];
}

export function extractWikilinks(body: string): WikilinkRef[] {
  const stripped = stripCodeForParsing(body);
  const out: WikilinkRef[] = [];
  const re = /\[\[([^\[\]\n]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped))) {
    const inner = m[1];
    const [targetPart, aliasPart] = inner.split('|');
    const [targetRaw, headingRaw] = targetPart.split('#');
    const target = targetRaw.trim();
    if (!target) continue;
    out.push({
      target,
      heading: headingRaw?.trim() ?? '',
      alias: aliasPart?.trim() ?? '',
      raw: m[0],
    });
  }
  return out;
}

export interface CodeFenceSpec {
  char: '`' | '~';
  len: number;
  info: string;
}

export function matchCodeFenceOpen(line: string): CodeFenceSpec | null {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const char = m[1][0] as '`' | '~';
  const info = m[2];
  // CommonMark: backtick fence info strings cannot contain backticks (prevents inline ```code``` from opening a fence).
  if (char === '`' && info.includes('`')) return null;
  return { char, len: m[1].length, info };
}

export function isCodeFenceClose(line: string, fence: Pick<CodeFenceSpec, 'char' | 'len'>): boolean {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})[ \t]*$/);
  return Boolean(m && m[1][0] === fence.char && m[1].length >= fence.len);
}

export function matchAtxHeading(line: string): { level: number; rawText: string } | null {
  const m = line.match(/^\s{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
  if (!m) return null;
  const rawText = m[2].trim();
  if (!rawText) return null;
  return { level: m[1].length, rawText };
}

function cleanHeadingDisplayText(raw: string): string {
  return raw
    .replace(/\[\[([^\[\]\n]+)\]\]/g, (_, inner: string) => {
      const [targetPart, aliasPart] = inner.split('|');
      const [targetRaw, headingRaw] = targetPart.split('#');
      const target = targetRaw.trim();
      const heading = headingRaw?.trim() ?? '';
      return aliasPart?.trim() || (heading ? `${target} › ${heading}` : target);
    })
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractHeadings(body: string): HeadingRef[] {
  const out: HeadingRef[] = [];
  const lines = body.split(/\r?\n/);
  let openFence: CodeFenceSpec | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (openFence) {
      if (isCodeFenceClose(line, openFence)) openFence = null;
      continue;
    }
    const opened = matchCodeFenceOpen(line);
    if (opened) {
      openFence = opened;
      continue;
    }
    const h = matchAtxHeading(line);
    if (h) {
      const text = cleanHeadingDisplayText(h.rawText) || h.rawText;
      out.push({
        level: h.level,
        text,
        id: `h-${i}`,
        line: i,
      });
    }
  }
  return out;
}

export function rewriteWikilinksOnRename(raw: string, oldTitle: string, newTitle: string): string {
  const oldTrim = oldTitle.trim();
  const newTrim = newTitle.trim();
  if (!oldTrim || !newTrim || oldTrim === newTrim) return raw;
  const escaped = oldTrim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\[\\[(${escaped})(#[^\\]|\\n]+)?(\\|[^\\]\\n]+)?\\]\\]`, 'gi');
  // Preserve fenced code blocks untouched.
  const parts = raw.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, i) =>
      i % 2 === 1 ? part : part.replace(re, (_, _t, heading = '', alias = '') => `[[${newTrim}${heading}${alias}]]`),
    )
    .join('');
}

export interface CachedNoteIndexEntry {
  name: string;
  parentId: string | null;
  raw: string;
  entry: NoteIndexEntry;
  linkSnippets: Map<string, string>;
}

export type VaultIndexCache = Map<string, CachedNoteIndexEntry>;

function buildNoteIndexRecord(node: CloudNoteNode, raw: string): CachedNoteIndexEntry {
  const fm = parseFrontmatter(raw);
  const title = noteTitleFromName(node.name);
  const inlineTags = extractInlineTags(fm.body);
  const tags = [...new Set([...fm.tags, ...inlineTags])];
  const links = extractWikilinks(fm.body);
  const headings = extractHeadings(fm.body);
  const excerpt = fm.body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);

  const linkSnippets = new Map<string, string>();
  if (links.length) {
    const lines = fm.body.split(/\r?\n/);
    for (const link of links) {
      if (linkSnippets.has(link.raw)) continue;
      const matchedLine = lines.find(l => l.includes(link.raw)) ?? excerpt;
      linkSnippets.set(link.raw, matchedLine.trim().slice(0, 110));
    }
  }

  return {
    name: node.name,
    parentId: node.parentId,
    raw,
    entry: {
      id: node.id,
      title,
      parentId: node.parentId,
      aliases: fm.aliases,
      frontmatterTags: fm.tags,
      tags,
      links,
      headings,
      body: fm.body,
      excerpt,
      titleLower: title.toLowerCase(),
      aliasesLower: fm.aliases.map(a => a.toLowerCase()),
      tagsLower: tags.map(t => t.toLowerCase()),
      bodyLower: fm.body.toLowerCase(),
    },
    linkSnippets,
  };
}

export function buildVaultIndex(
  nodes: CloudNoteNode[],
  contents: Record<string, string>,
  cache?: VaultIndexCache,
): VaultKnowledgeIndex {
  const byId = new Map<string, NoteIndexEntry>();
  const titleMap = new Map<string, string>();
  const tagMap = new Map<string, Set<string>>();
  const backlinksMap = new Map<string, BacklinkHit[]>();
  const activeNoteIds = cache ? new Set<string>() : null;
  const snippetsById = new Map<string, Map<string, string>>();

  for (const node of nodes) {
    if (node.isFolder) continue;
    activeNoteIds?.add(node.id);
    const raw = contents[node.id] ?? '';
    const cached = cache?.get(node.id);
    const record =
      cached && cached.name === node.name && cached.parentId === node.parentId && cached.raw === raw
        ? cached
        : buildNoteIndexRecord(node, raw);
    if (cache && record !== cached) cache.set(node.id, record);

    const { entry, linkSnippets } = record;
    byId.set(node.id, entry);
    if (linkSnippets.size) snippetsById.set(node.id, linkSnippets);
    titleMap.set(entry.title.toLowerCase(), node.id);
    for (const alias of entry.aliases) {
      if (!titleMap.has(alias.toLowerCase())) {
        titleMap.set(alias.toLowerCase(), node.id);
      }
    }
    for (const tag of entry.tags) {
      let bucket = tagMap.get(tag);
      if (!bucket) {
        bucket = new Set();
        tagMap.set(tag, bucket);
      }
      bucket.add(node.id);
    }
  }

  if (cache && activeNoteIds) {
    for (const id of cache.keys()) {
      if (!activeNoteIds.has(id)) cache.delete(id);
    }
  }

  for (const entry of byId.values()) {
    if (!entry.links.length) continue;
    const seenTargets = new Set<string>();
    const snippets = snippetsById.get(entry.id);
    for (const link of entry.links) {
      const targetId = titleMap.get(link.target.toLowerCase());
      if (!targetId || targetId === entry.id || seenTargets.has(targetId)) continue;
      seenTargets.add(targetId);
      let list = backlinksMap.get(targetId);
      if (!list) {
        list = [];
        backlinksMap.set(targetId, list);
      }
      list.push({
        fromId: entry.id,
        fromTitle: entry.title,
        snippet: snippets?.get(link.raw) ?? entry.excerpt.slice(0, 110),
      });
    }
  }

  return { byId, titleMap, tagMap, backlinksMap };
}

export function searchVault(
  index: VaultKnowledgeIndex,
  query: string,
): SearchHit[] {
  const q = query.trim().toLowerCase();
  const tagQ = q.replace(/^#/, '');
  const hits: SearchHit[] = [];

  for (const entry of index.byId.values()) {
    if (!q) {
      hits.push({
        noteId: entry.id,
        title: entry.title,
        snippet: entry.excerpt || entry.tags.map(t => `#${t}`).join(' '),
        matchedIn: 'title',
      });
      continue;
    }
    const titleLower = entry.titleLower ?? entry.title.toLowerCase();
    const aliasesLower = entry.aliasesLower ?? entry.aliases.map(a => a.toLowerCase());
    const tagsLower = entry.tagsLower ?? entry.tags.map(t => t.toLowerCase());
    const bodyLower = entry.bodyLower ?? entry.body.toLowerCase();
    const titleHit =
      titleLower.includes(q) ||
      aliasesLower.some(a => a.includes(q));
    const tagHit = tagQ.length > 0 && tagsLower.some(t => t.includes(tagQ));
    const bodyIdx = bodyLower.indexOf(q);

    if (!titleHit && !tagHit && bodyIdx < 0) continue;

    let snippet = entry.excerpt;
    if (bodyIdx >= 0) {
      const start = Math.max(0, bodyIdx - 28);
      snippet =
        (start > 0 ? '…' : '') +
        entry.body.slice(start, start + 110).replace(/\s+/g, ' ').trim();
    } else if (tagHit) {
      snippet = entry.tags.map(t => `#${t}`).join(' ') + (entry.excerpt ? ` · ${entry.excerpt.slice(0, 70)}` : '');
    }

    hits.push({
      noteId: entry.id,
      title: entry.title,
      snippet,
      matchedIn: titleHit ? 'title' : tagHit ? 'tag' : 'body',
    });
  }

  const weight = { title: 0, tag: 1, body: 2 };
  hits.sort((a, b) => weight[a.matchedIn] - weight[b.matchedIn] || a.title.localeCompare(b.title, 'zh-CN'));
  return hits;
}

export function buildVaultAiContext(
  index: VaultKnowledgeIndex,
  activeNoteId: string | null,
  contents: Record<string, string>,
  includeNeighborBodies: boolean,
): VaultAiContext {
  const existingTags = [...index.tagMap.entries()]
    .map(([name, set]) => ({ name, count: set.size }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'))
    .slice(0, 50);

  const activeEntry = activeNoteId ? index.byId.get(activeNoteId) : undefined;
  const activeTagSet = new Set(activeEntry?.tags ?? []);

  const noteCatalog = [...index.byId.values()]
    .filter(e => e.id !== activeNoteId)
    .sort((a, b) => {
      const aOverlap = a.tags.filter(t => activeTagSet.has(t)).length;
      const bOverlap = b.tags.filter(t => activeTagSet.has(t)).length;
      return bOverlap - aOverlap || a.title.localeCompare(b.title, 'zh-CN');
    })
    .slice(0, 60)
    .map(e => ({
      title: e.title,
      aliases: e.aliases.slice(0, 4),
      tags: e.tags.slice(0, 8),
    }));

  const neighborNotes: VaultAiContext['neighborNotes'] = [];
  if (activeEntry) {
    const seen = new Set<string>([activeEntry.id]);
    const addNeighbor = (id: string, relation: 'outlink' | 'backlink') => {
      if (seen.has(id) || neighborNotes.length >= 4) return;
      const target = index.byId.get(id);
      if (!target) return;
      seen.add(id);
      neighborNotes.push({
        title: target.title,
        relation,
        excerpt: target.excerpt,
        ...(includeNeighborBodies && neighborNotes.length < 3
          ? { content: (contents[id] ?? '').slice(0, 2600) }
          : {}),
      });
    };

    for (const lk of activeEntry.links) {
      const tid = index.titleMap.get(lk.target.toLowerCase());
      if (tid) addNeighbor(tid, 'outlink');
    }
    for (const back of index.backlinksMap.get(activeEntry.id) ?? []) {
      addNeighbor(back.fromId, 'backlink');
    }
  }

  return { existingTags, noteCatalog, neighborNotes };
}

export function resolveSelectedTargetFolder(
  nodes: readonly Pick<CloudNoteNode, 'id' | 'parentId' | 'isFolder'>[],
  selectedNodeId: string | null,
): string | null {
  if (!selectedNodeId) return null;
  const node = nodes.find(n => n.id === selectedNodeId);
  if (!node) return null;
  return node.isFolder ? node.id : node.parentId;
}

export type TabOpenMode = 'preview' | 'pin';

export interface TabBarState {
  openTabs: string[];
  previewTabId: string | null;
}

/**
 * VS Code-style preview tab state transition:
 * - Single-click ('preview') opens a note in italic preview mode; opening another
 *   unopened note in 'preview' mode replaces the current preview tab in-place.
 * - Double-click / edit / create ('pin') pins the tab permanently so subsequent
 *   single-clicks never replace it.
 */
export function resolveTabOpen(
  state: TabBarState,
  targetId: string,
  mode: TabOpenMode,
): TabBarState {
  const openTabs = [...state.openTabs];
  let previewTabId = state.previewTabId;

  if (openTabs.includes(targetId)) {
    if (mode === 'pin' && previewTabId === targetId) {
      previewTabId = null;
    }
    return { openTabs, previewTabId };
  }

  if (mode === 'preview') {
    const prevIdx = previewTabId ? openTabs.indexOf(previewTabId) : -1;
    if (prevIdx >= 0) {
      openTabs[prevIdx] = targetId;
    } else {
      openTabs.push(targetId);
    }
    previewTabId = targetId;
    return { openTabs, previewTabId };
  }

  openTabs.push(targetId);
  return { openTabs, previewTabId };
}

