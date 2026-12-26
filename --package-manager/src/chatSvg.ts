import type { TokenizerExtension } from 'marked';
import { registerSvgBlockActions, registerSvgDialogMeta } from './contextMenu.ts';

const MAX_SVG_BYTES = 48 * 1024;
const MAX_SVG_ELEMENTS = 500;
const MAX_SVG_FILTERS = 16;
const MAX_BLUR_STD_DEV = 64;
const MAX_TURBULENCE_OCTAVES = 8;

const ALLOWED_SVG_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'title', 'desc',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textpath',
  'lineargradient', 'radialgradient', 'stop', 'pattern', 'clippath', 'mask', 'marker',
  'filter', 'feblend', 'fecolormatrix', 'fecomponenttransfer', 'fecomposite',
  'feconvolvematrix', 'fediffuselighting', 'fedisplacementmap', 'fedistantlight',
  'fedropshadow', 'feflood', 'fefunca', 'fefuncb', 'fefuncg', 'fefuncr',
  'fegaussianblur', 'femerge', 'femergenode', 'femorphology', 'feoffset',
  'fepointlight', 'fespecularlighting', 'fespotlight', 'fetile', 'feturbulence',
  'switch',
]);

const ALLOWED_XMLNS = new Set([
  'http://www.w3.org/2000/svg',
  'http://www.w3.org/1999/xlink',
  'http://www.w3.org/xml/1998/namespace',
]);

const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  tab: '\t',
  newline: '\n',
  colon: ':',
  lpar: '(',
  rpar: ')',
};

function decodeXmlEntities(input: string): string {
  let out = input;
  // Two passes catch double-encoded entities without looping infinitely.
  for (let pass = 0; pass < 2; pass++) {
    const next = out.replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]{2,16}));?/g, (m, hex, dec, named) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
          try { return String.fromCodePoint(cp); } catch { return ''; }
        }
        return '';
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
          try { return String.fromCodePoint(cp); } catch { return ''; }
        }
        return '';
      }
      if (named) {
        const key = String(named).toLowerCase();
        if (key in NAMED_XML_ENTITIES) return NAMED_XML_ENTITIES[key];
      }
      return m;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

function decodeCssEscapes(input: string): string {
  return input.replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\r\n\f])/g, (_, hex, ch) => {
    if (hex) {
      const cp = Number.parseInt(hex, 16);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp); } catch { return ''; }
      }
      return '';
    }
    return ch ?? '';
  });
}

function isSafeAttributeValue(rawValue: string, attrLocal = ''): boolean {
  const decoded = decodeCssEscapes(decodeXmlEntities(rawValue));
  // Strip CSS comments and ASCII control chars so split tokens like `expr/**/ession(` are caught.
  const compact = decoded
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/[\u0000-\u001f\u007f]+/g, '');
  if (
    /(?:@import\b|expression\s*\(|javascript\s*:|vbscript\s*:|data\s*:|file\s*:|behavior\s*:|-moz-binding|image-set\s*\(|cross-fade\s*\(|(?<![a-z-])image\s*\()/i.test(compact)
  ) {
    return false;
  }
  if (attrLocal === 'style' && /(?:https?:|\/\/)/i.test(compact)) {
    return false;
  }
  const urlRe = /url\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(compact))) {
    const start = m.index + m[0].length;
    const closeIdx = compact.indexOf(')', start);
    if (closeIdx < 0) return false;
    const inner = compact.slice(start, closeIdx).trim().replace(/^["']|["']$/g, '').trim();
    if (!/^#[A-Za-z_][A-Za-z0-9_.:-]*$/.test(inner)) return false;
  }
  return true;
}

function validateSvgStrict(svg: string): boolean {
  if (!svg || svg.length > MAX_SVG_BYTES) return false;
  // Disallow processing instructions, DOCTYPE, ENTITY, CDATA, and null bytes.
  if (/[\u0000]|<\?|<!(?!-)/.test(svg)) return false;

  const len = svg.length;
  let i = 0;
  let elementCount = 0;
  let filterCount = 0;
  const stack: string[] = [];
  let rootSeen = false;

  while (i < len) {
    const lt = svg.indexOf('<', i);
    if (lt === -1) break;
    // Reject stray '>' or '<' inside text nodes? No, standard XML allows '>' in text, '<' starts markup.
    if (svg.startsWith('<!--', lt)) {
      const endComment = svg.indexOf('-->', lt + 4);
      if (endComment === -1) return false;
      if (svg.slice(lt + 4, endComment).includes('--')) return false;
      i = endComment + 3;
      continue;
    }

    if (svg[lt + 1] === '!' || svg[lt + 1] === '?') return false;

    // Closing tag </tag>
    if (svg[lt + 1] === '/') {
      const closeMatch = /^<\/\s*([A-Za-z_][\w.:-]*)\s*>/.exec(svg.slice(lt));
      if (!closeMatch) return false;
      const rawName = closeMatch[1];
      const colonIdx = rawName.indexOf(':');
      const prefix = colonIdx >= 0 ? rawName.slice(0, colonIdx).toLowerCase() : '';
      if (prefix && prefix !== 'svg') return false;
      const local = (colonIdx >= 0 ? rawName.slice(colonIdx + 1) : rawName).toLowerCase();
      if (!stack.length || stack[stack.length - 1] !== local) return false;
      stack.pop();
      i = lt + closeMatch[0].length;
      // Nothing except whitespace/comments may follow closing root </svg>
      if (stack.length === 0) {
        const trailing = svg.slice(i).replace(/<!--[\s\S]*?-->/g, '').trim();
        if (trailing.length > 0) return false;
      }
      continue;
    }

    // Opening or self-closing tag
    if (rootSeen && stack.length === 0) return false;
    const nameMatch = /^<([A-Za-z_][\w.:-]*)/.exec(svg.slice(lt));
    if (!nameMatch) return false;
    const rawTagName = nameMatch[1];
    const tagColon = rawTagName.indexOf(':');
    const tagPrefix = tagColon >= 0 ? rawTagName.slice(0, tagColon).toLowerCase() : '';
    if (tagPrefix && tagPrefix !== 'svg') return false;
    const localTag = (tagColon >= 0 ? rawTagName.slice(tagColon + 1) : rawTagName).toLowerCase();

    if (!rootSeen) {
      if (localTag !== 'svg') return false;
      rootSeen = true;
    }
    if (!ALLOWED_SVG_ELEMENTS.has(localTag)) return false;

    elementCount++;
    if (elementCount > MAX_SVG_ELEMENTS) return false;
    if (localTag === 'filter') {
      filterCount++;
      if (filterCount > MAX_SVG_FILTERS) return false;
    }

    let pos = lt + nameMatch[0].length;
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && /[\s]/.test(svg[pos])) pos++;
      if (pos >= len) return false;
      if (svg[pos] === '>') {
        pos++;
        break;
      }
      if (svg[pos] === '/' && svg[pos + 1] === '>') {
        selfClosing = true;
        pos += 2;
        break;
      }

      // Attribute name
      const attrStart = pos;
      while (pos < len && /[A-Za-z0-9_.:-]/.test(svg[pos])) pos++;
      if (pos === attrStart) return false;
      const rawAttrName = svg.slice(attrStart, pos);
      const attrLower = rawAttrName.toLowerCase();
      const attrColon = attrLower.indexOf(':');
      const attrLocal = attrColon >= 0 ? attrLower.slice(attrColon + 1) : attrLower;

      while (pos < len && /[\s]/.test(svg[pos])) pos++;
      if (svg[pos] !== '=') return false;
      pos++;
      while (pos < len && /[\s]/.test(svg[pos])) pos++;

      const quote = svg[pos];
      if (quote !== '"' && quote !== "'") return false;
      pos++;
      const valStart = pos;
      const valEnd = svg.indexOf(quote, valStart);
      if (valEnd === -1) return false;
      const rawVal = svg.slice(valStart, valEnd);
      pos = valEnd + 1;

      // Reject event handlers, base URI override, and active/external link attributes.
      if (attrLocal.startsWith('on')) return false;
      if (attrLower === 'xml:base' || attrLocal === 'base') return false;
      if (attrLocal === 'href' || attrLocal === 'src' || attrLocal === 'action' || attrLocal === 'formaction') {
        return false;
      }
      if (attrLower === 'xmlns' || attrLower.startsWith('xmlns:')) {
        const nsVal = decodeXmlEntities(rawVal).trim().toLowerCase();
        if (!ALLOWED_XMLNS.has(nsVal)) return false;
        continue;
      }
      if (!isSafeAttributeValue(rawVal, attrLocal)) return false;

      if (attrLocal === 'stddeviation') {
        const nums = rawVal.trim().split(/[\s,]+/).map(Number);
        if (nums.some(v => !Number.isFinite(v) || v < 0 || v > MAX_BLUR_STD_DEV)) return false;
      }
      if (attrLocal === 'numoctaves') {
        const oct = Number(rawVal.trim());
        if (!Number.isFinite(oct) || oct < 1 || oct > MAX_TURBULENCE_OCTAVES) return false;
      }
    }

    if (!selfClosing) stack.push(localTag);
    i = pos;
  }

  return rootSeen && stack.length === 0;
}

// Capture standalone diagrams before Markdown splits their text, styles or blank lines.
export const svgBlock: TokenizerExtension = {
  name: 'svgBlock',
  level: 'block',
  start: src => src.search(/(?<=\n) {0,3}(?:<svg(?=[\s>])|<\?xml\s)/),
  tokenizer(src) {
    if (!/^ {0,3}(?:<\?xml\s[^?]*\?>\s*)?<svg(?=[\s>])/.test(src)) return;
    let depth = 0;
    for (const tag of src.matchAll(/<svg(?=[\s>])[^<>]*>|<\/svg\s*>/g)) {
      if (tag[0].startsWith('</')) depth--;
      else if (!tag[0].endsWith('/>')) depth++;
      if (depth) continue;
      const end = tag.index + tag[0].length;
      if (!/^[ \t]*(?:\n|$)/.test(src.slice(end))) return;
      const raw = src.slice(0, end);
      return { type: 'code', raw, text: raw.trim(), lang: 'svg' };
    }
  },
};

export function svgImageUrl(source: string, language: string) {
  if (!['svg', 'xml', 'html', 'image/svg+xml', ''].includes(language)) return;
  const svg = source.trim().replace(/^<\?xml\s[^?]*\?>\s*/, '').replace(/^(?:<!--[\s\S]*?-->\s*)+/, '');
  if (!/^<svg(?=[\s>])/.test(svg) || !/<\/svg\s*>$/.test(svg)) return;

  // Fail-closed pure-TS XML/SVG allowlist validation (works identically in Node 22+ and WebView2).
  if (!validateSvgStrict(svg)) return;

  const xml = svg.replace(/^<svg(?![^>]*\sxmlns\s*=)/, '<svg xmlns="http://www.w3.org/2000/svg"');

  // Optional browser well-formedness double-check when DOMParser is available.
  if (typeof DOMParser === 'function') {
    try {
      const parsed = new DOMParser().parseFromString(xml, 'image/svg+xml');
      if (parsed.querySelector?.('parsererror')) return;
    } catch {
      return;
    }
  }

  try {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
  } catch {
    return; // Keep malformed Unicode in the original code block.
  }
}

function enlarge(image: HTMLImageElement, source = '') {
  const dialog = document.createElement('dialog');
  dialog.className = 'hudDialog svgDialog';
  dialog.setAttribute('aria-label', 'SVG 大图');
  const header = document.createElement('header');
  const title = document.createElement('h2');
  title.textContent = 'SVG 预览';
  const background = document.createElement('button');
  background.type = 'button';
  background.className = 'h-btn sm';
  background.textContent = '深色背景';
  background.onclick = () => {
    background.textContent = dialog.classList.toggle('dark') ? '浅色背景' : '深色背景';
  };
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'icon-btn bordered';
  close.title = '关闭 (Esc)';
  close.setAttribute('aria-label', '关闭');
  close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  close.onclick = () => dialog.close();
  header.append(title, background, close);
  dialog.append(header, image.cloneNode());
  registerSvgDialogMeta(dialog, {
    source,
    toggleBg: () => background.click(),
    isDark: () => dialog.classList.contains('dark'),
    close: () => dialog.close(),
  });
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

export function addSvgPreview(
  head: HTMLElement,
  pre: HTMLElement,
  url: string,
  source = '',
  block?: HTMLElement,
) {
  const hostBlock = block ?? (pre.parentElement as HTMLElement | null);
  const image = document.createElement('img');
  image.alt = 'AI 回复中的 SVG 图像';
  image.draggable = false;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'codeActBtn';
  toggle.textContent = '查看源码';
  const zoom = document.createElement('button');
  zoom.type = 'button';
  zoom.className = 'codeActBtn';
  zoom.textContent = '放大';
  zoom.setAttribute('aria-haspopup', 'dialog');
  zoom.onclick = () => enlarge(image, source);
  toggle.onclick = () => {
    pre.hidden = !pre.hidden;
    image.hidden = zoom.hidden = !pre.hidden;
    toggle.textContent = pre.hidden ? '查看源码' : '预览图像';
  };
  image.onerror = () => {
    if (hostBlock?.dataset) delete hostBlock.dataset.svgBlock;
    image.remove();
    toggle.remove();
    zoom.remove();
    pre.hidden = false;
    head.firstElementChild!.textContent = 'SVG · 无法预览';
  };
  if (hostBlock) {
    if (hostBlock.dataset) hostBlock.dataset.svgBlock = 'true';
    registerSvgBlockActions(hostBlock, {
      source,
      enlarge: () => enlarge(image, source),
      toggleView: () => toggle.click(),
      isSourceShown: () => !pre.hidden,
    });
  }
  pre.hidden = true;
  head.append(toggle, zoom);
  pre.before(image);
  image.src = url;
}
