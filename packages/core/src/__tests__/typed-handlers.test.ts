import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import { html, HandlerRef } from '../utils';
import type { LiveEvent } from '../types';

interface State {
  count: number;
  step: number;
}

class Counter extends LiveView<State> {
  mount() {
    this.setState({ count: 0, step: 1 });
  }
  render() {
    return html`<div>
      <button ts-on:click=${this.handler('increment')}>+</button>
      <input ts-on:input.prevent="${this.handler('setStep')}" />
      <a ts-on:click='${this.handler('reset')}'>reset</a>
    </div>`;
  }
  @Event() increment() {
    this.setState({ count: this.state.count + this.state.step });
  }
  @Event() setStep(event: LiveEvent) {
    this.setState({ step: Number(event.target.value) });
  }
  @Event('reset-counter') reset() {
    this.setState({ count: 0 });
  }
  undecorated() {}
  count() {
    return this.state.count;
  }
}

const event = (value = ''): LiveEvent => ({
  type: 'x',
  target: { tagName: 'button', value, checked: false, dataset: {} }
});

test('this.handler renders the same ts-on attribute HTML as a string attribute', async () => {
  const c = new Counter();
  await c._mount();
  const out = c._render();
  assert.match(out, /<button ts-on:click="increment">/);
  assert.match(out, /<input ts-on:input\.prevent="setStep" \/>/);
  // aliased handlers render their client-facing name
  assert.match(out, /<a ts-on:click='reset-counter'>/);
});

test('handlers bound with this.handler are invoked by the rendered name', async () => {
  const c = new Counter();
  await c._mount();
  await c.handleEvent('setStep', event('5'));
  await c.handleEvent('increment', event());
  assert.equal(c.count(), 5);
  await c.handleEvent('reset-counter', event());
  assert.equal(c.count(), 0);
});

test('this.handler on a method without @Event throws with the fix and the valid handlers', () => {
  const c = new Counter();
  assert.throws(
    () => c.handler('undecorated'),
    (error: Error) =>
      /Counter\.undecorated is not an event handler; mark it with @Event\(\)/.test(error.message) &&
      /Event handlers on Counter: increment, reset, setStep\./.test(error.message)
  );
});

test('this.handler refuses unknown, LiveView and underscore names at runtime too', () => {
  const c = new Counter() as unknown as { handler(name: string): HandlerRef };
  assert.throws(() => c.handler('incremnt'), /Counter has no method 'incremnt'/);
  assert.throws(() => c.handler('render'), /'render' cannot be an event handler/);
  assert.throws(() => c.handler('_render'), /'_render' cannot be an event handler/);
  assert.throws(() => c.handler('handleEvent'), /'handleEvent' cannot be an event handler/);
});

test('deprecated static events and this.on() handlers can be referenced too', async () => {
  class Legacy extends LiveView {
    static events = ['viaStatic'];
    mount() {
      this.on('viaOn', () => {});
    }
    render() {
      return html`<p ts-on:click=${this.handler('viaStatic')} ts-on:change=${this.handler('viaOn')}></p>`;
    }
    viaStatic() {}
    viaOn() {}
  }
  const c = new Legacy();
  await c._mount();
  assert.match(c._render(), /<p ts-on:click="viaStatic" ts-on:change="viaOn"/);
});

test('a HandlerRef outside an attribute position renders the bare escaped name', () => {
  const ref = new HandlerRef('a"b');
  assert.equal(String(html`<p>${ref}</p>`), '<p>a&quot;b</p>');
  assert.equal(String(html`<p x=${ref}></p>`), '<p x="a&quot;b"></p>');
  assert.equal(`${ref}`, 'a"b');
});
