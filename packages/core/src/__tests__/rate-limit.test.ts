import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import WebSocket from 'ws';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import {
  MemoryRateLimitStore,
  ViolationCounter,
  parseDuration,
  resolveRateLimit,
  type RateLimitOptions,
  type RateLimitStore
} from '../rate-limit';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const calls: Record<string, number> = {};
const bump = (name: string) => (calls[name] = (calls[name] ?? 0) + 1);

class Limited extends LiveView {
  mount() {
    this.setState({ count: 0 });
    this.on('viaOn', () => this.setState({ count: this.state.count + 1 }), {
      rateLimit: { max: 1, per: '1m' }
    });
  }
  render() {
    return `<div><span>${this.state.count}</span></div>`;
  }
  @Event({ rateLimit: { max: 2, per: '1m' } })
  save() {
    bump('save');
    this.setState({ count: this.state.count + 1 });
  }
  @Event('renamed', { rateLimit: { max: 1, per: '1m' } })
  renamedMethod() {
    bump('renamed');
  }
  @Event({ rateLimit: false })
  unlimited() {
    bump('unlimited');
  }
  @Event()
  plain() {
    bump('plain');
  }
  @Event({ rateLimit: { max: 1, per: '1m', key: 'global' } })
  shared() {
    bump('shared');
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 47000 + Math.floor(Math.random() * 1500) * 2;

after(async () => {
  for (const s of servers) await s.close();
});

type Sent = Array<[string, any[]]>;

function makeServer(rateLimit?: RateLimitOptions | false, captureSends = true) {
  const app = new Hono();
  const port = nextPort;
  nextPort += 2;
  const server = new LiveTSServer({ app, port, rateLimit });
  servers.push(server);
  server.registerComponent('/', Limited);
  const sent: Sent = [];
  const closed: Array<[string, number, string]> = [];
  if (captureSends) {
    (server as any).send = (connectionId: string, message: string) => {
      sent.push([connectionId, JSON.parse(message)]);
    };
  }
  (server as any).closeConnection = (id: string, code: number, reason: string) =>
    closed.push([id, code, reason]);
  return { app, server, sent, closed, port };
}

async function render(app: Hono) {
  const html = await (await app.request('/')).text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  return { id, token };
}

/** Simulates the broker's Connected event for a connection from `ip`. */
async function connect(server: LiveTSServer, connectionId: string, ip: string, xff?: string) {
  await (server as any).handleBrokerEvent(
    JSON.stringify({
      type: 'Connected',
      connection_id: connectionId,
      remote_addr: ip,
      forwarded_for: xff
    })
  );
}

const frames = (sent: Sent, kind: string) =>
  sent.filter(([, f]) => f[0] === kind).map(([, f]) => f);

// ----- Rules and the in-memory store -----

test('parseDuration and resolveRateLimit validate input', () => {
  assert.equal(parseDuration(250), 250);
  assert.equal(parseDuration('500ms'), 500);
  assert.equal(parseDuration('1s'), 1000);
  assert.equal(parseDuration('1.5m'), 90_000);
  assert.equal(parseDuration('2h'), 7_200_000);
  assert.throws(() => parseDuration('1 day' as any));
  assert.throws(() => parseDuration(0));
  assert.deepEqual(resolveRateLimit({ max: 5, per: '1s' }), {
    max: 5,
    windowMs: 1000,
    burst: 5,
    key: 'component'
  });
  assert.equal(resolveRateLimit({ max: 5, per: '1s', burst: 10 }).burst, 10);
  assert.throws(() => resolveRateLimit({ max: 0, per: '1s' }));
  assert.throws(() => resolveRateLimit({ max: 1, per: '1s', key: 'nope' as any }));
  assert.throws(() => {
    class Bad extends LiveView {
      render() {
        return '<div></div>';
      }
      @Event({ rateLimit: { max: -1, per: '1s' } })
      x() {}
    }
    return Bad;
  }, /rateLimit.max/);
});

test('MemoryRateLimitStore: token bucket with burst, refill and retryAfter', () => {
  let t = 0;
  const store = new MemoryRateLimitStore(() => t);
  const rule = resolveRateLimit({ max: 2, per: '1s' });
  assert.equal(store.consume('k', rule).allowed, true);
  assert.equal(store.consume('k', rule).allowed, true);
  const refused = store.consume('k', rule);
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfterMs, 500);
  assert.equal(store.consume('other', rule).allowed, true, 'keys are independent');
  t = 500;
  assert.equal(store.consume('k', rule).allowed, true, 'refilled one token');
  assert.equal(store.consume('k', rule).allowed, false);
  t = 60_000;
  store.sweep();
  assert.equal(store.size, 0, 'full buckets are forgotten');
});

test('ViolationCounter trips at the limit within the window', () => {
  let t = 0;
  const v = new ViolationCounter(3, 1000, () => t);
  assert.equal(v.hit('c'), false);
  assert.equal(v.hit('c'), false);
  t = 1500; // new window
  assert.equal(v.hit('c'), false);
  assert.equal(v.hit('c'), false);
  assert.equal(v.hit('c'), true);
});

// ----- Per handler -----

test('handler limit: calls over the limit are dropped, acked and reported', async () => {
  const { app, server, sent } = makeServer();
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  sent.length = 0;
  const before = calls.save ?? 0;
  for (let ref = 1; ref <= 4; ref++) {
    await server.handleClientEvent('c1', id, 'save', {}, ref);
  }
  assert.equal((calls.save ?? 0) - before, 2, 'handler ran twice');
  assert.deepEqual(
    frames(sent, 'p').map(f => f[3]),
    [1, 2],
    'allowed events are patched with their ref'
  );
  assert.deepEqual(frames(sent, 'a'), [
    ['a', id, 3],
    ['a', id, 4]
  ]);
  const notices = frames(sent, 't');
  assert.equal(notices.length, 2);
  assert.equal(notices[0]![1].scope, 'event');
  assert.equal(notices[0]![1].event, 'save');
  assert.equal(notices[0]![1].componentId, id);
  assert.equal(notices[0]![1].ref, 3);
  assert.ok(notices[0]![1].retryAfterMs > 0);
  // The notice precedes the ack, so the client sees why before its loading state clears
  const order = sent.filter(([, f]) => f[0] === 't' || f[0] === 'a').map(([, f]) => f[0]);
  assert.deepEqual(order, ['t', 'a', 't', 'a']);
});

test('handler limit: named @Event, this.on() options and per-instance keys', async () => {
  const { app, server, sent } = makeServer();
  const a = await render(app);
  const b = await render(app);
  await server.handleJoin('c1', a.id, a.token);
  await server.handleJoin('c2', b.id, b.token);
  sent.length = 0;
  await server.handleClientEvent('c1', a.id, 'renamed', {}, 1);
  await server.handleClientEvent('c1', a.id, 'renamed', {}, 2);
  await server.handleClientEvent('c2', b.id, 'renamed', {}, 3); // other instance: own bucket
  await server.handleClientEvent('c1', a.id, 'viaOn', {}, 4);
  await server.handleClientEvent('c1', a.id, 'viaOn', {}, 5);
  const limited = frames(sent, 't').map(f => [f[1].event, f[1].ref]);
  assert.deepEqual(limited, [
    ['renamed', 2],
    ['viaOn', 5]
  ]);
});

test("handler limit: key 'global' is shared by every instance", async () => {
  const { app, server, sent } = makeServer();
  const a = await render(app);
  const b = await render(app);
  await server.handleJoin('c1', a.id, a.token);
  await server.handleJoin('c2', b.id, b.token);
  sent.length = 0;
  await server.handleClientEvent('c1', a.id, 'shared', {}, 1);
  await server.handleClientEvent('c2', b.id, 'shared', {}, 2);
  assert.deepEqual(
    frames(sent, 't').map(f => f[1].ref),
    [2]
  );
});

test('server-wide default event limit, with @Event({ rateLimit: false }) opting out', async () => {
  const { app, server, sent } = makeServer({ event: { max: 1, per: '1m' } });
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  sent.length = 0;
  await server.handleClientEvent('c1', id, 'plain', {}, 1);
  await server.handleClientEvent('c1', id, 'plain', {}, 2);
  await server.handleClientEvent('c1', id, 'unlimited', {}, 3);
  await server.handleClientEvent('c1', id, 'unlimited', {}, 4);
  await server.handleClientEvent('c1', id, 'unlimited', {}, 5);
  assert.deepEqual(
    frames(sent, 't').map(f => [f[1].event, f[1].ref]),
    [['plain', 2]]
  );
  // Undeclared names are never counted (no unbounded keys)
  await server.handleClientEvent('c1', id, 'nope', {}, 6);
  await server.handleClientEvent('c1', id, 'nope', {}, 7);
  assert.equal(frames(sent, 't').length, 1);
});

test('hook events go through the same handler limits', async () => {
  const { app, server, sent } = makeServer();
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  sent.length = 0;
  for (let i = 0; i < 3; i++) await server.handleHookEvent('c1', id, 'save', {});
  assert.equal(frames(sent, 't').length, 1);
  assert.equal(frames(sent, 't')[0]![1].ref, undefined);
});

test('rateLimit: false disables every limit', async () => {
  const { app, server, sent } = makeServer(false);
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  // @Event limits still apply: they are declared by the component...
  for (let ref = 1; ref <= 3; ref++) await server.handleClientEvent('c1', id, 'save', {}, ref);
  assert.equal(frames(sent, 't').length, 1);
  // ...but joins are not limited
  await connect(server, 'c9', '10.0.0.9');
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (let i = 0; i < 150; i++) await server.handleJoin('c9', id, token);
  } finally {
    console.warn = warn;
  }
  assert.equal(frames(sent, 't').filter(f => f[1].scope === 'join').length, 0);
});

// ----- Flood close -----

test('a connection that keeps hitting limits is closed with 1008', async () => {
  const { app, server, closed } = makeServer({ closeAfter: { violations: 3, per: '10s' } });
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  for (let ref = 1; ref <= 4; ref++) await server.handleClientEvent('c1', id, 'save', {}, ref);
  assert.deepEqual(closed, [], 'two refusals: still open');
  await server.handleClientEvent('c1', id, 'save', {}, 5);
  assert.deepEqual(closed, [['c1', 1008, 'rate limit exceeded']]);
});

// ----- Per IP -----

test('joins are limited per client IP', async () => {
  const { app, server, sent } = makeServer({ join: { max: 2, per: '1m' } });
  const { id, token } = await render(app);
  await connect(server, 'c1', '203.0.113.5');
  await connect(server, 'c2', '::ffff:203.0.113.5'); // same IPv4 client on a dual-stack socket
  await connect(server, 'c3', '198.51.100.1');
  assert.equal(await server.handleJoin('c1', id, token), true);
  assert.equal(await server.handleJoin('c1', id, token), true);
  sent.length = 0;
  assert.equal(await server.handleJoin('c2', id, token), false, 'third join from that IP');
  const notices = frames(sent, 't');
  assert.equal(notices.length, 1);
  const { retryAfterMs, ...rest } = notices[0]![1];
  assert.deepEqual(rest, { scope: 'join', componentId: id, join: true });
  assert.ok(retryAfterMs > 29_000 && retryAfterMs <= 30_000, `retryAfterMs ${retryAfterMs}`);
  const other = await render(app);
  assert.equal(await server.handleJoin('c3', other.id, other.token), true, 'other IP');
});

test('trustProxy takes the IP from X-Forwarded-For', async () => {
  const { app, server, sent } = makeServer({ join: { max: 1, per: '1m' }, trustProxy: true });
  const a = await render(app);
  const b = await render(app);
  // Same proxy address, different clients
  await connect(server, 'c1', '10.0.0.1', '203.0.113.1, 10.0.0.1');
  await connect(server, 'c2', '10.0.0.1', '203.0.113.2');
  assert.equal(await server.handleJoin('c1', a.id, a.token), true);
  assert.equal(await server.handleJoin('c2', b.id, b.token), true);
  assert.equal(frames(sent, 't').length, 0);
});

test('uploads are limited per client IP with 429 and Retry-After', async () => {
  const { app, server } = makeServer({ upload: { max: 1, per: '1m' } });
  const { id } = await render(app);
  const req = () =>
    new Request(`http://x/livets/upload/${id}/avatar`, { method: 'POST', body: 'x' });
  const first = await server.handleUploadRequest(req(), id, 'avatar', '192.0.2.1');
  assert.equal(first.status, 403, 'counted even though the token is missing');
  const second = await server.handleUploadRequest(req(), id, 'avatar', '192.0.2.1');
  assert.equal(second.status, 429);
  assert.equal(second.headers.get('retry-after'), '60');
  assert.match((await second.json()).error, /Too many uploads/);
  const otherIp = await server.handleUploadRequest(req(), id, 'avatar', '192.0.2.2');
  assert.equal(otherIp.status, 403);
});

// ----- Pluggable store -----

test('a custom (async) store is used for every key, and a failing store fails open', async () => {
  const keys: string[] = [];
  const store: RateLimitStore = {
    async consume(key) {
      keys.push(key);
      await sleep(1);
      return { allowed: false, retryAfterMs: 1234 };
    }
  };
  const { app, server, sent } = makeServer({ store, join: false });
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'save', {}, 1);
  assert.deepEqual(keys, [`e:${id}:save`]);
  assert.equal(frames(sent, 't')[0]![1].retryAfterMs, 1234);

  const broken: RateLimitStore = {
    consume() {
      throw new Error('store down (expected by test)');
    }
  };
  const errors = console.error;
  console.error = () => {};
  try {
    const s2 = makeServer({ store: broken });
    const c = await render(s2.app);
    assert.equal(await s2.server.handleJoin('c1', c.id, c.token), true);
    const before = calls.save ?? 0;
    await s2.server.handleClientEvent('c1', c.id, 'save', {}, 1);
    assert.equal((calls.save ?? 0) - before, 1, 'allowed despite the store error');
  } finally {
    console.error = errors;
  }
});

// ----- Per connection (Rust broker) -----

test('the broker drops frames over the connection limit (with an ack) and closes floods', async () => {
  const { app, server, port } = makeServer(
    { connection: { perSecond: 1, burst: 3, closeAfter: 20 }, join: false },
    false
  );
  const { id, token } = await render(app);
  const ws = new WebSocket(`ws://localhost:${port + 1}/livets-ws`, {
    headers: { Origin: `http://localhost:${port}` }
  });
  const messages: any[] = [];
  ws.on('message', data => messages.push(JSON.parse(String(data))));
  const closed = new Promise<[number, string]>(resolve =>
    ws.on('close', (code, reason) => resolve([code, String(reason)]))
  );
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(JSON.stringify(['j', id, token]));
  for (let i = 0; i < 100 && (server as any).componentConnection.size === 0; i++) await sleep(10);
  // Two tokens left: refs 1 and 2 reach the server, 3 is dropped in Rust and acked there
  for (let ref = 1; ref <= 3; ref++) {
    ws.send(JSON.stringify(['e', id, 'plain', '', false, 'button', ref]));
  }
  for (let i = 0; i < 100 && messages.length < 4; i++) await sleep(10);
  const acks = messages.filter(m => m[0] === 'a').map(m => m[2]);
  assert.deepEqual(acks.sort(), [1, 2, 3]);
  const notice = messages.find(m => m[0] === 't');
  assert.equal(notice?.[1].scope, 'connection');

  for (let i = 0; i < 50; i++) ws.send(JSON.stringify(['h', id, 'plain', {}]));
  assert.deepEqual(await closed, [1008, 'rate limit exceeded']);
});
