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

export function sanitizeNoteSegment(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
}

export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) {
    return {
      hasFrontmatter: false,
      tags: [],
      aliases: [],
      body: raw,
      rawFrontmatter: '',
      bodyLineOffset: 0,
    };
  }
  const yaml = m[1];
  const rawFrontmatter = m[0];
  const body = raw.slice(rawFrontmatter.length);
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

export function extractHeadings(body: string): HeadingRef[] {
  const out: HeadingRef[] = [];
  const lines = body.split(/\r?\n/);
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (m) {
      out.push({
        level: m[1].length,
        text: m[2].trim(),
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

export function buildVaultIndex(
  nodes: CloudNoteNode[],
  contents: Record<string, string>,
): VaultKnowledgeIndex {
  const byId = new Map<string, NoteIndexEntry>();
  const titleMap = new Map<string, string>();
  const tagMap = new Map<string, Set<string>>();
  const backlinksMap = new Map<string, BacklinkHit[]>();

  for (const node of nodes) {
    if (node.isFolder) continue;
    const raw = contents[node.id] ?? '';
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

    const entry: NoteIndexEntry = {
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
    };
    byId.set(node.id, entry);
    titleMap.set(title.toLowerCase(), node.id);
    for (const alias of fm.aliases) {
      if (!titleMap.has(alias.toLowerCase())) {
        titleMap.set(alias.toLowerCase(), node.id);
      }
    }
    for (const tag of tags) {
      let bucket = tagMap.get(tag);
      if (!bucket) {
        bucket = new Set();
        tagMap.set(tag, bucket);
      }
      bucket.add(node.id);
    }
  }

  for (const entry of byId.values()) {
    const seenTargets = new Set<string>();
    const lines = entry.body.split(/\r?\n/);
    for (const link of entry.links) {
      const targetId = titleMap.get(link.target.toLowerCase());
      if (!targetId || targetId === entry.id || seenTargets.has(targetId)) continue;
      seenTargets.add(targetId);
      const matchedLine = lines.find(l => l.includes(link.raw)) ?? entry.excerpt;
      let list = backlinksMap.get(targetId);
      if (!list) {
        list = [];
        backlinksMap.set(targetId, list);
      }
      list.push({
        fromId: entry.id,
        fromTitle: entry.title,
        snippet: matchedLine.trim().slice(0, 110),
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
    const titleHit =
      entry.title.toLowerCase().includes(q) ||
      entry.aliases.some(a => a.toLowerCase().includes(q));
    const tagHit = tagQ.length > 0 && entry.tags.some(t => t.toLowerCase().includes(tagQ));
    const bodyIdx = entry.body.toLowerCase().indexOf(q);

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

