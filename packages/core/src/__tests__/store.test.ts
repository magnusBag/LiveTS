/**
 * Shared stores: scopes (session, user, global), re-rendering of every
 * component that uses a store, persistence and recovery, idle cleanup, and
 * several nodes sharing one pub/sub adapter (last writer wins).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import { InMemoryPubSub } from '../pubsub';
import { MemoryStateStore } from '../state-store';
import { decodeJoinToken } from '../join-token';
import { defineStore, type StoreHandle } from '../store';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const tick = () => sleep(5);

const cart = defineStore('cart', {
  scope: 'session',
  initial: { items: [] as string[] },
  actions: {
    add(state, sku: string) {
      return { items: [...state.items, sku] };
    },
    clear() {
      return { items: [] };
    },
    same(state) {
      return state;
    },
    broken(): { items: string[] } {
      throw new Error('boom');
    },
    mutate(state) {
      (state.items as string[]).push('x');
      return state;
    },
    notJson() {
      return { items: [], n: BigInt(1) } as unknown as { items: string[] };
    }
  }
});

const counter = defineStore('counter', {
  scope: 'global',
  initial: 0,
  actions: {
    inc: (n: number) => n + 1,
    by: (n: number, k: number) => n + k
  }
});

const prefs = defineStore('prefs', {
  scope: 'user',
  initial: { theme: 'light' },
  actions: { setTheme: (_state, theme: string) => ({ theme }) }
});

/** Last HTML each component rendered, by component id. */
const lastRender = new Map<string, string>();
const instances = new Map<string, LiveView>();

class CartView extends LiveView {
  cart!: StoreHandle<typeof cart>;
  mount() {
    this.cart = this.use(cart);
    instances.set(this.componentId, this);
  }
  render() {
    const html = `<div><span>${this.cart.state.items.join(',')}</span></div>`;
    lastRender.set(this.componentId, html);
    return html;
  }
  @Event() add(payload: { value: string }) {
    this.cart.actions.add(payload.value);
  }
  @Event() clear() {
    this.cart.actions.clear();
  }
}

class CounterView extends LiveView {
  counter!: StoreHandle<typeof counter>;
  mount() {
    this.counter = this.use(counter);
    instances.set(this.componentId, this);
  }
  render() {
    const html = `<div><b>${this.counter.state}</b></div>`;
    lastRender.set(this.componentId, html);
    return html;
  }
  @Event() inc() {
    this.counter.actions.inc();
  }
}

class PrefsView extends LiveView {
  prefs!: StoreHandle<typeof prefs>;
  mount() {
    this.prefs = this.use(prefs);
    instances.set(this.componentId, this);
  }
  render() {
    const html = `<div><i>${this.prefs.state.theme}</i></div>`;
    lastRender.set(this.componentId, html);
    return html;
  }
  @Event() theme(payload: { value: string }) {
    this.prefs.actions.setTheme(payload.value);
  }
}

class PlainView extends LiveView {
  mount() {}
  render() {
    return '<div>plain</div>';
  }
}

const SECRET = 'store-test-secret-0123456789abcdef';
const servers: LiveTSServer[] = [];
let nextPort = 45000 + Math.floor(Math.random() * 2000) * 2;

interface Node {
  app: Hono;
  server: LiveTSServer;
  sent: Array<[string, unknown[]]>;
}

function makeNode(
  opts: {
    pubsub?: InMemoryPubSub;
    stateStore?: MemoryStateStore;
    storeIdleMs?: number;
  } = {}
): Node {
  const app = new Hono();
  const server = new LiveTSServer({
    app,
    port: nextPort,
    secret: SECRET,
    resolveUser: c => c.req.header('x-user'),
    ...opts
  });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/cart', CartView);
  server.registerComponent('/counter', CounterView);
  server.registerComponent('/prefs', PrefsView);
  server.registerComponent('/plain', PlainView);
  const sent: Array<[string, unknown[]]> = [];
  (server as any).send = (connectionId: string, message: string) => {
    sent.push([connectionId, JSON.parse(message)]);
  };
  return { app, server, sent };
}

after(async () => {
  for (const s of servers) await s.close();
});

let connections = 0;

/** Renders a page and joins it on a fresh connection id. */
async function open(node: Node, path: string, headers: Record<string, string> = {}) {
  const res = await node.app.request(path, { headers });
  assert.equal(res.status, 200, `GET ${path}`);
  const html = await res.text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  const setCookie = res.headers.get('set-cookie') ?? undefined;
  const conn = `conn-${++connections}`;
  assert.equal(await node.server.handleJoin(conn, id, token), true);
  await tick();
  return { id, token, conn, html, setCookie };
}

function sidCookie(setCookie: string | undefined): string {
  const m = /livets_sid=([^;]+)/.exec(setCookie ?? '');
  assert.ok(m, `expected a livets_sid cookie, got ${setCookie}`);
  return `livets_sid=${m[1]}`;
}

const shown = (id: string) => lastRender.get(id);

// ----- definitions -----

test('defineStore validates and freezes its initial value', () => {
  assert.throws(() => defineStore('bad name!', { scope: 'global', initial: 0, actions: {} }));
  assert.throws(() => defineStore('x', { scope: 'tab' as any, initial: 0, actions: {} }));
  assert.throws(() => defineStore('x', { scope: 'global', initial: undefined, actions: {} }));
  assert.throws(() => defineStore('x', { scope: 'global', initial: 0, actions: { a: 1 as any } }));
  const d = defineStore('ok', { scope: 'global', initial: { a: [1] }, actions: {} });
  assert.ok(Object.isFrozen(d.initial) && Object.isFrozen(d.initial.a));
});

// ----- session scope -----

test('session store: two components in one browser session share it and both re-render', async () => {
  const node = makeNode();
  const a = await open(node, '/cart');
  const cookie = sidCookie(a.setCookie);
  assert.match(a.setCookie!, /HttpOnly/i);
  assert.match(a.setCookie!, /SameSite=Lax/i);
  const b = await open(node, '/cart', { cookie });
  assert.equal(b.setCookie, undefined, 'an existing session keeps its cookie');

  node.sent.length = 0;
  await node.server.handleClientEvent(a.conn, a.id, 'add', { value: 'apple' });
  await tick();
  assert.equal(shown(a.id), '<div><span>apple</span></div>');
  assert.equal(shown(b.id), '<div><span>apple</span></div>');
  // The other component got a server-pushed patch on its own connection
  assert.ok(node.sent.some(([conn, f]) => conn === b.conn && f[0] === 'p'));

  // A third page in the same session renders the current value right away
  const c = await open(node, '/cart', { cookie });
  assert.match(c.html, /<span>apple<\/span>/);

  // Another browser session has its own cart
  const other = await open(node, '/cart');
  assert.match(other.html, /<span><\/span>/);
  assert.notEqual(sidCookie(other.setCookie), cookie);
});

test('the session id and user id never appear in the page or the token', async () => {
  const node = makeNode();
  const a = await open(node, '/cart', { 'x-user': 'alice@example.com' });
  const sid = sidCookie(a.setCookie).split('=')[1]!;
  const d = decodeJoinToken(SECRET, a.token)!;
  assert.ok(d.session && d.user);
  assert.ok(!a.html.includes(sid));
  assert.ok(!a.html.includes('alice'));
  assert.ok(!Buffer.from(a.token.split('.')[0]!, 'base64url').toString().includes(sid));
});

test('no cookie is set for a page that uses no session store', async () => {
  const node = makeNode();
  const res = await node.app.request('/plain');
  assert.equal(res.headers.get('set-cookie'), null);
  const counterPage = await node.app.request('/counter');
  assert.equal(counterPage.headers.get('set-cookie'), null);
});

test('actions: unchanged result is a no-op, a throwing reducer changes nothing, values are frozen JSON', async () => {
  const node = makeNode();
  const a = await open(node, '/cart');
  const view = instances.get(a.id) as CartView;
  view.cart.actions.add('a');
  const before = view.cart.state;
  view.cart.actions.same();
  assert.equal(view.cart.state, before);
  assert.throws(() => view.cart.actions.broken(), /boom/);
  assert.throws(() => view.cart.actions.mutate(), TypeError);
  assert.throws(() => view.cart.actions.notJson());
  assert.deepEqual(view.cart.state, { items: ['a'] });
  assert.ok(Object.isFrozen(view.cart.state.items));
});

// ----- user scope -----

test('user store: shared by one user across sessions, separate per user, refused without a user', async () => {
  const node = makeNode();
  const alice1 = await open(node, '/prefs', { 'x-user': 'alice' });
  const alice2 = await open(node, '/prefs', { 'x-user': 'alice' });
  const bob = await open(node, '/prefs', { 'x-user': 'bob' });

  await node.server.handleClientEvent(alice1.conn, alice1.id, 'theme', { value: 'dark' });
  await tick();
  assert.equal(shown(alice2.id), '<div><i>dark</i></div>');
  assert.equal(shown(bob.id), '<div><i>light</i></div>');

  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    const anon = await node.app.request('/prefs');
    assert.equal(anon.status, 500);
  } finally {
    console.error = original;
  }
  assert.ok(String(errors.flat().join(' ')).includes('user scope'));
});

// ----- global scope -----

test('global store: every session sees changes, also from server.store() outside components', async () => {
  const node = makeNode();
  const a = await open(node, '/counter');
  const b = await open(node, '/counter');
  await node.server.handleClientEvent(a.conn, a.id, 'inc', {});
  await tick();
  assert.equal(shown(b.id), '<div><b>1</b></div>');

  const handle = await node.server.store(counter);
  handle.actions.by(10);
  assert.equal(handle.state, 11);
  await tick();
  assert.equal(shown(a.id), '<div><b>11</b></div>');
  assert.equal(shown(b.id), '<div><b>11</b></div>');

  await assert.rejects(() => node.server.store(cart as any), /global/);
});

test('two different definitions with one name are refused', async () => {
  const node = makeNode();
  await node.server.store(counter);
  const impostor = defineStore('counter', { scope: 'global', initial: 0, actions: {} });
  await assert.rejects(() => node.server.store(impostor), /names must be unique/);
});

// ----- cleanup -----

test('a session value nobody uses is dropped after storeIdleMs; global values stay', async () => {
  const pubsub = new InMemoryPubSub();
  const node = makeNode({ pubsub, storeIdleMs: 30 });
  const a = await open(node, '/cart');
  await open(node, '/counter');
  assert.equal(node.server.getStats().stores, 2);
  assert.equal(pubsub.subscriberCount(), 2);

  await node.server.handleLeave(a.conn, a.id);
  await sleep(80);
  assert.equal(node.server.getStats().stores, 1, 'cart dropped, counter kept');
  assert.equal(pubsub.subscriberCount(), 1);
});

test('a session value survives a page change within storeIdleMs', async () => {
  const node = makeNode({ storeIdleMs: 200 });
  const a = await open(node, '/cart');
  const cookie = sidCookie(a.setCookie);
  await node.server.handleClientEvent(a.conn, a.id, 'add', { value: 'pear' });
  await node.server.handleLeave(a.conn, a.id);
  await sleep(20);
  const b = await open(node, '/cart', { cookie });
  assert.match(b.html, /<span>pear<\/span>/);
});

// ----- persistence and recovery -----

test('with a stateStore, values outlive the process and recovered components find their session', async () => {
  const stateStore = new MemoryStateStore();
  const first = makeNode({ stateStore });
  const a = await open(first, '/cart');
  const cookie = sidCookie(a.setCookie);
  await first.server.handleClientEvent(a.conn, a.id, 'add', { value: 'kiwi' });
  await open(first, '/counter').then(c => first.server.handleClientEvent(c.conn, c.id, 'inc', {}));
  await first.server.close();

  // "Restart": a new process with the same secret and StateStore
  const second = makeNode({ stateStore });
  // The old page reconnects: recovered from its join token, same session store
  second.sent.length = 0;
  assert.equal(await second.server.handleJoin('conn-recover', a.id, a.token), true);
  assert.equal(shown(a.id), '<div><span>kiwi</span></div>');
  // A new page with the session cookie sees it too
  const b = await open(second, '/cart', { cookie });
  assert.match(b.html, /<span>kiwi<\/span>/);
  const c = await open(second, '/counter');
  assert.match(c.html, /<b>1<\/b>/);
});

// ----- several nodes -----

test('two nodes sharing a pub/sub adapter: a change on one re-renders components on the other', async () => {
  const pubsub = new InMemoryPubSub();
  const stateStore = new MemoryStateStore();
  const n1 = makeNode({ pubsub, stateStore });
  const n2 = makeNode({ pubsub, stateStore });

  const a = await open(n1, '/cart');
  const cookie = sidCookie(a.setCookie);
  const b = await open(n2, '/cart', { cookie });
  const g1 = await open(n1, '/counter');
  const g2 = await open(n2, '/counter');

  await n1.server.handleClientEvent(a.conn, a.id, 'add', { value: 'fig' });
  await n2.server.handleClientEvent(g2.conn, g2.id, 'inc', {});
  await tick();
  assert.equal(shown(b.id), '<div><span>fig</span></div>');
  assert.equal(shown(g1.id), '<div><b>1</b></div>');

  // A node that starts using a key later loads it from the StateStore
  const n3 = makeNode({ pubsub, stateStore });
  const c = await open(n3, '/cart', { cookie });
  assert.match(c.html, /<span>fig<\/span>/);
});

test('concurrent actions on two nodes converge on one value (last writer wins)', async () => {
  const pubsub = new InMemoryPubSub();
  const n1 = makeNode({ pubsub });
  const n2 = makeNode({ pubsub });
  const g1 = await open(n1, '/counter');
  const g2 = await open(n2, '/counter');

  // Both run against version 0 before either message is delivered
  const h1 = await n1.server.store(counter);
  const h2 = await n2.server.store(counter);
  h1.actions.by(5);
  h2.actions.by(7);
  await tick();
  assert.equal(h1.state, h2.state, 'both nodes hold the same value');
  assert.ok(h1.state === 5 || h1.state === 7, 'one update won, the other was lost');
  assert.equal(shown(g1.id), shown(g2.id));
  const winner = h1.state;

  // Sequential actions are never lost
  h1.actions.inc();
  await tick();
  h2.actions.inc();
  await tick();
  const expected = winner + 2;
  assert.equal(h1.state, expected);
  assert.equal(h2.state, expected);
  assert.equal(shown(g1.id), `<div><b>${expected}</b></div>`);
});

test('an older or own message never moves a value backwards', async () => {
  const pubsub = new InMemoryPubSub();
  const node = makeNode({ pubsub });
  const g = await open(node, '/counter');
  const h = await node.server.store(counter);
  h.actions.by(3); // version 1
  h.actions.by(3); // version 2
  await pubsub.publish('livets:store:counter', { v: 1, n: 'zzz', s: 100 });
  await pubsub.publish('livets:store:counter', { v: 2, n: '', s: 200 });
  await pubsub.publish('livets:store:counter', { nonsense: true });
  await tick();
  assert.equal(h.state, 6);
  await pubsub.publish('livets:store:counter', { v: 3, n: 'other', s: 42 });
  await tick();
  assert.equal(h.state, 42);
  assert.equal(shown(g.id), '<div><b>42</b></div>');
});
