import { capture, socket } from './setup';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPatches,
  destroyHooksIn,
  hooks,
  mountHooksIn,
  MAX_HOOK_FRAME_BYTES
} from '../connector';
import type { HookContext } from '../connector';

const ID = 'cmp-1';
const ws = socket();
let log: string[] = [];
let contexts: HookContext[] = [];

hooks.Probe = {
  mounted(this: HookContext) {
    contexts.push(this);
    log.push(`mounted:${this.el.id}`);
  },
  updated(this: HookContext) {
    log.push(`updated:${this.el.id}`);
  },
  destroyed(this: HookContext) {
    log.push(`destroyed:${this.el.id}`);
  }
};

function render(inner: string): HTMLElement {
  document.body.innerHTML = `<div data-livets-id="${ID}">${inner}</div>`;
  const root = document.querySelector<HTMLElement>(`[data-livets-id="${ID}"]`)!;
  mountHooksIn(root);
  return root;
}

const flushMicrotasks = () => new Promise<void>(resolve => queueMicrotask(resolve));

beforeEach(() => {
  destroyHooksIn(document.body);
  document.body.innerHTML = '';
  log = [];
  contexts = [];
  ws.sent = [];
});

test('mounted runs once per element, with el and componentId on `this`', () => {
  const root = render('<div id="h" ts-hook="Probe"></div>');
  mountHooksIn(root);
  assert.deepEqual(log, ['mounted:h']);
  assert.equal(contexts[0]!.el.id, 'h');
  assert.equal(contexts[0]!.componentId, ID);
});

test('a hook registered after the element is on the page mounts on the next scan', async () => {
  document.body.innerHTML = `<div data-livets-id="${ID}"><div id="late" ts-hook="Late"></div></div>`;
  const seen: string[] = [];
  hooks.Late = {
    mounted(this: HookContext) {
      seen.push(this.el.id);
    }
  };
  assert.deepEqual(seen, []);
  await flushMicrotasks();
  assert.deepEqual(seen, ['late']);
});

test('updated runs when a patch touches the hooked element or its subtree', () => {
  render('<div id="h" ts-hook="Probe"><span>0</span></div><p>other</p>');
  log = [];
  applyPatches(ID, [['t', '0.0', '1']]);
  assert.deepEqual(log, ['updated:h']);
  log = [];
  applyPatches(ID, [['a', '0', 'class', 'x']]);
  assert.deepEqual(log, ['updated:h']);
  log = [];
  applyPatches(ID, [['t', '1', 'unrelated']]);
  assert.deepEqual(log, []);
});

test('updated runs once per batch, however many patches touch the element', () => {
  render('<div id="h" ts-hook="Probe"><span>0</span><span>0</span></div>');
  log = [];
  applyPatches(ID, [
    ['t', '0.0', '1'],
    ['t', '0.1', '1']
  ]);
  assert.deepEqual(log, ['updated:h']);
});

test('destroyed runs when a patch removes the element', () => {
  render('<div id="h" ts-hook="Probe"></div>');
  log = [];
  applyPatches(ID, [['x', '0']]);
  assert.deepEqual(log, ['destroyed:h']);
});

test('an inserted hooked element is mounted, not updated', () => {
  render('<ul></ul>');
  applyPatches(ID, [['i', '0', 0, '<li id="n" ts-hook="Probe"></li>']]);
  assert.deepEqual(log, ['mounted:n']);
});

test('replacing a hooked element: destroyed (old), then mounted (new)', () => {
  render('<div id="old" ts-hook="Probe"></div>');
  log = [];
  applyPatches(ID, [['e', '0', '<div id="new" ts-hook="Probe"></div>']]);
  assert.deepEqual(log, ['destroyed:old', 'mounted:new']);
});

test('changing ts-hook to another name destroys the old instance', () => {
  render('<div id="h" ts-hook="Probe"></div>');
  log = [];
  applyPatches(ID, [['a', '0', 'ts-hook', 'Missing']]);
  assert.deepEqual(log, ['destroyed:h']);
});

test('destroyHooksIn destroys hooks inside a removed component root', () => {
  const root = render('<div id="a" ts-hook="Probe"></div><div id="b" ts-hook="Probe"></div>');
  log = [];
  destroyHooksIn(root);
  assert.deepEqual(log.sort(), ['destroyed:a', 'destroyed:b']);
});

test('a throwing callback is logged and does not break patching', () => {
  hooks.Boom = {
    updated() {
      throw new Error('boom');
    }
  };
  render('<div ts-hook="Boom"><span>0</span></div>');
  const errors = capture('error', () => applyPatches(ID, [['t', '0.0', '1']]));
  assert.equal(errors.length, 1);
  assert.equal(document.querySelector('span')!.textContent, '1');
});

test('pushEvent queues while disconnected and flushes after the join', () => {
  render('<div id="h" ts-hook="Probe"></div>');
  contexts[0]!.pushEvent('early', { n: 1 });
  assert.deepEqual(ws.sent, []);
  ws.open();
  const frames = ws.frames();
  const join = frames.findIndex(f => f[0] === 'j');
  const hook = frames.findIndex(f => f[0] === 'h');
  assert.ok(join >= 0 && hook > join, 'join is sent before the queued hook frame');
  assert.deepEqual(frames[hook], ['h', ID, 'early', { n: 1 }]);

  ws.sent = [];
  contexts[0]!.pushEvent('now');
  assert.deepEqual(ws.frames(), [['h', ID, 'now', {}]]);
});

test('pushEvent drops oversized payloads and empty names', () => {
  render('<div id="h" ts-hook="Probe"></div>');
  const errors = capture('error', () => {
    contexts[0]!.pushEvent('big', 'x'.repeat(MAX_HOOK_FRAME_BYTES));
    contexts[0]!.pushEvent('');
  });
  assert.equal(errors.length, 2);
  assert.equal(ws.framesOf('h').length, 0);
});

test('handleEvent receives server pushes for its component until unsubscribed', () => {
  render('<div id="h" ts-hook="Probe"></div>');
  const got: unknown[] = [];
  const off = contexts[0]!.handleEvent('points', payload => got.push(payload));
  ws.receive(['h', ID, 'points', [1, 2]]);
  ws.receive(['h', 'other-component', 'points', [3]]);
  ws.receive(['h', ID, 'other-event', [4]]);
  off();
  ws.receive(['h', ID, 'points', [5]]);
  assert.deepEqual(got, [[1, 2]]);
});
