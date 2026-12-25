import type { Token } from 'marked';
import { addSvgPreview, svgImageUrl } from './chatSvg.ts';
import { copyButton } from './copyButton.ts';
import { hljs } from './highlight.ts';
import { chatMarkdown, typeset } from './math.ts';

export { copyButton };

export function safeExternalHref(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function codeBlock(source: string, hint: string, complete: boolean) {
  const block = document.createElement('section');
  block.className = 'codeBlock';
  const head = document.createElement('div');
  const language = hint.trim().split(/\s+/)[0].toLowerCase();
  const preview = complete && svgImageUrl(source, language);
  const label = document.createElement('span');
  label.textContent = preview ? 'SVG' : language.slice(0, 32) || '代码';
  head.append(label);
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = source;
  const syntax = preview || language === 'svg' ? 'xml' : language;
  if (complete && source.length <= 24000 && hljs.getLanguage(syntax)) {
    // Only the highlighter's escaped output is markup. The language hint and
    // all raw model content are inserted as text.
    code.innerHTML = hljs.highlight(source, { language: syntax }).value;
  }
  pre.append(code);
  block.append(head, pre);
  if (preview) addSvgPreview(head, pre, preview);
  if (complete) head.append(copyButton('复制代码', source, 'codeActBtn'));
  return block;
}

// Render a fixed set of Markdown nodes. Ordinary HTML and remote images stay text.
function appendTokens(parent: HTMLElement, tokens: Token[], complete: boolean) {
  for (const token of tokens) {
    switch (token.type) {
      case 'space':
      case 'def': break;
      case 'hr':
      case 'br': parent.append(document.createElement(token.type)); break;
      case 'formula':
      case 'code': {
        const fenced = token.type === 'code';
        if (fenced && token.lang?.trim().toLowerCase() !== 'math') {
          parent.append(codeBlock(token.text, token.lang ?? '', complete));
          break;
        }
        const display = fenced || ('display' in token && token.display);
        const html = typeset(token.text, display);
        if (html === null) {
          parent.append(fenced ? codeBlock(token.text, 'math', complete) : token.raw);
          break;
        }
        const math = document.createElement('span');
        math.className = display ? 'mathDisplay' : 'mathInline';
        // Only KaTeX output with untrusted commands disabled reaches innerHTML.
        math.innerHTML = html;
        parent.append(math);
        break;
      }
      case 'codespan': {
        const code = document.createElement('code');
        code.textContent = token.text;
        parent.append(code);
        break;
      }
      case 'table': {
        const wrapper = document.createElement('div');
        wrapper.className = 'tableScroll';
        const table = document.createElement('table');
        for (const row of [token.header, ...token.rows]) {
          const tr = document.createElement('tr');
          for (const cell of row) {
            const td = document.createElement(cell.header ? 'th' : 'td');
            td.style.textAlign = cell.align || 'left';
            appendTokens(td, cell.tokens, complete);
            tr.append(td);
          }
          table.append(tr);
        }
        wrapper.append(table);
        parent.append(wrapper);
        break;
      }
      case 'list': {
        const list = document.createElement(token.ordered ? 'ol' : 'ul');
        if (token.ordered) list.setAttribute('start', String(token.start));
        appendTokens(list, token.items, complete);
        parent.append(list);
        break;
      }
      case 'checkbox': {
        const box = document.createElement('span');
        box.className = token.checked ? 'mdCheck checked' : 'mdCheck';
        box.setAttribute('aria-hidden', 'true');
        if (token.checked) {
          box.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>';
        }
        parent.append(box);
        break;
      }
      case 'link': {
        const safeHref = safeExternalHref(token.href);
        if (safeHref) {
          const anchor = document.createElement('a');
          anchor.className = 'md-link';
          anchor.href = safeHref;
          anchor.target = '_blank';
          anchor.rel = 'noopener noreferrer';
          anchor.setAttribute('href', safeHref);
          anchor.setAttribute('target', '_blank');
          anchor.setAttribute('rel', 'noopener noreferrer');
          anchor.dataset.href = safeHref;
          anchor.title = safeHref;
          if ('tokens' in token && Array.isArray(token.tokens) && token.tokens.length) {
            appendTokens(anchor, token.tokens, complete);
          } else {
            anchor.textContent = token.text || safeHref;
          }
          parent.append(anchor);
        } else {
          const link = document.createElement('span');
          link.className = 'reference';
          link.textContent = token.text === token.href ? (token.href || '') : `${token.text} (${token.href})`;
          parent.append(link);
        }
        break;
      }
      case 'image': {
        const link = document.createElement('span');
        link.className = 'reference';
        link.textContent = token.text === token.href ? token.href : `${token.text} (${token.href})`;
        parent.append(link);
        break;
      }
      case 'paragraph':
      case 'list_item':
      case 'heading':
      case 'blockquote':
      case 'strong':
      case 'del':
      case 'em': {
        const tag = token.type === 'heading' ? 'h' + token.depth :
          token.type === 'paragraph' ? 'p' : token.type === 'list_item' ? 'li' : token.type;
        const child = document.createElement(tag);
        appendTokens(child, token.tokens, complete);
        parent.append(child);
        break;
      }
      case 'text':
        if (token.tokens) appendTokens(parent, token.tokens, complete);
        else parent.append(token.text);
        break;
      case 'escape': parent.append(token.text); break;
      default: parent.append(token.raw);
    }
  }
}

export interface StreamMarkdownState {
  root: HTMLDivElement;
  entries: { raw: string; nodes: ChildNode[] }[];
}

export function createStreamMarkdown(): StreamMarkdownState {
  const root = document.createElement('div');
  root.className = 'markdown';
  return { root, entries: [] };
}

export function updateStreamMarkdown(state: StreamMarkdownState, source: string): HTMLDivElement {
  if (source.length > 96000) {
    state.entries = [];
    state.root.classList?.add('plain');
    state.root.textContent = source;
    return state.root;
  }
  if (state.root.classList?.contains('plain')) {
    state.root.classList.remove('plain');
    state.root.replaceChildren();
    state.entries = [];
  }
  if (!('childNodes' in state.root) || typeof state.root.removeChild !== 'function') {
    const fresh = renderMarkdown(source, false);
    const kids = (fresh as unknown as { children?: Node[] }).children ?? [];
    state.root.replaceChildren(...kids);
    return state.root;
  }
  try {
    const tokens = chatMarkdown.lexer(source);
    let prefix = 0;
    const maxStable = Math.max(0, tokens.length - 1);
    while (
      prefix < state.entries.length
      && prefix < maxStable
      && state.entries[prefix].raw === tokens[prefix].raw
    ) {
      prefix++;
    }
    for (let i = state.entries.length - 1; i >= prefix; i--) {
      for (const node of state.entries[i].nodes) {
        if (node.parentNode === state.root) state.root.removeChild(node);
      }
    }
    state.entries.length = prefix;
    for (let i = prefix; i < tokens.length; i++) {
      const token = tokens[i];
      const before = state.root.childNodes.length;
      appendTokens(state.root, [token], false);
      const nodes: ChildNode[] = [];
      for (let j = before; j < state.root.childNodes.length; j++) {
        nodes.push(state.root.childNodes[j] as ChildNode);
      }
      state.entries.push({ raw: token.raw, nodes });
    }
    return state.root;
  } catch {
    state.entries = [];
    state.root.classList?.add('plain');
    state.root.textContent = source;
    return state.root;
  }
}

export function renderMarkdown(source: string, complete = true) {
  const body = document.createElement('div');
  body.className = 'markdown';
  try {
    if (source.length <= 96000) {
      appendTokens(body, chatMarkdown.lexer(source), complete);
      return body;
    }
  } catch {
    // Keep very large or malformed replies readable and copyable.
  }
  body.classList.add('plain');
  body.textContent = source;
  return body;
}
