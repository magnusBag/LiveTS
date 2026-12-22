/**
 * Composition: stateful LiveComponent children rendered with this.child(),
 * keyed identity, props down, callbacks up, slots, unmount, routing of
 * child-scoped events, persistence and server integration.
 * See docs/design/composition.md.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import {
  LiveView,
  LiveComponent,
  type LiveComponentClass,
  type ChildKey,
  type Slots
} from '../live-view';
import { Event } from '../decorators';
import { html } from '../utils';
import { MemoryStateStore } from '../state-store';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

interface Todo {
  id: string;
  text: string;
}

const unmounted: string[] = [];

interface ItemProps {
  todo: Todo;
  onRemove: (id: string) => void;
}

class Item extends LiveComponent<ItemProps> {
  mount() {
    this.setState({ clicks: 0 });
  }
  render() {
    return html`<li>
      <span>${this.props.todo.text}</span><b>${this.state.clicks}</b>
      <button ts-on:click="click">+</button><button ts-on:click.prevent="remove">x</button>
    </li>`;
  }
  unmount() {
    unmounted.push(this.props.todo.id);
  }
  @Event() click() {
    this.setState({ clicks: this.state.clicks + 1 });
  }
  @Event() remove() {
    this.props.onRemove(this.props.todo.id);
  }
  // test helpers
  get clicks(): number {
    return this.state.clicks;
  }
  tick(ms: number) {
    return this.setInterval(() => this.setState({ clicks: this.state.clicks + 1 }), ms);
  }
  go(path: string) {
    this.navigate(path);
  }
}

let lastList: List | undefined;

class List extends LiveView {
  mount() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastList = this;
    this.setState({
      todos: [
        { id: 'a', text: 'Alpha' },
        { id: 'b', text: 'Beta' }
      ] as Todo[],
      title: 'List'
    });
  }
  render() {
    return html`<div>
      <h1>${this.state.title}</h1>
      <ul>
        ${(this.state.todos as Todo[]).map(t =>
          this.child(Item, { id: t.id, todo: t, onRemove: id => this.removeTodo(id) })
        )}
      </ul>
    </div>`;
  }
  removeTodo(id: string) {
    this.setState({ todos: (this.state.todos as Todo[]).filter(t => t.id !== id) });
  }
  @Event() retitle() {
    this.setState({ title: this.state.title + '!' });
  }
  set(updates: Record<string, unknown>) {
    this.setState(updates);
  }
  kid(id: string): Item {
    return (this as any)._children.get(id).instance;
  }
  kids(): string[] {
    return [...(this as any)._children.keys()];
  }
}

async function mounted<T extends LiveView>(c: T): Promise<T> {
  await c._mount();
  return c;
}

// ----- rendering, identity, props -----

test('child() renders the child inline with scoped handlers and a key', async () => {
  const list = await mounted(new List());
  const out = list._render();
  assert.match(out, /<li data-livets-child="a" ts-key="a">/);
  assert.match(out, /ts-on:click="@a:click"/);
  assert.match(out, /ts-on:click\.prevent="@b:remove"/);
  // one diff root: only the parent has data-livets-id
  assert.equal(out.match(/data-livets-id=/g)?.length, 1);
  assert.deepEqual(list.kids(), ['a', 'b']);
});

test('child state survives parent re-renders; props are replaced', async () => {
  const list = await mounted(new List());
  list._render();
  const a = list.kid('a');
  await list.handleEvent('@a:click', {});
  await list.handleEvent('@a:click', {});
  list.set({
    todos: [
      { id: 'a', text: 'Alpha v2' },
      { id: 'b', text: 'Beta' }
    ]
  });
  const out = list._render();
  assert.equal(list.kid('a'), a, 'same instance');
  assert.equal(a.clicks, 2);
  assert.match(out, /Alpha v2<\/span><b>2<\/b>/);
});

test('events flow up through callback props; dropped children unmount', async () => {
  unmounted.length = 0;
  const list = await mounted(new List());
  list._render();
  const b = list.kid('b');
  const handle = b.tick(1000);
  assert.ok(handle);
  assert.deepEqual(list._resourceCounts(), { timers: 1, subscriptions: 0, presences: 0 });

  await list.handleEvent('@b:remove', {});
  assert.deepEqual(
    (list as any).state.todos.map((t: Todo) => t.id),
    ['a']
  );
  const out = list._render();
  await sleep(0);
  assert.doesNotMatch(out, /Beta/);
  assert.deepEqual(list.kids(), ['a']);
  assert.deepEqual(unmounted, ['b']);
  assert.equal(b.isMounted(), false);
  assert.deepEqual(list._resourceCounts(), { timers: 0, subscriptions: 0, presences: 0 });

  // Re-adding the id mounts a fresh instance
  list.set({
    todos: [
      { id: 'a', text: 'Alpha' },
      { id: 'b', text: 'Beta' }
    ]
  });
  list._render();
  assert.notEqual(list.kid('b'), b);
  assert.equal(list.kid('b').clicks, 0);
});

test('unmounting the parent unmounts every child', async () => {
  unmounted.length = 0;
  const list = await mounted(new List());
  list._render();
  await list._unmount();
  assert.deepEqual(unmounted.sort(), ['a', 'b']);
  assert.deepEqual(list.kids(), []);
});

test('child-scoped event names are resolved through the allowlist', async () => {
  const list = await mounted(new List());
  list._render();
  assert.equal(list.canHandleEvent('@a:click'), true);
  assert.equal(list.canHandleEvent('@a:mount'), false, 'lifecycle');
  assert.equal(list.canHandleEvent('@a:render'), false, 'lifecycle');
  assert.equal(list.canHandleEvent('@a:slot'), false, 'LiveComponent base method');
  assert.equal(list.canHandleEvent('@a:child'), false, 'LiveView base method');
  assert.equal(list.canHandleEvent('@a:tick'), false, 'not decorated');
  assert.equal(list.canHandleEvent('@zz:click'), false, 'unknown child');
  assert.equal(list.canHandleEvent('@a:@a:click'), false, 'nested scope');
  assert.equal(list.canHandleEvent('@:click'), false, 'empty path');
  assert.equal(list.canHandleEvent('@a'), false, 'no event');
  assert.equal(list.canHandleEvent('@' + 'a/'.repeat(600) + ':click'), false, 'too long');
  // parent handlers are unaffected
  assert.equal(list.canHandleEvent('retitle'), true);
  assert.equal(list.canHandleEvent('click'), false, "the child's handler is not the parent's");
});

// ----- errors that guide the author -----

class Plain extends LiveComponent {
  render() {
    return html`<p>plain</p>`;
  }
}

class AsyncMount extends LiveComponent {
  async mount() {
    this.setState({ x: 1 });
  }
  render() {
    return html`<p></p>`;
  }
}

class Scripted extends LiveView {
  build: (self: Scripted) => string = () => '';
  mount() {}
  render() {
    return this.build(this);
  }
  make<P extends object, S extends string>(
    C: LiveComponentClass<P, S>,
    props: P & ChildKey,
    slots?: Slots<S>
  ) {
    return this.child(C, props, slots);
  }
}

test('missing or duplicate ids, async mount and wrong classes throw', async () => {
  const s = await mounted(new Scripted());
  s.build = self => html`${self.make(Plain, { id: 'x' })}${self.make(Plain, { id: 'x' })}`;
  assert.throws(() => s._render(), /Duplicate child id "x"/);

  s.build = self => self.make(Plain, {} as never);
  assert.throws(() => s._render(), /needs a non-empty string or number `id`/);

  s.build = self => self.make(AsyncMount, { id: 1 });
  assert.throws(() => s._render(), /mount\(\) must be synchronous/);

  s.build = self => self.make(Scripted as never, { id: 1 });
  assert.throws(() => s._render(), /extends LiveComponent/);

  assert.throws(() => s.make(Plain, { id: 1 }), /only be called while render\(\) runs/);
  const server = new LiveTSServer({ app: new Hono(), port: nextPort });
  nextPort += 2;
  servers.push(server);
  assert.throws(
    () => server.registerComponent('/x', Plain as never),
    /LiveComponent: render it from a LiveView/
  );
});

test('the same id with another class remounts', async () => {
  class Other extends LiveComponent {
    render() {
      return html`<p>other</p>`;
    }
  }
  const s = await mounted(new Scripted());
  s.build = self => self.make(Plain, { id: 'k' });
  s._render();
  const first = (s as any)._children.get('k').instance;
  s.build = self => self.make(Other, { id: 'k' });
  assert.match(s._render(), /other/);
  await sleep(0);
  assert.equal(first.isMounted(), false);
});

test('ids are URI-encoded in paths and attributes', async () => {
  const s = await mounted(new Scripted());
  s.build = self =>
    html`<div>${self.make(Item, {
      id: `a/b:"c'`,
      todo: { id: 'q', text: 'q' },
      onRemove: () => {}
    })}</div>`;
  const out = s._render();
  assert.match(out, /data-livets-child="a%2Fb%3A%22c%27"/);
  assert.match(out, /ts-on:click="@a%2Fb%3A%22c%27:click"/);
  assert.equal(s.canHandleEvent('@a%2Fb%3A%22c%27:click'), true);
});

// ----- slots -----

class Card extends LiveComponent<{ title: string }, 'default' | 'footer'> {
  render() {
    return html`<section>
      <h2 ts-on:click="noop">${this.props.title}</h2>
      ${this.slot()}
      ${this.hasSlot('footer') ? html`<footer>${this.slot('footer')}</footer>` : html`<i>no footer</i>`}
    </section>`;
  }
  @Event() noop() {}
}

class Frame extends LiveComponent<object, 'default'> {
  render() {
    // forwards its default slot into a grandchild
    return html`<div class="frame">${this.child(Card, { id: 'inner', title: 'In' }, { default: this.slot() })}</div>`;
  }
}

test('default and named slots; slot handlers stay with the parent', async () => {
  const s = await mounted(new Scripted());
  s.build = self =>
    self.make(
      Card,
      { id: 'c', title: 'T' },
      {
        default: html`<button ts-on:click="save">Save</button>`,
        footer: '<b>escaped</b>'
      }
    );
  const out = s._render();
  assert.match(out, /<h2 ts-on:click="@c:noop">T<\/h2>/);
  assert.match(out, /<button ts-on:click="save">Save<\/button>/, 'slot handler is unscoped');
  assert.match(out, /<footer>&lt;b&gt;escaped&lt;\/b&gt;<\/footer>/);
  assert.doesNotMatch(out, /livets-slot/);

  s.build = self => self.make(Card, { id: 'c', title: 'T' });
  const bare = s._render();
  assert.match(bare, /<i>no footer<\/i>/);
  assert.doesNotMatch(bare, /livets-slot/);
});

test('nested children get full paths and forwarded slots keep their owner', async () => {
  const s = await mounted(new Scripted());
  s.build = self => self.make(Frame, { id: 'f' }, { default: html`<a ts-on:click="top">top</a>` });
  const out = s._render();
  assert.match(out, /data-livets-child="f\/inner"/);
  assert.match(out, /ts-on:click="@f\/inner:noop"/);
  assert.match(out, /<a ts-on:click="top">top<\/a>/);
  assert.equal(s.canHandleEvent('@f/inner:noop'), true);
});

test('slot content of a nested parent is scoped to that parent', async () => {
  class Outer extends LiveComponent {
    render() {
      return html`<div>${this.child(Card, { id: 'k', title: 't' }, { default: html`<a ts-on:click="noop">o</a>` })}</div>`;
    }
    @Event() noop() {}
  }
  const s = await mounted(new Scripted());
  s.build = self => self.make(Outer, { id: 'o' });
  const out = s._render();
  assert.match(out, /<a ts-on:click="@o:noop">o<\/a>/);
});

// ----- persistence -----

test('a persisted snapshot includes children and restores them', async () => {
  const list = await mounted(new List());
  list._render();
  await list.handleEvent('@a:click', {});
  const json = list._snapshotState();
  assert.match(json, /\$livetsTree/);

  const copy = await mounted(new List());
  copy._restoreState(json);
  copy._render();
  assert.equal(copy.kid('a').clicks, 1);
  assert.equal(copy.kid('b').clicks, 0);

  // Without children the format is unchanged
  const s = await mounted(new Scripted());
  s._render();
  assert.equal(s._snapshotState(), '{}');
});

// ----- server integration -----

const servers: LiveTSServer[] = [];
let nextPort = 45000 + Math.floor(Math.random() * 2000) * 2;

after(async () => {
  for (const s of servers) await s.close();
});

class PersistedList extends List {
  static persist = true;
}

async function joinedList(stateStore?: MemoryStateStore) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort, stateStore, secret: 'x'.repeat(32) });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', List);
  server.registerComponent('/p', PersistedList);
  const sent: Array<[string, unknown[]]> = [];
  (server as any).send = (connectionId: string, message: string) => {
    sent.push([connectionId, JSON.parse(message)]);
  };
  const res = await app.request(stateStore ? '/p' : '/');
  const page = await res.text();
  const id = /data-livets-id="([^"]+)"/.exec(page)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(page)![1]!;
  assert.equal(await server.handleJoin('c1', id, token), true);
  sent.length = 0;
  return { server, sent, id, page, list: lastList! };
}

test('a child event goes through the root queue and patches the root', async () => {
  const { server, sent, id, page } = await joinedList();
  assert.match(page, /ts-on:click="@a:click"/);
  await server.handleClientEvent('c1', id, '@a:click', {}, 1);
  const frame = sent.find(([, f]) => f[0] === 'p')![1];
  assert.equal(frame[1], id);
  assert.equal(frame[3], 1, 'ack ref on the patch');
  assert.match(JSON.stringify(frame[2]), /"1"/);

  // up: remove b, which unmounts it
  unmounted.length = 0;
  sent.length = 0;
  await server.handleClientEvent('c1', id, '@b:remove', {}, 2);
  await sleep(0);
  assert.deepEqual(unmounted, ['b']);
  assert.ok(sent.some(([, f]) => f[0] === 'p' && f[3] === 2));
});

test('child setState from a timer pushes a patch for the root; navigation bubbles', async () => {
  const { server, sent, id, list } = await joinedList();
  const a = list.kid('a');
  a.tick(10);
  await sleep(40);
  assert.ok(
    sent.some(([, f]) => f[0] === 'p' && f[1] === id),
    'server render pushed'
  );
  assert.ok(server.getStats().timers >= 1);

  sent.length = 0;
  a.go('/elsewhere');
  await sleep(10);
  assert.ok(sent.some(([, f]) => f[0] === 'n' && (f[1] as { to: string }).to === '/elsewhere'));
});

test('leaving the root unmounts its children', async () => {
  unmounted.length = 0;
  const { server, id } = await joinedList();
  assert.equal(await server.handleLeave('c1', id), true);
  assert.deepEqual(unmounted.sort(), ['a', 'b']);
  assert.equal(server.getStats().timers, 0);
});

test('children state is persisted with a persisted root', async () => {
  const store = new MemoryStateStore();
  const { server, id, list } = await joinedList(store);
  await server.handleClientEvent('c1', id, '@b:click', {}, 1);
  await sleep(10);
  const saved = await store.get('livets:state:' + id);
  assert.ok(saved);
  const tree = JSON.parse(saved);
  assert.equal(tree.children.b.clicks, 1);
  assert.equal(list.kid('b').clicks, 1);
});

// ----- type-level checks (type-checked, never run) -----

export function compositionTypeChecks(s: Scripted): void {
  // @ts-expect-error unknown slot name
  s.make(Card, { id: 1, title: 't' }, { header: 'x' });
  // @ts-expect-error missing required prop
  s.make(Card, { id: 1 });
  // @ts-expect-error id is required
  s.make(Card, { title: 't' });
  // @ts-expect-error callback has the wrong type
  s.make(Item, { id: 1, todo: { id: 'a', text: 'a' }, onRemove: (n: number) => n });
}
