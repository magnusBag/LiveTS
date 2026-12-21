import { capture, socket } from './setup';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { applyPatches, resolveTarget } from '../connector';

const ID = 'cmp-1';

function render(inner: string): HTMLElement {
  document.body.innerHTML = `<div data-livets-id="${ID}">${inner}</div>`;
  return document.querySelector<HTMLElement>(`[data-livets-id="${ID}"]`)!;
}

function root(): HTMLElement {
  return document.querySelector<HTMLElement>(`[data-livets-id="${ID}"]`)!;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

test('resolveTarget walks element children only; "" is the root', () => {
  const r = render('text<p>a</p><!-- c --><ul> <li>1</li> <li>2</li></ul>');
  assert.equal(resolveTarget(r, ''), r);
  assert.equal(resolveTarget(r, '0')?.tagName, 'P');
  assert.equal(resolveTarget(r, '1.1')?.textContent, '2');
  assert.equal(resolveTarget(r, '1.5'), null);
  assert.equal(resolveTarget(r, '3.0'), null);
});

test('"t" sets textContent', () => {
  render('<span>0</span>');
  applyPatches(ID, [['t', '0', '42']]);
  assert.equal(root().innerHTML, '<span>42</span>');
});

test('"t" on an unfocused textarea also updates its value', () => {
  render('<textarea>old</textarea>');
  const ta = root().querySelector('textarea')!;
  ta.value = 'old';
  applyPatches(ID, [['t', '0', 'new']]);
  assert.equal(ta.value, 'new');
});

test('"a" sets an attribute and syncs value/checked properties', () => {
  render('<input value="a"><input type="checkbox">');
  const [text, box] = Array.from(root().querySelectorAll('input'));
  applyPatches(ID, [
    ['a', '0', 'value', 'b'],
    ['a', '1', 'checked', ''],
    ['a', '', 'class', 'on']
  ]);
  assert.equal(text!.getAttribute('value'), 'b');
  assert.equal(text!.value, 'b');
  assert.equal(box!.checked, true);
  assert.equal(root().className, 'on');
});

test('"a" leaves a focused field the user edited alone', () => {
  render('<input value="server">');
  const input = root().querySelector('input')!;
  input.focus();
  input.value = 'user typing';
  applyPatches(ID, [['a', '0', 'value', 'server2']]);
  assert.equal(input.getAttribute('value'), 'server2');
  assert.equal(input.value, 'user typing');
});

test('"r" removes an attribute and unchecks a checkbox', () => {
  render('<input type="checkbox" checked disabled>');
  const box = root().querySelector('input')!;
  assert.equal(box.checked, true);
  applyPatches(ID, [
    ['r', '0', 'checked'],
    ['r', '0', 'disabled']
  ]);
  assert.equal(box.hasAttribute('checked'), false);
  assert.equal(box.hasAttribute('disabled'), false);
  assert.equal(box.checked, false);
});

test('"h" sets innerHTML', () => {
  render('<div><b>x</b></div>');
  applyPatches(ID, [['h', '0', '<i>1</i><i>2</i>']]);
  assert.equal(root().innerHTML, '<div><i>1</i><i>2</i></div>');
});

test('"e" replaces an element', () => {
  render('<p>a</p><p>b</p>');
  applyPatches(ID, [['e', '1', '<section>c</section>']]);
  assert.equal(root().innerHTML, '<p>a</p><section>c</section>');
});

test('"e" on the root swaps the root and later patches find the new one', () => {
  render('<span>0</span>');
  applyPatches(ID, [
    ['e', '', `<div data-livets-id="${ID}" class="new"><span>0</span></div>`],
    ['t', '0', '1']
  ]);
  assert.equal(root().className, 'new');
  assert.equal(root().innerHTML, '<span>1</span>');
});

test('"i" inserts so the html becomes child `index` (or appends past the end)', () => {
  render('<ul><li>a</li><li>c</li></ul>');
  applyPatches(ID, [
    ['i', '0', 1, '<li>b</li>'],
    ['i', '0', 3, '<li>d</li>'],
    ['i', '0', 0, '<li>_</li>']
  ]);
  assert.equal(
    root().querySelector('ul')!.innerHTML,
    '<li>_</li><li>a</li><li>b</li><li>c</li><li>d</li>'
  );
});

test('"x" removes an element', () => {
  render('<p>a</p><p>b</p><p>c</p>');
  applyPatches(ID, [['x', '1']]);
  assert.equal(root().innerHTML, '<p>a</p><p>c</p>');
});

test('"m" moves child `from` so it ends up at index `to`', () => {
  render('<ul><li>0</li><li>1</li><li>2</li><li>3</li></ul>');
  applyPatches(ID, [['m', '0', 0, 2]]);
  assert.equal(root().querySelector('ul')!.textContent, '1203');
  applyPatches(ID, [['m', '0', 3, 0]]);
  assert.equal(root().querySelector('ul')!.textContent, '3120');
});

test('patches apply in order, each path valid at its moment', () => {
  render('<ul><li>a</li><li>b</li></ul><span>0</span>');
  applyPatches(ID, [
    ['x', '0.0'],
    ['i', '0', 1, '<li>c</li>'],
    ['t', '0.0', 'B'],
    ['t', '1', '2']
  ]);
  assert.equal(root().innerHTML, '<ul><li>B</li><li>c</li></ul><span>2</span>');
});

test('unknown op or missing target is skipped with a warning; the rest still apply', () => {
  render('<span>0</span>');
  const warnings = capture('warn', () =>
    applyPatches(ID, [
      ['?', '0', 'x'],
      ['t', '9', 'nope'],
      ['t', '0', '1']
    ])
  );
  assert.equal(warnings.length, 2);
  assert.equal(root().innerHTML, '<span>1</span>');
});

test('a patch that throws is logged and does not stop the batch', () => {
  render('<ul><li>a</li></ul><span>0</span>');
  const errors = capture('error', () =>
    applyPatches(ID, [
      ['m', '0', 5, 0],
      ['t', '1', '1']
    ])
  );
  assert.equal(errors.length, 1);
  assert.equal(root().querySelector('span')!.textContent, '1');
});

test('patches for an unknown component are dropped with a warning', () => {
  render('<span>0</span>');
  const warnings = capture('warn', () => applyPatches('nope', [['t', '0', '1']]));
  assert.equal(warnings.length, 1);
  assert.equal(root().innerHTML, '<span>0</span>');
});

test('a short id prefix finds the component root', () => {
  document.body.innerHTML = '<div data-livets-id="abcdef123456"><span>0</span></div>';
  applyPatches('abcdef', [['t', '0', '1']]);
  assert.equal(document.querySelector('span')!.textContent, '1');
});

test('children of ts-update="ignore" are never patched; its own attributes are', () => {
  render('<div ts-update="ignore"><canvas></canvas><span>widget</span></div>');
  applyPatches(ID, [
    ['t', '0.1', 'clobbered'],
    ['h', '0', ''],
    ['x', '0.0'],
    ['a', '0.0', 'width', '9'],
    ['a', '0', 'class', 'chart']
  ]);
  const region = root().children[0]!;
  assert.equal(region.className, 'chart');
  assert.equal(region.innerHTML, '<canvas></canvas><span>widget</span>');
});

test('a ["p", id, patches] frame from the socket is applied', () => {
  render('<span>0</span>');
  const ws = socket();
  ws.open();
  ws.receive(['p', ID, [['t', '0', '7']]]);
  assert.equal(root().innerHTML, '<span>7</span>');
});
