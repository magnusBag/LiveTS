import { installFakeClock, socket } from './setup';
import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import '../connector';

const ID = 'cmp-1';
const ws = socket();

function render(inner: string): HTMLElement {
  document.body.innerHTML = `<div data-livets-id="${ID}">${inner}</div>`;
  return document.querySelector<HTMLElement>(`[data-livets-id="${ID}"]`)!;
}

function $(selector: string): HTMLElement {
  return document.querySelector<HTMLElement>(selector)!;
}

function click(el: Element): MouseEvent {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
  el.dispatchEvent(event);
  return event;
}

function type(el: HTMLInputElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Handler names of the "e" frames sent since the last reset. */
function sentHandlers(): unknown[] {
  return ws.framesOf('e').map(f => f[2]);
}

before(() => ws.open());

beforeEach(() => {
  document.body.innerHTML = '';
  ws.sent = [];
});

// ----- binding lookup -----

test('a click sends ["e", id, handler, value, checked, tag, ref]', () => {
  render('<button ts-on:click="increment">+</button>');
  click($('button'));
  const [frame] = ws.framesOf('e');
  assert.equal(frame![0], 'e');
  assert.equal(frame![1], ID);
  assert.equal(frame![2], 'increment');
  assert.equal(frame![3], '');
  assert.equal(frame![4], false);
  assert.equal(frame![5], 'button');
  assert.equal(typeof frame![6], 'number');
});

test('refs increment per event', () => {
  render('<button ts-on:click="inc">+</button>');
  click($('button'));
  click($('button'));
  const [a, b] = ws.framesOf('e');
  assert.equal((b![6] as number) - (a![6] as number), 1);
});

test('the closest ts-on:<type> binding from the target upwards is used', () => {
  render('<div ts-on:click="outer"><p><span id="t">x</span></p></div>');
  click($('#t'));
  assert.deepEqual(sentHandlers(), ['outer']);
});

test('a binding for another event type is skipped while looking upwards', () => {
  render('<form ts-on:click="outer"><input id="t" ts-on:input="typed"></form>');
  click($('#t'));
  assert.deepEqual(sentHandlers(), ['outer']);
});

test('the input value and checked state are sent', () => {
  render('<input id="t" ts-on:input="typed"><input type="checkbox" id="c" ts-on:change="toggled">');
  type($('#t') as HTMLInputElement, 'hello');
  const box = $('#c') as HTMLInputElement;
  box.checked = true;
  box.dispatchEvent(new Event('change', { bubbles: true }));
  const [typed, toggled] = ws.framesOf('e');
  assert.deepEqual(typed!.slice(2, 6), ['typed', 'hello', false, 'input']);
  assert.deepEqual(toggled!.slice(2, 6), ['toggled', 'on', true, 'input']);
});

test('nothing is sent outside a component, or for an empty handler, or without a binding', () => {
  document.body.innerHTML =
    '<button id="a" ts-on:click="orphan"></button>' +
    `<div data-livets-id="${ID}"><button id="b" ts-on:click=""></button><button id="c"></button></div>`;
  click($('#a'));
  click($('#b'));
  click($('#c'));
  assert.deepEqual(sentHandlers(), []);
});

test('the event goes to the component around the binding, not around the target', () => {
  document.body.innerHTML =
    '<div data-livets-id="outer"><div data-livets-id="inner"><button ts-on:click="go">x</button></div></div>';
  click($('button'));
  assert.equal(ws.framesOf('e')[0]![1], 'inner');
});

test('the triggering element gets ts-loading until the server acks the ref', () => {
  const root = render('<button ts-on:click="save">Save</button>');
  const button = $('button');
  click(button);
  assert.ok(button.classList.contains('ts-loading'));
  assert.equal(root.getAttribute('aria-busy'), 'true');
  ws.receive(['a', ID, ws.framesOf('e')[0]![6]]);
  assert.ok(!button.classList.contains('ts-loading'));
  assert.equal(root.hasAttribute('aria-busy'), false);
});

// ----- modifiers -----

test('without .prevent a click is not default-prevented; submit always is', () => {
  render(
    '<a href="/x" ts-on:click="open">x</a><form ts-on:submit="save"><button>s</button></form>'
  );
  assert.equal(click($('a')).defaultPrevented, false);
  const submit = new Event('submit', { bubbles: true, cancelable: true });
  $('form').dispatchEvent(submit);
  assert.equal(submit.defaultPrevented, true);
  assert.deepEqual(sentHandlers(), ['open', 'save']);
});

test('.prevent calls preventDefault', () => {
  render('<a href="/x" ts-on:click.prevent="open">x</a>');
  assert.equal(click($('a')).defaultPrevented, true);
  assert.deepEqual(sentHandlers(), ['open']);
});

test('.once fires once, then the binding is gone', () => {
  render('<button ts-on:click.once="claim">x</button>');
  click($('button'));
  click($('button'));
  assert.deepEqual(sentHandlers(), ['claim']);
  assert.equal($('button').hasAttribute('ts-on:click.once'), false);
});

test('.once removes only its own binding: a parent binding then takes over', () => {
  render('<div ts-on:click="outer"><button ts-on:click.once="inner">x</button></div>');
  click($('button'));
  click($('button'));
  assert.deepEqual(sentHandlers(), ['inner', 'outer']);
});

test('modifiers combine', () => {
  render('<a href="/x" ts-on:click.prevent.once="open">x</a>');
  assert.equal(click($('a')).defaultPrevented, true);
  click($('a'));
  assert.deepEqual(sentHandlers(), ['open']);
});

// `.stop` finding: the connector listens on `document`, and only the closest
// ts-on binding fires anyway. So .stop cannot keep an ancestor ts-on binding
// from firing (it never would), and ancestor element listeners have already
// run by the time the event reaches `document`. The only observable effect is
// that listeners on `window` (bubble phase) no longer see the event.

test('.stop: an ancestor ts-on binding never fires, with or without .stop', () => {
  render(
    '<div ts-on:click="outer">' +
      '<button id="plain" ts-on:click="inner">x</button>' +
      '<button id="stopped" ts-on:click.stop="inner">x</button>' +
      '</div>'
  );
  click($('#plain'));
  click($('#stopped'));
  assert.deepEqual(sentHandlers(), ['inner', 'inner']);
});

test('.stop: ancestor element listeners still run (they ran before document)', () => {
  render('<div id="parent"><button ts-on:click.stop="inner">x</button></div>');
  let parentSaw = 0;
  $('#parent').addEventListener('click', () => parentSaw++);
  click($('button'));
  assert.equal(parentSaw, 1);
  assert.deepEqual(sentHandlers(), ['inner']);
});

test('.stop: other document listeners still run; only window listeners are cut off', () => {
  render(
    '<button id="plain" ts-on:click="a">x</button><button id="stopped" ts-on:click.stop="b">x</button>'
  );
  const docSaw: string[] = [];
  const winSaw: string[] = [];
  const onDoc = (e: Event) => docSaw.push((e.target as Element).id);
  const onWin = (e: Event) => winSaw.push((e.target as Element).id);
  document.addEventListener('click', onDoc);
  window.addEventListener('click', onWin);
  try {
    click($('#plain'));
    click($('#stopped'));
  } finally {
    document.removeEventListener('click', onDoc);
    window.removeEventListener('click', onWin);
  }
  assert.deepEqual(docSaw, ['plain', 'stopped']);
  assert.deepEqual(winSaw, ['plain']);
});

// ----- ts-debounce / ts-throttle -----

let clock: ReturnType<typeof installFakeClock> | null = null;
afterEach(() => {
  clock?.uninstall();
  clock = null;
});

test('ts-debounce sends one event, with the latest value, after typing stops', () => {
  clock = installFakeClock();
  render('<input ts-on:input="search" ts-debounce="300">');
  const input = $('input') as HTMLInputElement;
  type(input, 'a');
  clock.tick(100);
  type(input, 'ab');
  clock.tick(299);
  assert.deepEqual(sentHandlers(), []);
  type(input, 'abc');
  clock.tick(299);
  assert.deepEqual(sentHandlers(), []);
  clock.tick(1);
  const frames = ws.framesOf('e');
  assert.equal(frames.length, 1);
  assert.equal(frames[0]![3], 'abc');
});

test('an empty ts-debounce means 300 ms', () => {
  clock = installFakeClock();
  render('<input ts-on:input="search" ts-debounce>');
  type($('input') as HTMLInputElement, 'x');
  clock.tick(299);
  assert.equal(ws.framesOf('e').length, 0);
  clock.tick(1);
  assert.equal(ws.framesOf('e').length, 1);
});

test('ts-debounce="0" still defers to a timer; invalid values send immediately', () => {
  clock = installFakeClock();
  render(
    '<input id="zero" ts-on:input="a" ts-debounce="0"><input id="bad" ts-on:input="b" ts-debounce="soon">'
  );
  type($('#zero') as HTMLInputElement, 'x');
  assert.equal(ws.framesOf('e').length, 0);
  clock.tick(0);
  type($('#bad') as HTMLInputElement, 'y');
  assert.deepEqual(sentHandlers(), ['a', 'b']);
});

test('ts-debounce only applies to input events', () => {
  clock = installFakeClock();
  render('<button ts-on:click="go" ts-debounce="300">x</button>');
  click($('button'));
  assert.deepEqual(sentHandlers(), ['go']);
});

test('ts-throttle: leading send, one trailing send per window', () => {
  clock = installFakeClock();
  render('<input ts-on:input="move" ts-throttle="100">');
  const input = $('input') as HTMLInputElement;
  type(input, '1'); // t=0: leading, sent now
  assert.equal(ws.framesOf('e').length, 1);
  clock.tick(30);
  type(input, '2');
  clock.tick(30);
  type(input, '3'); // t=60: still inside the window, trailing already scheduled
  assert.equal(ws.framesOf('e').length, 1);
  clock.tick(39);
  assert.equal(ws.framesOf('e').length, 1);
  clock.tick(1); // t=100: trailing send with the latest value
  assert.deepEqual(
    ws.framesOf('e').map(f => f[3]),
    ['1', '3']
  );
  clock.tick(150); // t=250: window over, next input is a leading send again
  type(input, '4');
  assert.deepEqual(
    ws.framesOf('e').map(f => f[3]),
    ['1', '3', '4']
  );
  assert.equal(clock.pending(), 0);
});

test('ts-throttle and ts-debounce state is per element', () => {
  clock = installFakeClock();
  render(
    '<input id="a" ts-on:input="a" ts-throttle="100"><input id="b" ts-on:input="b" ts-throttle="100">'
  );
  type($('#a') as HTMLInputElement, '1');
  type($('#b') as HTMLInputElement, '1');
  assert.deepEqual(sentHandlers(), ['a', 'b']);
});

test('ts-debounce wins over ts-throttle on the same element', () => {
  clock = installFakeClock();
  render('<input ts-on:input="x" ts-debounce="50" ts-throttle="100">');
  type($('input') as HTMLInputElement, '1');
  assert.equal(ws.framesOf('e').length, 0);
  clock.tick(50);
  assert.equal(ws.framesOf('e').length, 1);
});
