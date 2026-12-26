import assert from 'node:assert/strict';
import test from 'node:test';
import { chatMarkdown, typeset } from '../src/math.ts';

function formulas(source) {
  const found = [];
  chatMarkdown.walkTokens(chatMarkdown.lexer(source), token => {
    if (token.type === 'formula') found.push([token.text, token.display]);
  });
  return found;
}

test('inline TeX survives Markdown escapes, emphasis, lists and tables', () => {
  assert.deepEqual(formulas(String.raw`- **$a_1 + b_2$**，再看 \(\sqrt{x}\)

| 变量 |
| --- |
| $\alpha_i$ |`), [['a_1 + b_2', false], ['\\sqrt{x}', false], ['\\alpha_i', false]]);
});

test('both display delimiters preserve multiline aligned equations', () => {
  const tex = String.raw`\begin{aligned}
f(x) &= x^2 \\
- f'(x) &= -2x
\end{aligned}`;
  for (const [start, end] of [['$$', '$$'], ['\\[', '\\]']]) {
    const input = ['公式如下', start, tex, end, '结束'].join('\n');
    assert.deepEqual(formulas(input), [[tex, true]]);
  }
  assert.match(typeset(tex, true), /class="katex-display"/);
  assert.match(typeset('\\frac{1}{2}', false), /class="mfrac"/);
});

test('unfinished streams, prices, escaped dollars and code are not formulas', () => {
  for (const source of ['$$x$', '结果 \\(x_1', '价格 $5 和 $10', '\\$x\\$', '`$x$`', '```js\n"$x$"\n```']) {
    assert.deepEqual(formulas(source), []);
  }
  assert.deepEqual(formulas('$$x$$'), [['x', true]]);
});

test('invalid TeX falls back, and untrusted commands cannot embed links or images', () => {
  assert.equal(typeset('\\frac{1}', false), null);
  assert.doesNotMatch(typeset('\\href{https://example.com}{x}', false) ?? '', /<a\b/);
  assert.doesNotMatch(typeset('\\href{javascript:alert(1)}{x}', false) ?? '', /<a\b/);
  assert.doesNotMatch(typeset('\\includegraphics{https://example.com}', false) ?? '', /<img\b/);
  assert.doesNotMatch(typeset('\\htmlClass{evil}{x}', false) ?? '', /class="evil"/);
  assert.doesNotMatch(typeset('\\htmlId{evil}{x}', false) ?? '', /id="evil"/);
  assert.doesNotMatch(typeset('\\htmlStyle{background:url(https://example.com)}{x}', false) ?? '', /style="[^"]*(?:background|url\()/);
});
