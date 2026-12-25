import type { Token } from 'marked';
import { addSvgPreview, svgImageUrl } from './chatSvg.ts';
import { copyButton } from './copyButton.ts';
import { chatMarkdown, typeset } from './math.ts';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

const languages = { bash, c, cpp, csharp, css, go, java, javascript, json, powershell, python, rust, sql, typescript, xml, yaml };
for (const [name, grammar] of Object.entries(languages)) hljs.registerLanguage(name, grammar);
hljs.registerAliases(['shell', 'zsh'], { languageName: 'bash' });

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
  if (complete) head.append(copyButton('复制代码', source));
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
      case 'checkbox': parent.append(token.checked ? '☑ ' : '☐ '); break;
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
