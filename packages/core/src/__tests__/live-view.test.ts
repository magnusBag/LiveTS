import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveView } from '../live-view';
import { Event } from '../decorators';

class Probe extends LiveView {
  calls: string[] = [];
  updatedCalls = 0;
  async mount() {
    this.setState({ count: 0 });
    this.on('viaOn', () => {
      this.calls.push('viaOn');
    });
  }
  render() {
    return `<div>${this.state.count}</div>`;
  }
  updated() {
    this.updatedCalls++;
  }
  @Event()
  increment() {
    this.calls.push('increment');
  }
  @Event('alias')
  aliased() {
    this.calls.push('aliased');
  }
  notAnEvent() {
    this.calls.push('notAnEvent');
  }
  exposeState() {
    return this.state;
  }
}

class StaticList extends LiveView {
  static events = ['go', 'setState', '_mount'];
  calls: string[] = [];
  mount() {}
  render() {
    return '<span>x</span>';
  }
  go() {
    this.calls.push('go');
  }
}

test('decorated, aliased and on() handlers are allowed', async () => {
  const c = new Probe();
  await c._mount();
  await c.handleEvent('increment', {});
  await c.handleEvent('alias', {});
  await c.handleEvent('viaOn', {});
  assert.deepEqual(c.calls, ['increment', 'aliased', 'viaOn']);
  // the aliased method is only reachable by its alias
  await c.handleEvent('aliased', {});
  assert.deepEqual(c.calls, ['increment', 'aliased', 'viaOn']);
});

test('allowlist rejects internal, lifecycle, base-class and undeclared methods', async () => {
  const c = new Probe();
  await c._mount();
  const forbidden = [
    '_unmount',
    '_mount',
    '_render',
    'setState',
    'mount',
    'render',
    'updated',
    'unmount',
    'constructor',
    'handleEvent',
    'subscribe',
    'broadcast',
    'getProps',
    'toString',
    '__proto__',
    'hasOwnProperty',
    'notAnEvent',
    'exposeState',
    'calls',
    ''
  ];
  for (const name of forbidden) {
    assert.equal(c.canHandleEvent(name), false, name);
    await c.handleEvent(name, {});
  }
  assert.equal(c.isMounted(), true, '_unmount must not have run');
  assert.deepEqual(c.calls, []);
  assert.equal(c.canHandleEvent(42 as any), false);
});

test('static events list works but still refuses reserved names', async () => {
  const c = new StaticList();
  await c._mount();
  assert.equal(c.canHandleEvent('go'), true);
  assert.equal(c.canHandleEvent('setState'), false);
  assert.equal(c.canHandleEvent('_mount'), false);
  await c.handleEvent('go', {});
  assert.deepEqual(c.calls, ['go']);
});

test('@Event refuses underscore names and static methods', () => {
  assert.throws(() => Event()({}, '_secret', {} as PropertyDescriptor));
  assert.throws(() => Event('_x')({}, 'ok', {} as PropertyDescriptor));
  // A plain function stands in for a class constructor (static method target)
  // eslint-disable-next-line prefer-arrow-callback
  assert.throws(() => Event()(function () {}, 'staticMethod', {} as PropertyDescriptor));
});

test('@Event supports standard (TC39) decorator calling convention', async () => {
  class Tc39 extends LiveView {
    hits = 0;
    mount() {}
    render() {
      return '<p></p>';
    }
    bump() {
      this.hits++;
    }
  }
  const initializers: Array<(this: any) => void> = [];
  Event()(Tc39.prototype.bump, {
    kind: 'method',
    name: 'bump',
    static: false,
    private: false,
    addInitializer: (fn: any) => initializers.push(fn)
  });
  const c = new Tc39();
  initializers.forEach(fn => fn.call(c));
  await c._mount();
  await c.handleEvent('bump', {});
  assert.equal(c.hits, 1);
});

test('component id is server generated, never taken from props', () => {
  const c = new Probe({ id: 'evil"><script>alert(1)</script>' });
  assert.match(c.getComponentId(), /^[0-9a-f-]{36}$/);
});

test('rendered root carries escaped id and join token', async () => {
  const c = new Probe();
  c._setJoinToken('tok"<en');
  await c._mount();
  const html = c._render();
  assert.ok(html.includes(`data-livets-id="${c.getComponentId()}"`));
  assert.ok(html.includes('data-livets-token="tok&quot;&lt;en"'));
});

test('root without a leading tag is wrapped in a display:contents div', async () => {
  class Text extends LiveView {
    mount() {}
    render() {
      return 'just text';
    }
  }
  const c = new Text();
  await c._mount();
  assert.equal(
    c._render(),
    `<div data-livets-id="${c.getComponentId()}" data-livets-root style="display:contents">just text</div>`
  );
});

test('setState before mount does not call updated()', async () => {
  const c = new Probe();
  await c._mount(); // mount() calls setState while not yet mounted
  assert.equal(c.updatedCalls, 0);
  await c.handleEvent('viaOn', {});
  (c as any).setState({ count: 1 });
  assert.equal(c.updatedCalls, 1);
});
