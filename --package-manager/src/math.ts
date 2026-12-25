import katex from 'katex';
import { svgBlock } from './chatSvg.ts';
import { Marked, type Tokens } from 'marked';

// Match before Markdown consumes backslashes, underscores and line breaks.
// Code spans and fenced code are consumed as a whole by Marked.
function formula(src: string): Tokens.Generic | undefined {
  const open = /^(?:\$\$?|\\(?:\(|\[))/.exec(src)?.[0];
  if (!open) return;
  const close = open === '\\(' ? '\\)' : open === '\\[' ? '\\]' : open;
  const display = open === '$$' || open === '\\[';
  if (open === '$' && /^\s/.test(src[1])) return;

  for (let i = open.length; i < src.length && i < 8192; i++) {
    if (!display && src[i] === '\n') break;
    if (src.startsWith(close, i)) {
      // Don't pair price markers in prose such as "$5 and $10".
      if (open === '$' && (/\s/.test(src[i - 1]) || /[\d$]/.test(src[i + 1]))) return;
      const text = src.slice(open.length, i).trim();
      if (!text) break;
      return { type: 'formula', display, text, raw: src.slice(0, i + close.length) };
    }
    if (src[i] === '\\') i++;
  }
  // The stream may end between the two dollars of a closing delimiter.
  // Consume the entire opening pair so its second character cannot reopen math.
  if (open.length === 2) return { type: 'text', raw: open, text: open };
}

export const chatMarkdown = new Marked({
  gfm: true,
  breaks: true,
  extensions: [
    svgBlock,
    {
      name: 'formula',
      level: 'inline',
      start: src => src.search(/\$|\\(?:\(|\[)/),
      tokenizer: formula,
    },
    {
      name: 'displayFormula',
      level: 'block',
      start: src => src.search(/(?<=\n) {0,3}(?:\$\$|\\\[)/),
      tokenizer(src) {
        const prefix = /^ {0,3}(?=\$\$|\\\[)/.exec(src);
        if (!prefix) return;
        const token = formula(src.slice(prefix[0].length));
        if (token?.type !== 'formula') return;
        const end = prefix[0].length + token.raw.length;
        const trailing = /^[ \t]*(?:\n|$)/.exec(src.slice(end));
        if (trailing) return { ...token, raw: src.slice(0, end + trailing[0].length) };
      },
    },
  ],
});

const MAX_TYPESET_CACHE = 200;
const typesetCache = new Map<string, string | null>();

export function clearTypesetCache() {
  typesetCache.clear();
}

export function getTypesetCacheSize() {
  return typesetCache.size;
}

export function typeset(text: string, displayMode: boolean) {
  if (text.length > 8192) return null;
  const cacheKey = `${displayMode ? 1 : 0}:${text}`;
  if (typesetCache.has(cacheKey)) {
    const cached = typesetCache.get(cacheKey)!;
    // Refresh LRU recency
    typesetCache.delete(cacheKey);
    typesetCache.set(cacheKey, cached);
    return cached;
  }
  let rendered: string | null = null;
  try {
    rendered = katex.renderToString(text, {
      displayMode, trust: false, throwOnError: true, strict: 'ignore',
      maxExpand: 500, maxSize: 16,
    });
  } catch {
    rendered = null;
  }
  if (typesetCache.size >= MAX_TYPESET_CACHE) {
    const oldest = typesetCache.keys().next().value;
    if (oldest !== undefined) typesetCache.delete(oldest);
  }
  typesetCache.set(cacheKey, rendered);
  return rendered;
}
