import { hljs } from './highlight.ts';
import { registerCodeBlockSource } from './contextMenu.ts';
import { copyButton } from './copyButton.ts';
import {
  isCodeFenceClose,
  matchAtxHeading,
  matchCodeFenceOpen,
  parseFrontmatter,
  type VaultKnowledgeIndex,
} from './cloudNotesIndex.ts';
import { typeset } from './math.ts';
import { safeExternalHref } from './safeUrl.ts';

const CALLOUT_LABELS: Record<string, string> = {
  note: 'NOTE',
  tip: 'TIP',
  warning: 'WARNING',
  important: 'IMPORTANT',
};

const EXT_LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/y;
const INLINE_TAG_RE = /#([\p{L}\p{N}_/-]{1,48})/uy;
const MAX_HL_CACHE = 128;
const highlightCache = new Map<string, string>();

function highlightCached(source: string, lang: string): string {
  const key = `${lang}\u0000${source}`;
  const hit = highlightCache.get(key);
  if (hit !== undefined) {
    highlightCache.delete(key);
    highlightCache.set(key, hit);
    return hit;
  }
  const value = hljs.highlight(source, { language: lang }).value;
  if (highlightCache.size >= MAX_HL_CACHE) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
  highlightCache.set(key, value);
  return value;
}

function renderMathNode(expr: string, display: boolean): HTMLElement | null {
  const html = typeset(expr, display);
  if (html === null) return null;
  const span = document.createElement('span');
  span.className = display ? 'mathDisplay' : 'mathInline';
  // KaTeX runs with trust: false in math.ts; only sanitized math markup reaches innerHTML.
  span.innerHTML = html;
  return span;
}

function renderCodeBlock(source: string, langHint: string): HTMLElement {
  const lang = langHint.trim().split(/\s+/)[0].toLowerCase();
  if (lang === 'math') {
    const math = renderMathNode(source, true);
    if (math) return math;
  }
  const block = document.createElement('section');
  block.className = 'codeBlock';
  const head = document.createElement('div');
  const label = document.createElement('span');
  label.textContent = lang.slice(0, 32) || '代码';
  head.append(label, copyButton('复制代码', source, 'codeActBtn'));

  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = source;
  if (source.length <= 24000 && hljs.getLanguage(lang)) {
    code.innerHTML = highlightCached(source, lang);
  }
  pre.append(code);
  block.append(head, pre);
  registerCodeBlockSource(block, source);
  return block;
}

function appendInline(parent: HTMLElement, text: string, index: VaultKnowledgeIndex): void {
  let i = 0;
  const n = text.length;
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end <= plainStart) return;
    parent.append(document.createTextNode(text.slice(plainStart, end)));
    plainStart = end;
  };

  while (i < n) {
    const ch = text[i];

    // Inline code `...`
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flushPlain(i);
        const code = document.createElement('code');
        code.textContent = text.slice(i + 1, end);
        parent.append(code);
        i = end + 1;
        plainStart = i;
        continue;
      }
    }

    // Inline KaTeX $...$
    if (ch === '$' && text[i + 1] !== '$' && text[i + 1] && !/\s/.test(text[i + 1])) {
      let end = -1;
      for (let j = i + 1; j < n && j < i + 2048; j++) {
        if (text[j] === '\\') { j++; continue; }
        if (text[j] === '$') {
          if (!/\s/.test(text[j - 1]) && !/[\d$]/.test(text[j + 1] ?? '')) end = j;
          break;
        }
      }
      if (end > i + 1) {
        const mathNode = renderMathNode(text.slice(i + 1, end).trim(), false);
        if (mathNode) {
          flushPlain(i);
          parent.append(mathNode);
          i = end + 1;
          plainStart = i;
          continue;
        }
      }
    }

    // Wikilink [[target#heading|alias]]
    if (ch === '[' && text[i + 1] === '[') {
      const end = text.indexOf(']]', i + 2);
      const nl = end > i + 2 ? text.indexOf('\n', i + 2) : -1;
      if (end > i + 2 && (nl === -1 || nl > end)) {
        const inner = text.slice(i + 2, end);
        const [targetPart, aliasPart] = inner.split('|');
        const [targetRaw, headingRaw] = targetPart.split('#');
        const target = targetRaw.trim();
        if (target) {
          flushPlain(i);
          const heading = headingRaw?.trim() ?? '';
          const label = (aliasPart?.trim() || (heading ? `${target} › ${heading}` : target));
          const exists = index.titleMap.has(target.toLowerCase());
          const a = document.createElement('a');
          a.className = exists ? 'cnWikilink' : 'cnWikilink missing';
          a.href = '#';
          a.dataset.wiki = target;
          if (heading) a.dataset.heading = heading;
          a.title = exists ? '打开关联笔记' : '尚未创建 · 点击新建';
          a.textContent = label;
          parent.append(a);
          i = end + 2;
          plainStart = i;
          continue;
        }
      }
    }

    // External link [label](url)
    if (ch === '[') {
      EXT_LINK_RE.lastIndex = i;
      const lm = EXT_LINK_RE.exec(text);
      if (lm) {
        const safeHref = safeExternalHref(lm[2]);
        if (safeHref) {
          flushPlain(i);
          const a = document.createElement('a');
          a.className = 'cnExtLink';
          a.href = safeHref;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.dataset.extUrl = safeHref;
          a.title = safeHref;
          a.textContent = lm[1];
          parent.append(a);
          i += lm[0].length;
          plainStart = i;
          continue;
        }
      }
    }

    // Strong **...**
    if (ch === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        flushPlain(i);
        const strong = document.createElement('strong');
        appendInline(strong, text.slice(i + 2, end), index);
        parent.append(strong);
        i = end + 2;
        plainStart = i;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (ch === '~' && text[i + 1] === '~') {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        flushPlain(i);
        const del = document.createElement('del');
        appendInline(del, text.slice(i + 2, end), index);
        parent.append(del);
        i = end + 2;
        plainStart = i;
        continue;
      }
    }

    // Emphasis *...*
    if (ch === '*' && text[i + 1] !== '*' && text[i + 1] && !/\s/.test(text[i + 1])) {
      const end = text.indexOf('*', i + 1);
      if (end > i + 1 && !/\s/.test(text[end - 1])) {
        flushPlain(i);
        const em = document.createElement('em');
        appendInline(em, text.slice(i + 1, end), index);
        parent.append(em);
        i = end + 1;
        plainStart = i;
        continue;
      }
    }

    // Inline #tag
    if (ch === '#' && (i === 0 || /[\s(（【\[]/.test(text[i - 1]))) {
      INLINE_TAG_RE.lastIndex = i;
      const tm = INLINE_TAG_RE.exec(text);
      if (tm && !/^\d+$/.test(tm[1])) {
        const tag = tm[1].replace(/[.,;:!?。，；：！？]+$/, '');
        if (tag) {
          flushPlain(i);
          const span = document.createElement('span');
          span.className = 'cnInlineTag';
          span.dataset.tag = tag;
          span.setAttribute('role', 'button');
          span.tabIndex = 0;
          span.title = `按标签 #${tag} 筛选`;
          span.textContent = `#${tag}`;
          parent.append(span);
          i += tag.length + 1;
          plainStart = i;
          continue;
        }
      }
    }

    i++;
  }

  flushPlain(n);
}

export function renderNoteDocument(raw: string, index: VaultKnowledgeIndex): HTMLElement {
  const root = document.createElement('div');
  root.className = 'markdown cnMd';

  if (raw.length > 96000) {
    root.classList.add('plain');
    root.textContent = raw;
    return root;
  }

  const fm = parseFrontmatter(raw);
  const lines = fm.body.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block (CommonMark ``` or ~~~ with matching length)
    const fence = matchCodeFenceOpen(line);
    if (fence) {
      const lang = fence.info.trim();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !isCodeFenceClose(lines[i], fence)) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      root.append(renderCodeBlock(buf.join('\n'), lang));
      continue;
    }

    // Display math block $$...$$
    if (trimmed.startsWith('$$')) {
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        const expr = trimmed.slice(2, -2).trim();
        const mathNode = renderMathNode(expr, true);
        if (mathNode) root.append(mathNode);
        else root.append(renderCodeBlock(expr, 'math'));
        i++;
        continue;
      }
      const buf: string[] = [];
      const firstLineRest = trimmed.slice(2).trim();
      if (firstLineRest) buf.push(firstLineRest);
      i++;
      while (i < lines.length && !lines[i].trim().endsWith('$$')) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) {
        const tail = lines[i].trim().slice(0, -2).trim();
        if (tail) buf.push(tail);
        i++;
      }
      const expr = buf.join('\n').trim();
      const mathNode = renderMathNode(expr, true);
      root.append(mathNode ?? renderCodeBlock(expr, 'math'));
      continue;
    }

    // Heading (aligned with extractHeadings so #h-<line> IDs always match)
    const headingM = matchAtxHeading(line);
    if (headingM) {
      const tag = `h${headingM.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      const h = document.createElement(tag);
      h.id = `h-${i}`;
      appendInline(h, headingM.rawText, index);
      root.append(h);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
      root.append(document.createElement('hr'));
      i++;
      continue;
    }

    // Obsidian Callout > [!NOTE|TIP|WARNING|IMPORTANT] Title
    const calloutM = line.match(/^>\s*\[!(NOTE|TIP|WARNING|IMPORTANT)\]\s*(.*)$/i);
    if (calloutM) {
      const kind = calloutM[1].toLowerCase();
      const titleText = calloutM[2].trim() || CALLOUT_LABELS[kind] || kind.toUpperCase();
      const bodyLines: string[] = [];
      i++;
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        bodyLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const box = document.createElement('div');
      box.className = `cnCallout ${kind}`;
      const titleEl = document.createElement('div');
      titleEl.className = 'cnCalloutTitle';
      titleEl.textContent = titleText;
      const bodyEl = document.createElement('div');
      bodyEl.className = 'cnCalloutBody';
      bodyLines.forEach((bl, idx) => {
        if (idx > 0) bodyEl.append(document.createElement('br'));
        appendInline(bodyEl, bl, index);
      });
      box.append(titleEl, bodyEl);
      root.append(box);
      continue;
    }

    // Standard blockquote
    if (/^>\s?/.test(line)) {
      const bqLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        bqLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const bq = document.createElement('blockquote');
      bqLines.forEach((bl, idx) => {
        if (idx > 0) bq.append(document.createElement('br'));
        appendInline(bq, bl, index);
      });
      root.append(bq);
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1])) {
      const splitRow = (r: string) =>
        r.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
      const headers = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      const wrap = document.createElement('div');
      wrap.className = 'tableScroll';
      const table = document.createElement('table');
      const thead = document.createElement('thead');
      const trHead = document.createElement('tr');
      for (const cell of headers) {
        const th = document.createElement('th');
        appendInline(th, cell, index);
        trHead.append(th);
      }
      thead.append(trHead);
      table.append(thead);
      const tbody = document.createElement('tbody');
      const colCount = headers.length;
      for (const row of rows) {
        const tr = document.createElement('tr');
        for (let c = 0; c < colCount; c++) {
          const td = document.createElement('td');
          appendInline(td, row[c] ?? '', index);
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      wrap.append(table);
      root.append(wrap);
      continue;
    }

    // Unordered / Interactive Task List
    if (/^\s*[-*]\s+/.test(line)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const taskM = lines[i].match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/);
        const li = document.createElement('li');
        if (taskM) {
          const checked = taskM[1].toLowerCase() === 'x';
          li.className = checked ? 'cnTaskItem done' : 'cnTaskItem';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = checked;
          cb.dataset.taskLine = String(fm.bodyLineOffset + i);
          cb.setAttribute('aria-label', '切换待办状态');
          const span = document.createElement('span');
          appendInline(span, taskM[2], index);
          li.append(cb, span);
        } else {
          appendInline(li, lines[i].replace(/^\s*[-*]\s+/, ''), index);
        }
        ul.append(li);
        i++;
      }
      root.append(ul);
      continue;
    }

    // Ordered List
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol');
      const startM = line.match(/^\s*(\d+)\./);
      if (startM && startM[1] !== '1') ol.setAttribute('start', startM[1]);
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInline(li, lines[i].replace(/^\s*\d+\.\s+/, ''), index);
        ol.append(li);
        i++;
      }
      root.append(ol);
      continue;
    }

    // Paragraph
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !matchAtxHeading(lines[i]) &&
      !matchCodeFenceOpen(lines[i]) &&
      !/^(\$\$|>|\s*[-*]\s+|\s*\d+\.\s+|(?:---+|___+|\*\*\*+)$)/.test(lines[i].trim())
    ) {
      pLines.push(lines[i]);
      i++;
    }
    const p = document.createElement('p');
    pLines.forEach((pl, idx) => {
      if (idx > 0) p.append(document.createElement('br'));
      appendInline(p, pl, index);
    });
    root.append(p);
  }

  return root;
}
