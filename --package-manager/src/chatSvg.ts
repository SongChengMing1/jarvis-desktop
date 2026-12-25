import type { TokenizerExtension } from 'marked';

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

  // Skip active content and obvious external references. The isolation boundary
  // is SVG image mode, not these checks. Never insert the XML into the HUD DOM
  // or expose it through links, frames, objects or a draggable image.
  if (/<!(?:DOCTYPE|ENTITY)|<\?|<(?:[\w.-]+:)?(?:script|foreignObject)\b|\son\w+\s*=|@import\b/i.test(svg)
    || /\bhref\s*=\s*["'](?!#)|\burl\((?!\s*["']?#)/i.test(svg)) return;
  const xml = svg.replace(/^<svg(?![^>]*\sxmlns\s*=)/, '<svg xmlns="http://www.w3.org/2000/svg"');
  try {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
  } catch {
    return; // Keep malformed Unicode in the original code block.
  }
}

function enlarge(image: HTMLImageElement) {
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
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

export function addSvgPreview(head: HTMLElement, pre: HTMLElement, url: string) {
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
  zoom.onclick = () => enlarge(image);
  toggle.onclick = () => {
    pre.hidden = !pre.hidden;
    image.hidden = zoom.hidden = !pre.hidden;
    toggle.textContent = pre.hidden ? '查看源码' : '预览图像';
  };
  image.onerror = () => {
    image.remove();
    toggle.remove();
    zoom.remove();
    pre.hidden = false;
    head.firstElementChild!.textContent = 'SVG · 无法预览';
  };
  pre.hidden = true;
  head.append(toggle, zoom);
  pre.before(image);
  image.src = url;
}
