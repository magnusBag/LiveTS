/**
 * Presence: the tracker on its own, several trackers ("nodes") over one
 * in-memory bus (sync, lost messages, crash, drain handoff), and components
 * on two LiveTSServer instances.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { InMemoryPubSub, type PubSubAdapter, type PubSubHandler } from '../pubsub';
import { Presence, PresenceError, type PresenceDiff } from '../presence';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor(cond: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await sleep(5);
  }
}

/** One node's connection to the shared bus; can be cut (crash) or made lossy. */
class Link implements PubSubAdapter {
  cut = false;
  drop?: (topic: string, payload: unknown) => boolean;
  constructor(private bus: InMemoryPubSub) {}
  publish(topic: string, payload: unknown): void {
    if (this.cut || this.drop?.(topic, payload)) return;
    this.bus.publish(topic, payload);
  }
  subscribe(topic: string, handler: PubSubHandler) {
    return this.bus.subscribe(topic, (payload, t) => {
      if (!this.cut) return handler(payload, t);
    });
  }
}

const FAST = { heartbeatMs: 40, ttlMs: 150, batchMs: 10 };
const trackers: Presence[] = [];
function node(pubsub: PubSubAdapter, opts = {}): Presence {
  const p = new Presence(pubsub, { ...FAST, ...opts });
  trackers.push(p);
  return p;
}

const keys = (p: Presence, topic: string) => p.list(topic).map(e => e.key);
const metaCount = (p: Presence, topic: string) =>
  p.list(topic).reduce((n, e) => n + e.metas.length, 0);

after(() => {
  for (const t of trackers) t.close();
});

// ===== One node =====

test('track, list grouped by key (several tabs), untrack', async () => {
  const p = node(new InMemoryPubSub());
  const r1 = p.track('room', 'alice', { name: 'Alice' });
  await sleep(2);
  const r2 = p.track('room', 'alice', { name: 'Alice', tab: 2 });
  p.track('room', 'bob', { name: 'Bob' });
  const list = p.list<{ name: string }>('room');
  assert.deepEqual(
    list.map(e => [e.key, e.metas.length]),
    [
      ['alice', 2],
      ['bob', 1]
    ]
  );
  assert.equal(list[0]!.metas[0]!.name, 'Alice');
  assert.equal(list[0]!.metas[0]!.presenceRef, r1);
  assert.equal(typeof list[0]!.metas[0]!.onlineAt, 'number');
  p.untrack(r1);
  p.untrack(r1); // idempotent
  assert.deepEqual(p.list('room')[0]!.metas[0]!.presenceRef, r2);
  p.untrack(r2);
  assert.deepEqual(keys(p, 'room'), ['bob']);
  assert.deepEqual(p.list('nowhere'), []);
});

test('a burst of 100 joins is one coalesced diff; join+leave in one window cancels', async () => {
  const p = node(new InMemoryPubSub());
  const diffs: PresenceDiff[] = [];
  p.watch('room', d => diffs.push(d));
  const early = p.track('room', 'ghost', {});
  for (let i = 0; i < 100; i++) p.track('room', `u${i}`, { i });
  p.untrack(early);
  await waitFor(() => diffs.length > 0, 'diff');
  await sleep(30);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0]!.joined.length, 100);
  assert.equal(diffs[0]!.joins.length, 100);
  assert.equal(diffs[0]!.leaves.length, 0, 'ghost joined and left within the window');
  assert.ok(!diffs[0]!.joined.includes('ghost'));
});

test('joined/left are key-level: a second tab is a meta join, not a key join', async () => {
  const p = node(new InMemoryPubSub());
  const diffs: PresenceDiff[] = [];
  p.watch('room', d => diffs.push(d));
  const tab1 = p.track('room', 'alice', {});
  await waitFor(() => diffs.length === 1, 'first diff');
  assert.deepEqual(diffs[0]!.joined, ['alice']);
  const tab2 = p.track('room', 'alice', {});
  await waitFor(() => diffs.length === 2, 'second diff');
  assert.deepEqual(diffs[1]!.joined, []);
  assert.equal(diffs[1]!.joins[0]!.metas.length, 1);
  p.untrack(tab1);
  await waitFor(() => diffs.length === 3, 'third diff');
  assert.deepEqual(diffs[2]!.left, []);
  p.untrack(tab2);
  await waitFor(() => diffs.length === 4, 'fourth diff');
  assert.deepEqual(diffs[3]!.left, ['alice']);
});

test('limits: topic/key length, meta size and shape, entries per topic', () => {
  const p = node(new InMemoryPubSub(), { maxMetaBytes: 64, maxEntriesPerTopic: 2 });
  assert.throws(() => p.track('', 'k', {}), PresenceError);
  assert.throws(() => p.track('t', 'k'.repeat(257), {}), PresenceError);
  assert.throws(() => p.track('t', 'k', { blob: 'x'.repeat(100) }), /maxMetaBytes/);
  assert.throws(() => p.track('t', 'k', [] as unknown as object), /JSON object/);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => p.track('t', 'k', cyclic), /JSON object/);
  p.track('t', 'a', {});
  p.track('t', 'b', {});
  assert.throws(() => p.track('t', 'c', {}), /maxEntriesPerTopic/);
});

// ===== Several nodes over one bus =====

test('a node watching a topic sees entries of other nodes, including ones from before', async () => {
  const bus = new InMemoryPubSub();
  const a = node(bus);
  const b = node(bus);
  a.track('room', 'alice', { n: 'A' });
  await sleep(30); // published before b is interested: b must sync
  const diffs: PresenceDiff[] = [];
  b.watch('room', d => diffs.push(d));
  await waitFor(() => keys(b, 'room').includes('alice'), 'b syncs alice');
  const ref = b.list('room')[0]!.metas[0]!.presenceRef;
  b.track('room', 'bob', {});
  await waitFor(() => keys(a, 'room').includes('bob'), 'a sees bob');
  a.untrack(a.list('room').find(e => e.key === 'alice')!.metas[0]!.presenceRef);
  await waitFor(() => !keys(b, 'room').includes('alice'), 'b sees alice leave');
  assert.ok(ref.length > 0);
  await waitFor(() => diffs.some(d => d.left.includes('alice')), 'left diff');
});

test('a lost diff is repaired by the next one: the gap triggers a resync', async () => {
  const bus = new InMemoryPubSub();
  const linkA = new Link(bus);
  const slow = { heartbeatMs: 60_000, ttlMs: 120_000 }; // rule out heartbeat repair
  const a = node(linkA, slow);
  const b = node(bus, slow);
  b.watch('room', () => {});
  a.track('room', 'u1', {});
  await waitFor(() => keys(b, 'room').includes('u1'), 'u1 replicated');

  let lost = 0;
  linkA.drop = (_t, p) => {
    if ((p as { k: string }).k !== 'd' || lost > 0) return false;
    lost++;
    return true;
  };
  a.track('room', 'u2', {});
  await sleep(40);
  assert.deepEqual(keys(b, 'room'), ['u1'], 'diff was dropped');
  a.track('room', 'u3', {}); // prev != what b holds -> b asks for a sync
  await waitFor(() => keys(b, 'room').length === 3, 'u2 and u3 present');
  assert.equal(lost, 1);
});

test('a lost leave is repaired by the heartbeat', async () => {
  const bus = new InMemoryPubSub();
  const linkA = new Link(bus);
  const a = node(linkA);
  const b = node(bus);
  b.watch('room', () => {});
  a.track('room', 'keep', {});
  const gone = a.track('room', 'gone', {});
  await waitFor(() => keys(b, 'room').length === 2, 'replicated');
  linkA.drop = (_t, p) => (p as { k: string }).k === 'd';
  a.untrack(gone);
  await waitFor(() => keys(b, 'room').length === 1, 'repaired', 1000);
  assert.deepEqual(keys(b, 'room'), ['keep']);
});

test('node crash: its entries expire after the TTL, live nodes keep theirs', async () => {
  const bus = new InMemoryPubSub();
  const linkB = new Link(bus);
  const a = node(bus);
  const b = node(linkB);
  const diffs: PresenceDiff[] = [];
  a.watch('room', d => diffs.push(d));
  a.track('room', 'alice', {});
  b.track('room', 'bob', {});
  await waitFor(() => keys(a, 'room').length === 2, 'a sees both');

  linkB.cut = true; // b dies silently: no leaves, no heartbeats
  const cutAt = Date.now();
  await waitFor(() => !keys(a, 'room').includes('bob'), 'bob expires', 1000);
  assert.ok(Date.now() - cutAt >= FAST.ttlMs - FAST.heartbeatMs, 'not before the TTL');
  assert.deepEqual(keys(a, 'room'), ['alice']);
  await waitFor(() => diffs.some(d => d.left.includes('bob')), 'left diff');
});

test('crash + reconnect elsewhere within the TTL: no key-level flap', async () => {
  const bus = new InMemoryPubSub();
  const linkB = new Link(bus);
  const a = node(bus);
  const b = node(linkB);
  const diffs: PresenceDiff[] = [];
  b.track('room', 'bob', { on: 'b' });
  a.watch('room', d => diffs.push(d));
  await waitFor(() => keys(a, 'room').includes('bob'), 'a sees bob');
  diffs.length = 0;
  linkB.cut = true;
  a.track('room', 'bob', { on: 'a' }); // bob's tab reconnected to a
  await waitFor(() => metaCount(a, 'room') === 1 && diffs.length >= 2, 'b expired', 1000);
  assert.ok(
    diffs.every(d => !d.left.includes('bob')),
    'bob never went offline'
  );
  assert.equal(a.list<{ on: string }>('room')[0]!.metas[0]!.on, 'a');
});

test('drain handoff: peers hold the drained node entries, then drop only those', async () => {
  const bus = new InMemoryPubSub();
  const a = node(bus);
  const b = node(bus);
  const diffs: PresenceDiff[] = [];
  a.watch('room', d => diffs.push(d));
  b.track('room', 'bob', { on: 'b' });
  b.track('room', 'carol', { on: 'b' });
  await waitFor(() => keys(a, 'room').length === 2, 'a sees both');
  diffs.length = 0;

  b.shutdown(200);
  b.close(); // unmounting after shutdown announces nothing
  await sleep(100);
  assert.deepEqual(keys(a, 'room'), ['bob', 'carol'], 'held during the handoff (beyond the TTL)');
  a.track('room', 'bob', { on: 'a' }); // bob reconnected here; carol did not
  await waitFor(() => !keys(a, 'room').includes('carol'), 'hold expired', 1000);
  assert.deepEqual(keys(a, 'room'), ['bob']);
  assert.ok(
    diffs.every(d => !d.left.includes('bob')),
    'bob never flapped'
  );
  await waitFor(() => diffs.some(d => d.left.includes('carol')), 'left diff');
});

test('malformed messages from the bus are dropped', async () => {
  const bus = new InMemoryPubSub();
  const a = node(bus);
  a.watch('room', () => {});
  await sleep(10);
  const warn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    bus.publish('livets:presence:t:room', {
      k: 'd',
      n: 'evil',
      seq: 1,
      prev: 0,
      j: [['r']],
      l: []
    });
    bus.publish('livets:presence:t:room', 'nope');
    bus.publish('livets:presence', { k: 'h', n: 'evil', t: { room: 'x' } });
    await sleep(20);
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(a.list('room'), []);
  assert.ok(warnings.length >= 1);
});

// ===== Components on two servers =====

interface ChatMeta {
  name: string;
}

let renders = 0;
const diffsSeen: PresenceDiff[] = [];

class Room extends LiveView {
  mount() {
    if (this.props.user) {
      this.track<ChatMeta>('room:1', String(this.props.user), { name: String(this.props.user) });
    }
  }
  render() {
    renders++;
    const online = this.presence<ChatMeta>('room:1');
    return `<ul>${online.map(p => `<li>${p.key}:${p.metas.length}</li>`).join('')}</ul>`;
  }
  onPresenceDiff(_topic: string, diff: PresenceDiff) {
    diffsSeen.push(diff);
  }
  @Event() away() {
    this.track('room:1', String(this.props.user), { name: 'away' });
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 45000 + Math.floor(Math.random() * 2000) * 2;
const SECRET = 'presence-test-secret-0123456789abcdef';

function makeServer(pubsub: PubSubAdapter) {
  const app = new Hono();
  const port = nextPort;
  nextPort += 2;
  const server = new LiveTSServer({
    app,
    port,
    secret: SECRET,
    pubsub,
    presence: FAST,
    reconnectGraceMs: 50
  });
  servers.push(server);
  server.registerComponent('/', Room);
  const sent: Array<[string, unknown[]]> = [];
  (server as any).send = (connectionId: string, message: string) => {
    sent.push([connectionId, JSON.parse(message)]);
  };
  return { app, server, sent };
}

after(async () => {
  for (const s of servers) await s.close();
});

async function open(app: Hono, user?: string) {
  const res = await app.request(user ? `/?user=${user}` : '/');
  const html = await res.text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  return { html, id, token };
}

/** What the client of `componentId` shows: the HTML last pushed to it. */
const shown = (server: LiveTSServer, componentId: string): string =>
  (server as any).getCachedHtml(componentId) ?? '';

test('server: tracked from the first join, not the HTTP render; released on leave', async () => {
  const { app, server } = makeServer(new InMemoryPubSub());
  const presence = server.getPresence();
  const alice = await open(app, 'alice');
  assert.deepEqual(keys(presence, 'room:1'), [], 'not tracked before a browser joins');
  assert.ok(!alice.html.includes('alice:'), 'SSR does not list itself');
  assert.equal(await server.handleJoin('c1', alice.id, alice.token), true);
  assert.deepEqual(keys(presence, 'room:1'), ['alice']);
  assert.equal(server.getStats().presences, 1);
  await server.handleLeave('c1', alice.id);
  assert.deepEqual(keys(presence, 'room:1'), []);
});

test('server: two tabs of one user, then a close; the watcher re-renders', async () => {
  const { app, server, sent } = makeServer(new InMemoryPubSub());
  const viewer = await open(app);
  await server.handleJoin('v', viewer.id, viewer.token);
  const t1 = await open(app, 'alice');
  const t2 = await open(app, 'alice');
  await server.handleJoin('c1', t1.id, t1.token);
  await server.handleJoin('c2', t2.id, t2.token);
  await waitFor(() => shown(server, viewer.id).includes('alice:2'), 'viewer shows 2 tabs');
  // Tab 1 drops; after the reconnect grace it is reaped
  (server as any).handleConnectionClosed('c1');
  await waitFor(() => shown(server, viewer.id).includes('alice:1'), 'viewer shows 1 tab');
  await server.handleLeave('c2', t2.id);
  await waitFor(() => !shown(server, viewer.id).includes('alice'), 'alice removed from the list');
  assert.ok(
    sent.some(([c, f]) => c === 'v' && f[0] === 'p'),
    'patches were pushed'
  );
  assert.deepEqual(keys(server.getPresence(), 'room:1'), []);
});

test('server: a burst of 100 joins renders a watcher once or twice, not 100 times', async () => {
  const { app, server } = makeServer(new InMemoryPubSub());
  const viewer = await open(app);
  await server.handleJoin('v', viewer.id, viewer.token);
  await sleep(30);
  renders = 0;
  diffsSeen.length = 0;
  const presence = server.getPresence();
  for (let i = 0; i < 100; i++) presence.track('room:1', `bot${i}`, {});
  await waitFor(() => diffsSeen.length > 0, 'diff delivered');
  await sleep(50);
  assert.equal(diffsSeen.length, 1, 'one onPresenceDiff');
  assert.equal(diffsSeen[0]!.joined.length, 100);
  assert.ok(renders <= 2, `rendered ${renders} times`);
});

test('server: two nodes over one bus; a node crash expires its users on the other', async () => {
  const bus = new InMemoryPubSub();
  const linkB = new Link(bus);
  const a = makeServer(bus);
  const b = makeServer(linkB);
  const viewer = await open(a.app);
  await a.server.handleJoin('v', viewer.id, viewer.token);
  const alice = await open(a.app, 'alice');
  await a.server.handleJoin('c1', alice.id, alice.token);
  const bob = await open(b.app, 'bob');
  await b.server.handleJoin('c2', bob.id, bob.token);
  await waitFor(() => shown(a.server, viewer.id).includes('bob:1'), 'a shows bob from node b');
  assert.deepEqual(keys(b.server.getPresence(), 'room:1'), ['alice', 'bob']);

  linkB.cut = true; // node b crashes
  await waitFor(() => !keys(a.server.getPresence(), 'room:1').includes('bob'), 'bob expired', 1000);
  await waitFor(
    () => !shown(a.server, viewer.id).includes('bob'),
    'viewer re-rendered without bob'
  );
  assert.deepEqual(keys(a.server.getPresence(), 'room:1'), ['alice']);
});

test('server: drain hands off; users that reconnect elsewhere never go offline', async () => {
  const bus = new InMemoryPubSub();
  const a = makeServer(bus);
  const b = makeServer(bus);
  const viewer = await open(a.app);
  await a.server.handleJoin('v', viewer.id, viewer.token);
  const bob = await open(b.app, 'bob');
  await b.server.handleJoin('c2', bob.id, bob.token);
  await waitFor(() => keys(a.server.getPresence(), 'room:1').includes('bob'), 'a sees bob');
  diffsSeen.length = 0;

  await b.server.close({ drain: { reconnectWindowMs: 100 } });
  // Hold = reconnect window + reconnect grace (50 ms): bob is still listed
  assert.ok(keys(a.server.getPresence(), 'room:1').includes('bob'));
  // bob's client reconnects to node a and is recovered from its token
  assert.equal(await a.server.handleJoin('c3', bob.id, bob.token), true);
  await sleep(400);
  assert.deepEqual(keys(a.server.getPresence(), 'room:1'), ['bob']);
  assert.equal(metaCount(a.server.getPresence(), 'room:1'), 1, 'old meta dropped after the hold');
  assert.ok(
    diffsSeen.every(d => !d.left.includes('bob')),
    'bob never flapped'
  );
});

test('server: re-tracking (an event) updates the meta in place of the old one', async () => {
  const { app, server } = makeServer(new InMemoryPubSub());
  const alice = await open(app, 'alice');
  await server.handleJoin('c1', alice.id, alice.token);
  await server.handleClientEvent('c1', alice.id, 'away', {});
  const list = server.getPresence().list<ChatMeta>('room:1');
  assert.equal(list.length, 1);
  assert.equal(list[0]!.metas.length, 1);
  assert.equal(list[0]!.metas[0]!.name, 'away');
  // Not callable from the browser
  assert.equal(
    (server as any).activeComponents.get(alice.id).canHandleEvent('onPresenceDiff'),
    false
  );
  assert.equal((server as any).activeComponents.get(alice.id).canHandleEvent('track'), false);
});
