import assert from 'node:assert/strict';
import test from 'node:test';
import { svgImageUrl } from '../src/chatSvg.ts';
import { chatMarkdown } from '../src/math.ts';
import { renderMarkdown } from '../src/markdown.ts';

const diagram = `<svg viewBox="0 0 120 60">
  <defs><linearGradient id="g"><stop stop-color="#fff"/></linearGradient></defs>

  <rect width="120" height="60" fill="url(#g)"/>
  <text x="4" y="30">中文 &amp; 100% $x_1$</text>
</svg>`;
const fence = (lang, source) => ['```' + lang, source, '```'].join('\n');

test('complete SVG in code fences has an isolated image URL with local references intact', () => {
  for (const lang of ['svg', 'xml', 'html', 'image/svg+xml', '']) {
    const url = svgImageUrl(diagram, lang);
    assert.match(url, /^data:image\/svg\+xml;charset=utf-8,/);
    const xml = decodeURIComponent(url.split(',')[1]);
    assert.equal(xml, diagram.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.equal(svgImageUrl('<?xml version="1.0"?>\n<!-- example -->\n' + xml, lang), url);
  }
});

test('standalone SVG is a single block between Markdown paragraphs, including blank lines and math-like text', () => {
  const tokens = chatMarkdown.lexer('图示\n' + diagram + '\n再看第二张\n' + diagram);
  assert.deepEqual(tokens.map(t => t.type), ['paragraph', 'code', 'paragraph', 'code']);
  assert.equal(tokens[1].lang, 'svg');
  assert.equal(tokens[1].text, diagram);
  assert.equal(tokens[3].text, diagram);
  const nested = '<svg>\n' + diagram + '\n</svg>';
  assert.equal(chatMarkdown.lexer(nested)[0].text, nested);
  assert.equal(chatMarkdown.lexer('`<svg></svg>`')[0].tokens[0].type, 'codespan');
});

test('unsupported, partial and active content stays source-only', () => {
  for (const snippet of [
    '<script>alert(1)</script>', '<foreignObject/>', '<g onload="run()"/>',
    '<image href="https://example.org/a"/>', '<use xlink:href="file:///a"/>',
    '<style>@import "a";</style>', '<path fill="url(https://example.org/a)"/>',
    '<?xml-stylesheet href="a"?>', '\ud800',
  ]) assert.equal(svgImageUrl('<svg>' + snippet + '</svg>', 'svg'), undefined);
  assert.equal(svgImageUrl(diagram, 'js'), undefined);
  for (const src of ['<svg>', '<div>' + diagram + '</div>', '<!DOCTYPE svg>' + diagram, 'not SVG']) {
    assert.equal(svgImageUrl(src, 'svg'), undefined);
  }
});

// Minimal DOM for the shared Markdown renderer, including the image error path.
function element(tag) {
  return {
    tag, children: [], hidden: false, setAttribute() {},
    get firstElementChild() { return this.children[0]; },
    append(...items) {
      for (const child of items) {
        if (typeof child !== 'string') child.parent = this;
        this.children.push(child);
      }
    },
    before(child) {
      child.parent = this.parent;
      this.parent.children.splice(this.parent.children.indexOf(this), 0, child);
    },
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
    cloneNode() { return Object.assign(element(tag), { src: this.src }); },
    showModal() { this.open = true; },
    close() { this.onclose(); },
  };
}

test('completed replies can toggle, enlarge and copy the original source, decode errors restore code', async t => {
  const body = element('body');
  let copied;
  const mocks = {
    document: { body, createElement: element },
    navigator: { clipboard: { writeText(text) { copied = text; } } },
    window: { setTimeout() {} },
  };
  for (const [key, value] of Object.entries(mocks)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    });
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const source = fence('SVG', diagram);
  const stream = renderMarkdown(source, false).children[0];
  assert.deepEqual(stream.children.map(c => c.tag), ['div', 'pre']);
  const block = renderMarkdown(source).children[0];
  const [head, image, pre] = block.children;
  assert.equal(image.tag, 'img');
  assert.equal(image.draggable, false);
  assert.equal(pre.hidden, true);
  const [label, toggle, zoom, copy] = head.children;
  toggle.onclick();
  assert.ok(image.hidden && zoom.hidden && !pre.hidden);
  await copy.onclick();
  assert.equal(copied, diagram);
  toggle.onclick();
  assert.ok(!image.hidden && !zoom.hidden && pre.hidden);
  zoom.onclick();
  const dialog = body.children[0];
  assert.ok(dialog.open);
  assert.equal(dialog.children[1].src, image.src);
  dialog.close();
  assert.equal(body.children.length, 0);
  image.onerror();
  assert.match(label.textContent, /无法预览/);
  assert.equal(pre.hidden, false);
  assert.deepEqual(block.children.map(c => c.tag), ['div', 'pre']);
  assert.equal(head.children.at(-1), copy);
});
