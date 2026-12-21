import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { html, raw, escapeHtml, isSafeHtml, SafeHtml, classNames } from '../utils';

const s = (value: unknown): string => String(value);

describe('escapeHtml', () => {
  test('escapes all five special characters', () => {
    assert.equal(
      escapeHtml(`<a href="x" title='y'>&</a>`),
      '&lt;a href=&quot;x&quot; title=&#039;y&#039;&gt;&amp;&lt;/a&gt;'
    );
  });

  test('accepts non-strings safely', () => {
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(undefined), '');
    assert.equal(escapeHtml(0), '0');
    assert.equal(escapeHtml(42), '42');
    assert.equal(escapeHtml(false), 'false');
    assert.equal(escapeHtml({ toString: () => '<b>' }), '&lt;b&gt;');
  });
});

describe('html', () => {
  test('escapes interpolated strings', () => {
    assert.equal(
      s(html`<p>${'<script>alert(1)</script>'}</p>`),
      '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>'
    );
  });

  test('escapes quotes in attribute context', () => {
    const evil = `" onmouseover="alert(1)`;
    const single = `' onclick='x`;
    assert.equal(
      s(html`<div title="${evil}" data-x='${single}'></div>`),
      `<div title="&quot; onmouseover=&quot;alert(1)" data-x='&#039; onclick=&#039;x'></div>`
    );
  });

  test('renders numbers, including 0', () => {
    assert.equal(s(html`${0}|${1.5}|${-3}`), '0|1.5|-3');
  });

  test('null, undefined, false and true render as empty', () => {
    assert.equal(s(html`[${null}][${undefined}][${false}][${true}]`), '[][][][]');
  });

  test('cond && html`` pattern', () => {
    const show = (cond: boolean) => s(html`<div>${cond && html`<b>yes</b>`}</div>`);
    assert.equal(show(true), '<div><b>yes</b></div>');
    assert.equal(show(false), '<div></div>');
  });

  test('nested templates are not re-escaped', () => {
    const inner = html`<span>${'<x>'}</span>`;
    assert.equal(s(html`<div>${inner}</div>`), '<div><span>&lt;x&gt;</span></div>');
  });

  test('arrays of templates are joined without commas', () => {
    const items = ['a', '<b>', 'c'];
    assert.equal(
      s(html`<ul>${items.map(i => html`<li>${i}</li>`)}</ul>`),
      '<ul><li>a</li><li>&lt;b&gt;</li><li>c</li></ul>'
    );
  });

  test('arrays are flattened recursively and items follow the same rules', () => {
    assert.equal(
      s(html`${['<', [html`<i></i>`, [0, null, false, raw('<br>')]]]}`),
      '&lt;<i></i>0<br>'
    );
    assert.equal(s(html`${[]}`), '');
  });

  test('objects are stringified and escaped', () => {
    assert.equal(s(html`${{ toString: () => '<o>' }}`), '&lt;o&gt;');
  });

  test('result is marked safe', () => {
    const out = html`<p></p>`;
    assert.ok(isSafeHtml(out));
    assert.ok(out instanceof SafeHtml);
    assert.ok(!isSafeHtml('<p></p>'));
  });
});

describe('raw', () => {
  test('raw() is not escaped', () => {
    assert.equal(s(html`<div>${raw('<b>bold</b>')}</div>`), '<div><b>bold</b></div>');
  });

  test('raw() of nullish is empty, of SafeHtml is identity', () => {
    assert.equal(s(raw(null)), '');
    const h = html`<i></i>`;
    assert.equal(raw(h), h);
  });
});

describe('string compatibility (how LiveView/_render and server.ts consume render())', () => {
  const out = html`<div class="a">${'x'}</div>`;

  test('String.prototype.replace works and returns a primitive', () => {
    const replaced = out.replace(/^<div/, '<div data-livets-id="c1"');
    assert.equal(typeof replaced, 'string');
    assert.equal(replaced, '<div data-livets-id="c1" class="a">x</div>');
    // replace with a function callback
    const withSel = out.replace(
      /<([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*?)>/g,
      (_m, tag, attrs) => `<${tag} data-ts-sel="h.0"${attrs}>`
    );
    assert.equal(withSel, '<div data-ts-sel="h.0" class="a">x</div>');
  });

  test('template literal and + concatenation produce primitive strings', () => {
    const wrapped = `<body>${out}</body>`;
    assert.equal(typeof wrapped, 'string');
    assert.equal(wrapped, '<body><div class="a">x</div></body>');
    assert.equal('' + out, '<div class="a">x</div>');
  });

  test('string methods, length and JSON.stringify behave like a string', () => {
    assert.equal(out.length, '<div class="a">x</div>'.length);
    assert.ok(out.includes('class="a"'));
    assert.ok(out.startsWith('<div'));
    assert.equal(JSON.stringify({ h: out }), JSON.stringify({ h: '<div class="a">x</div>' }));
    assert.equal(String(out), '<div class="a">x</div>');
  });
});

describe('classNames', () => {
  test('object form (backward compatible)', () => {
    assert.equal(classNames({ a: true, b: false, c: true }), 'a c');
  });

  test('strings, arrays and falsy values', () => {
    assert.equal(
      classNames(
        'btn',
        { active: true, off: false },
        [false && 'x', 'lg', ['nested']],
        null,
        undefined,
        ''
      ),
      'btn active lg nested'
    );
  });
});
