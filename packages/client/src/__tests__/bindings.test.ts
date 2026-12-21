import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bindingMatches,
  parseBinding,
  planDispatch,
  type Binding,
  type BindingHost,
  type EventLike
} from '../bindings';

interface FakeEl extends BindingHost {
  id: string;
  parentElement: FakeEl | null;
}

/** A tiny element tree: el('outer', {'ts-on:click': 'a'}, el('inner', ...)). */
function el(id: string, attrs: Record<string, string>, child?: FakeEl): FakeEl {
  const node: FakeEl = {
    id,
    attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
    parentElement: null
  };
  if (child) child.parentElement = node;
  return node;
}

function binding(attr: string): Binding {
  const parsed = parseBinding(attr, 'h');
  assert.ok(parsed, `${attr} parses`);
  return parsed[1];
}

const key = (k: string, mods: Partial<EventLike> = {}): EventLike => ({
  key: k,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods
});

const fired = (plan: { element: FakeEl; binding: Binding }[]) =>
  plan.map(p => `${p.element.id}:${p.binding.handler}`);

test('parseBinding splits type, key filters and system modifiers', () => {
  const [type, b] = parseBinding('ts-on:keydown.ctrl.shift.enter.prevent', 'save')!;
  assert.equal(type, 'keydown');
  assert.equal(b.handler, 'save');
  assert.deepEqual(b.keys, ['enter']);
  assert.deepEqual(b.system, ['ctrl', 'shift']);
  assert.ok(b.modifiers.has('prevent'));
  assert.equal(parseBinding('ts-on:click', 'x')![1].keys.length, 0);
  assert.equal(parseBinding('data-x', 'x'), null);
  assert.equal(parseBinding('ts-on:Click', 'x'), null);
});

test('named key filters and aliases', () => {
  const cases: [string, string][] = [
    ['enter', 'Enter'],
    ['escape', 'Escape'],
    ['esc', 'Escape'],
    ['space', ' '],
    ['tab', 'Tab'],
    ['up', 'ArrowUp'],
    ['down', 'ArrowDown'],
    ['left', 'ArrowLeft'],
    ['right', 'ArrowRight'],
    ['backspace', 'Backspace'],
    ['delete', 'Delete'],
    ['del', 'Delete'],
    ['f1', 'F1'],
    ['pageup', 'PageUp'],
    ['s', 's'],
    ['s', 'S'],
    ['1', '1']
  ];
  for (const [filter, k] of cases) {
    assert.ok(bindingMatches(binding(`ts-on:keydown.${filter}`), 'keydown', key(k)), filter);
  }
  assert.ok(!bindingMatches(binding('ts-on:keydown.enter'), 'keydown', key('a')));
  assert.ok(!bindingMatches(binding('ts-on:keyup.s'), 'keyup', key('d')));
  // several key filters: any of them
  const either = binding('ts-on:keydown.enter.tab');
  assert.ok(bindingMatches(either, 'keydown', key('Tab')));
  assert.ok(!bindingMatches(either, 'keydown', key('Escape')));
});

test('system modifiers must be held; extra ones are allowed unless .exact', () => {
  const ctrlEnter = binding('ts-on:keydown.ctrl.enter');
  assert.ok(!bindingMatches(ctrlEnter, 'keydown', key('Enter')));
  assert.ok(bindingMatches(ctrlEnter, 'keydown', key('Enter', { ctrlKey: true })));
  assert.ok(bindingMatches(ctrlEnter, 'keydown', key('Enter', { ctrlKey: true, shiftKey: true })));

  const exact = binding('ts-on:keydown.ctrl.enter.exact');
  assert.ok(bindingMatches(exact, 'keydown', key('Enter', { ctrlKey: true })));
  assert.ok(!bindingMatches(exact, 'keydown', key('Enter', { ctrlKey: true, shiftKey: true })));

  const bareExact = binding('ts-on:keydown.enter.exact');
  assert.ok(bindingMatches(bareExact, 'keydown', key('Enter')));
  assert.ok(!bindingMatches(bareExact, 'keydown', key('Enter', { metaKey: true })));

  // system modifiers work on mouse events too; key filters are ignored there
  assert.ok(!bindingMatches(binding('ts-on:click.shift'), 'click', { shiftKey: false }));
  assert.ok(bindingMatches(binding('ts-on:click.shift'), 'click', { shiftKey: true }));
  assert.ok(bindingMatches(binding('ts-on:click.enter'), 'click', {}));
});

test('several bindings for one event on one element all match independently', () => {
  const input = el('input', {
    'ts-on:keydown.enter': 'search',
    'ts-on:keydown.escape': 'clear',
    'ts-on:keydown': 'any'
  });
  assert.deepEqual(fired(planDispatch(input, 'keydown', key('Enter'))), [
    'input:search',
    'input:any'
  ]);
  assert.deepEqual(fired(planDispatch(input, 'keydown', key('Escape'))), [
    'input:clear',
    'input:any'
  ]);
  assert.deepEqual(fired(planDispatch(input, 'keydown', key('x'))), ['input:any']);
});

test('the closest element with a matching bubble binding wins', () => {
  const input = el('input', { 'ts-on:keydown.enter': 'search' });
  const form = el('form', { 'ts-on:keydown': 'formKey' }, input);
  void form;
  assert.deepEqual(fired(planDispatch(input, 'keydown', key('Enter'))), ['input:search']);
  // the input's filter doesn't match "a", so the outer binding gets it
  assert.deepEqual(fired(planDispatch(input, 'keydown', key('a'))), ['form:formKey']);
});

test('capture bindings fire outermost first, before the bubble binding', () => {
  const button = el('button', { 'ts-on:click': 'inc', 'ts-on:click.capture': 'btnCap' });
  const inner = el('inner', { 'ts-on:click.capture': 'innerCap' }, button);
  const outer = el('outer', { 'ts-on:click.capture': 'outerCap', 'ts-on:click': 'outer' }, inner);
  void outer;
  assert.deepEqual(fired(planDispatch(button, 'click', {})), [
    'outer:outerCap',
    'inner:innerCap',
    'button:btnCap',
    'button:inc'
  ]);
});

test('.stop ends the dispatch after its binding', () => {
  const button = el('button', { 'ts-on:click': 'inc' });
  const panel = el('panel', { 'ts-on:click.capture.stop': 'guard' }, button);
  const page = el('page', { 'ts-on:click.capture': 'track' }, panel);
  void page;
  assert.deepEqual(fired(planDispatch(button, 'click', {})), ['page:track', 'panel:guard']);

  // a filtered-out .stop binding does not stop anything
  const field = el('field', { 'ts-on:keydown': 'type' });
  el('box', { 'ts-on:keydown.capture.stop.escape': 'close' }, field);
  assert.deepEqual(fired(planDispatch(field, 'keydown', key('a'))), ['field:type']);
  assert.deepEqual(fired(planDispatch(field, 'keydown', key('Escape'))), ['box:close']);
});

test('targetOnly ignores ancestors (focus/blur)', () => {
  const input = el('input', {});
  el('wrapper', { 'ts-on:focus': 'wrap', 'ts-on:focus.capture': 'wrapCap' }, input);
  assert.deepEqual(fired(planDispatch(input, 'focus', {}, true)), []);
  assert.deepEqual(fired(planDispatch(null, 'focus', {}, true)), []);
});
