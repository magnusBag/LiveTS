/**
 * Scaling / deploy: signed mount descriptors, stateless recovery on join,
 * StateStore persistence across server instances, graceful drain.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import WebSocket from 'ws';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import { MemoryStateStore } from '../state-store';
import {
  createJoinToken,
  decodeJoinToken,
  verifyJoinToken,
  generateServerSecret,
  MAX_DESCRIPTOR_BYTES
} from '../join-token';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class Counter extends LiveView {
  mount() {
    this.setState({ count: 0, label: String(this.props.label ?? '') });
  }
  render() {
    return `<div><b>${this.state.label}</b><span>${this.state.count}</span></div>`;
  }
  @Event()
  increment() {
    this.setState({ count: this.state.count + 1 });
  }
  @Event()
  async slowIncrement() {
    await sleep(50);
    this.setState({ count: this.state.count + 1 });
  }
}

class PersistedCounter extends Counter {
  static persist = true;
}

const SECRET = 'test-secret-shared-by-all-nodes-0123456789';
const servers: LiveTSServer[] = [];
let nextPort = 43000 + Math.floor(Math.random() * 2000) * 2;

interface Node {
  app: Hono;
  server: LiveTSServer;
  sent: Array<[string, unknown[]]>;
  port: number;
}

function makeNode(
  opts: {
    secret?: string;
    stateStore?: MemoryStateStore;
    recoveryMaxAgeMs?: number;
    register?: boolean;
    healthPath?: string;
    captureSends?: boolean;
  } = {}
): Node {
  const app = new Hono();
  const port = nextPort;
  nextPort += 2;
  const server = new LiveTSServer({
    app,
    port,
    secret: opts.secret ?? SECRET,
    stateStore: opts.stateStore,
    recoveryMaxAgeMs: opts.recoveryMaxAgeMs,
    healthPath: opts.healthPath
  });
  servers.push(server);
  if (opts.register !== false) {
    server.registerComponent('/', Counter);
    server.registerComponent('/persisted', PersistedCounter);
  }
  const sent: Array<[string, unknown[]]> = [];
  if (opts.captureSends !== false) {
    // Capture frames instead of sending them through the broker
    (server as any).send = (connectionId: string, message: string) => {
      sent.push([connectionId, JSON.parse(message)]);
    };
  }
  return { app, server, sent, port };
}

after(async () => {
  for (const s of servers) await s.close();
});

async function render(app: Hono, path = '/') {
  const res = await app.request(path);
  const html = await res.text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  return { html, id, token };
}

function b64json(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

// ----- descriptor sign / verify -----

test('join token carries a signed mount descriptor', () => {
  const secret = generateServerSecret();
  const token = createJoinToken(secret, 'abc', { route: '/x', props: { a: '1' } });
  const d = decodeJoinToken(secret, token);
  assert.ok(d);
  assert.equal(d.componentId, 'abc');
  assert.equal(d.route, '/x');
  assert.deepEqual(d.props, { a: '1' });
  assert.ok(Math.abs(d.issuedAt - Date.now()) < 2000);
  assert.equal(verifyJoinToken(secret, 'abc', token), true);
  assert.equal(verifyJoinToken(secret, 'abd', token), false);

  const joinOnly = decodeJoinToken(secret, createJoinToken(secret, 'abc'));
  assert.ok(joinOnly);
  assert.equal(joinOnly.route, undefined);
});

test('tampered, forged, oversized and old-version tokens are rejected', () => {
  const secret = generateServerSecret();
  const token = createJoinToken(secret, 'abc', { route: '/x', props: { role: 'user' } });
  const [payload, mac] = token.split('.') as [string, string];

  // Change the props but keep the MAC
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const evil = b64json({ ...decoded, p: { role: 'admin' } });
  assert.equal(decodeJoinToken(secret, `${evil}.${mac}`), null, 'tampered payload');
  // Flip the MAC
  const flipped = mac.slice(0, -1) + (mac.endsWith('A') ? 'B' : 'A');
  assert.equal(decodeJoinToken(secret, `${payload}.${flipped}`), null, 'tampered mac');
  assert.equal(decodeJoinToken(generateServerSecret(), token), null, 'other secret');
  assert.equal(decodeJoinToken(secret, token + '.x'), null, 'extra segment');
  assert.equal(decodeJoinToken(secret, payload), null, 'no mac');
  assert.equal(decodeJoinToken(secret, 'a'.repeat(5000)), null, 'oversized token');
  assert.equal(decodeJoinToken(secret, undefined), null);
  assert.equal(decodeJoinToken(secret, 42), null);
  // v1 tokens (bare HMAC) are no longer accepted
  assert.equal(decodeJoinToken(secret, mac), null, 'v1 token');
});

test('oversized descriptors are issued as join-only tokens', () => {
  const secret = generateServerSecret();
  const warn = console.warn;
  console.warn = () => {};
  try {
    const big = { blob: 'x'.repeat(MAX_DESCRIPTOR_BYTES) };
    const token = createJoinToken(secret, 'abc', { route: '/x', props: big });
    const d = decodeJoinToken(secret, token);
    assert.ok(d);
    assert.equal(d.route, undefined);
    assert.ok(token.length < 200);
  } finally {
    console.warn = warn;
  }
});

// ----- recovery on an unknown id -----

test('another node re-mounts an unknown component from its token', async () => {
  const a = makeNode();
  const b = makeNode();
  const { id, token } = await render(a.app, '/?label=hello');

  assert.equal(await b.server.handleJoin('c1', id, token), true);
  assert.equal(b.server.getStats().activeComponents, 1);
  assert.equal(b.sent.length, 1);
  const [conn, frame] = b.sent[0]!;
  assert.equal(conn, 'c1');
  assert.equal(frame[0], 'p');
  assert.equal(frame[1], id);
  const patches = frame[2] as string[][];
  assert.equal(patches.length, 1);
  assert.equal(patches[0]![0], 'e');
  assert.equal(patches[0]![1], '');
  const html = patches[0]![2]!;
  assert.ok(html.includes(`data-livets-id="${id}"`), 'root keeps the component id');
  assert.ok(html.includes('<b>hello</b>'), 'props restored from the descriptor');
  const newToken = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  assert.equal(verifyJoinToken(SECRET, id, newToken), true, 'root carries a valid token');

  // The recovered component is joined on c1 and handles events
  b.sent.length = 0;
  await b.server.handleClientEvent('c1', id, 'increment', {});
  assert.equal(b.sent.length, 1);
  assert.equal(b.sent[0]![1][0], 'p');
  // ...and only on c1
  assert.equal(await b.server.handleJoin('c2', id, token), false);
});

test('an event racing the recovering join waits for it instead of reloading', async () => {
  const a = makeNode();
  const b = makeNode();
  const { id, token } = await render(a.app);
  const join = b.server.handleJoin('c1', id, token);
  const event = b.server.handleClientEvent('c1', id, 'increment', {});
  assert.equal(await join, true);
  await event;
  assert.ok(!b.sent.some(([, f]) => f[0] === 'r'), 'no reload frame');
  assert.equal(b.sent.length, 2);
});

test('forged descriptors, unknown routes, other secrets and expired tokens get a reload', async () => {
  const a = makeNode();
  const { id, token } = await render(a.app, '/?label=x');
  const [payload, mac] = token.split('.') as [string, string];
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());

  const cases: Array<[string, Node, string]> = [
    ['forged props', makeNode(), `${b64json({ ...decoded, p: { label: 'evil' } })}.${mac}`],
    ['forged route', makeNode(), `${b64json({ ...decoded, r: '/persisted' })}.${mac}`],
    ['route not registered', makeNode({ register: false }), token],
    ['other secret', makeNode({ secret: 'another-secret-another-secret-12345' }), token],
    [
      'expired',
      makeNode({ recoveryMaxAgeMs: 1000 }),
      createJoinToken(SECRET, id, { route: '/', props: {} }, Date.now() - 5000)
    ],
    ['empty token', makeNode(), '']
  ];
  for (const [name, node, tok] of cases) {
    assert.equal(await node.server.handleJoin('c1', id, tok), false, name);
    assert.deepEqual(node.sent, [['c1', ['r']]], name);
    assert.equal(node.server.getStats().activeComponents, 0, name);
  }

  // A descriptor for another component id is not accepted for this id
  const other = makeNode();
  const otherToken = createJoinToken(SECRET, 'someone-else', { route: '/', props: {} });
  assert.equal(await other.server.handleJoin('c1', id, otherToken), false);
  assert.deepEqual(other.sent, [['c1', ['r']]]);
});

// ----- state store across two server instances -----

test('persisted state is restored on another node (or after a restart)', async () => {
  const store = new MemoryStateStore();
  const a = makeNode({ stateStore: store });
  const { id, token } = await render(a.app, '/persisted?label=p');
  assert.equal(await a.server.handleJoin('c1', id, token), true);
  for (let i = 0; i < 3; i++) await a.server.handleClientEvent('c1', id, 'increment', {});
  assert.deepEqual(JSON.parse((await store.get(`livets:state:${id}`))!), {
    count: 3,
    label: 'p'
  });

  // "Restart": the first node goes away, the client reconnects to another one
  await a.server.close();
  const b = makeNode({ stateStore: store });
  assert.equal(await b.server.handleJoin('c9', id, token), true);
  const html = (b.sent[0]![1][2] as string[][])[0]![2]!;
  assert.ok(html.includes('<span>3</span>'), `restored count, got ${html}`);

  await b.server.handleClientEvent('c9', id, 'increment', {});
  assert.equal(JSON.parse((await store.get(`livets:state:${id}`))!).count, 4);
});

test('components without persist = true are never written to the store', async () => {
  const store = new MemoryStateStore();
  const a = makeNode({ stateStore: store });
  const { id, token } = await render(a.app, '/');
  await a.server.handleJoin('c1', id, token);
  await a.server.handleClientEvent('c1', id, 'increment', {});
  assert.equal(store.size, 0);

  // Recovery without persistence starts from mount()
  const b = makeNode({ stateStore: store });
  await b.server.handleJoin('c1', id, token);
  const html = (b.sent[0]![1][2] as string[][])[0]![2]!;
  assert.ok(html.includes('<span>0</span>'));
});

test('unreadable persisted state is discarded, not fatal', async () => {
  const store = new MemoryStateStore();
  const a = makeNode({ stateStore: store });
  const { id, token } = await render(a.app, '/persisted');
  await store.set(`livets:state:${id}`, '{not json');
  const warn = console.warn;
  console.warn = () => {};
  try {
    const b = makeNode({ stateStore: store });
    assert.equal(await b.server.handleJoin('c1', id, token), true);
  } finally {
    console.warn = warn;
  }
  // Re-written from the recovered render
  assert.equal(JSON.parse((await store.get(`livets:state:${id}`))!).count, 0);
});

// ----- drain -----

test('drain: rejects new joins with a drain frame and fails the health check', async () => {
  const a = makeNode({ healthPath: '/healthz' });
  const { id, token } = await render(a.app);
  assert.equal((await a.app.request('/healthz')).status, 200);

  await a.server.drain({ reconnectWindowMs: 250 });
  assert.equal(a.server.isDraining(), true);
  const health = await a.app.request('/healthz');
  assert.equal(health.status, 503);
  assert.deepEqual(await health.json(), { status: 'draining' });

  assert.equal(await a.server.handleJoin('c1', id, token), false);
  assert.deepEqual(a.sent, [['c1', ['d', 250]]]);
  // Idempotent
  await a.server.drain();
});

test('drain waits for in-flight events, then notifies joined connections', async () => {
  const a = makeNode();
  const { id, token } = await render(a.app);
  await a.server.handleJoin('c1', id, token);
  const event = a.server.handleClientEvent('c1', id, 'slowIncrement', {});
  await a.server.drain({ reconnectWindowMs: 100 });
  // The patch from the in-flight event went out before the drain frame
  assert.deepEqual(
    a.sent.map(([, f]) => f[0]),
    ['p', 'd']
  );
  await event;
});

test('drain over a real socket: client gets ["d", ms] then close 1012', async () => {
  const a = makeNode({ captureSends: false });
  const { id, token } = await render(a.app);
  const ws = new WebSocket(`ws://localhost:${a.port + 1}/livets-ws`, {
    headers: { Origin: `http://localhost:${a.port}` }
  });
  const messages: unknown[] = [];
  ws.on('message', data => messages.push(JSON.parse(String(data))));
  const closed = new Promise<number>(resolve => ws.on('close', code => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(JSON.stringify(['j', id, token]));
  // Wait until the server has bound the component to this socket
  for (let i = 0; i < 100 && (a.server as any).componentConnection.size === 0; i++) {
    await sleep(10);
  }
  assert.equal((a.server as any).componentConnection.size, 1);

  await a.server.drain({ reconnectWindowMs: 300 });
  assert.equal(await closed, 1012);
  assert.deepEqual(messages, [['d', 300]]);
});

test('close({ drain: true }) drains, then unmounts', async () => {
  const a = makeNode();
  const { id, token } = await render(a.app);
  await a.server.handleJoin('c1', id, token);
  await a.server.close({ drain: { reconnectWindowMs: 10 } });
  assert.equal(a.server.isDraining(), true);
  assert.equal(a.server.getStats().activeComponents, 0);
  assert.deepEqual(a.sent, [['c1', ['d', 10]]]);
});
