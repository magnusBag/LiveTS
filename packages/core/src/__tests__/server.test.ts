import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const log: string[] = [];
let lastInstance: Counter | undefined;

class Counter extends LiveView {
  unmounted = false;
  mount() {
    this.setState({ count: 0 });
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastInstance = this;
  }
  render() {
    return `<div><span>${this.state.count}</span></div>`;
  }
  unmount() {
    this.unmounted = true;
  }
  @Event()
  increment() {
    this.setState({ count: this.state.count + 1 });
  }
  @Event()
  async slow(payload: any) {
    const tag = payload?.target?.value;
    log.push(`start:${tag}`);
    const before = this.state.count;
    await sleep(20);
    this.setState({ count: before + 1 });
    log.push(`end:${tag}`);
  }
  get count(): number {
    return this.state.count;
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 41000 + Math.floor(Math.random() * 2000) * 2;

function makeServer(opts: { joinTimeoutMs?: number; reconnectGraceMs?: number } = {}) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort, ...opts });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Counter, {
    title: '</title><script>x</script>',
    meta: { 'a"': 'b"<' }
  });
  return { app, server };
}

after(async () => {
  for (const s of servers) await s.close();
});

async function render(app: Hono, query = '') {
  const res = await app.request(`/${query}`);
  const html = await res.text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  return { res, html, id, token, component: lastInstance! };
}

test('?id= query is ignored; id is a server UUID; layout is escaped; no CORS', async () => {
  const { app } = makeServer();
  const { res, html, id } = await render(
    app,
    '?id=' + encodeURIComponent('x"><script>alert(1)</script>')
  );
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(!html.includes('<script>x</script>'));
  assert.ok(html.includes('<title>&lt;/title&gt;&lt;script&gt;x&lt;/script&gt;</title>'));
  assert.ok(html.includes('<meta name="a&quot;" content="b&quot;&lt;">'));
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('handleJoin accepts the rendered token and rejects bad ones', async () => {
  const { app, server } = makeServer();
  const { id, token } = await render(app);
  assert.equal(await server.handleJoin('c1', id, 'bogus'), false);
  assert.equal(await server.handleJoin('c1', id, token.slice(1)), false);
  assert.equal(await server.handleJoin('c1', 'not-a-component', token), false);
  assert.equal(await server.handleJoin('c1', id, token), true);
  assert.equal(await server.handleJoin('c1', id, token), true, 'idempotent');
  assert.equal(await server.handleJoin('c2', id, token), false, 'bound to another live connection');
});

test('events are rejected unless the component is joined on that connection', async () => {
  const { app, server } = makeServer();
  const { id, token, component } = await render(app);
  await server.handleClientEvent('c1', id, 'increment', {});
  assert.equal(component.count, 0);
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c2', id, 'increment', {});
  assert.equal(component.count, 0);
  await server.handleClientEvent('c1', id, 'increment', {});
  assert.equal(component.count, 1);
  await server.handleClientEvent('c1', id, '_unmount', {});
  assert.equal(component.isMounted(), true);
});

test('events for one component are processed serially', async () => {
  const { app, server } = makeServer();
  const { id, token, component } = await render(app);
  await server.handleJoin('c1', id, token);
  log.length = 0;
  await Promise.all([
    server.handleClientEvent('c1', id, 'slow', { target: { value: 'a' } }),
    server.handleClientEvent('c1', id, 'slow', { target: { value: 'b' } }),
    server.handleClientEvent('c1', id, 'slow', { target: { value: 'c' } })
  ]);
  assert.deepEqual(log, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  assert.equal(component.count, 3);
});

test('components never joined are reaped after joinTimeoutMs', async () => {
  const { app, server } = makeServer({ joinTimeoutMs: 30 });
  const { component } = await render(app);
  assert.equal(server.getStats().activeComponents, 1);
  await sleep(60);
  assert.equal(server.getStats().activeComponents, 0);
  assert.equal(component.unmounted, true);
});

test('components are unmounted when their connection closes', async () => {
  const { app, server } = makeServer({ reconnectGraceMs: 0 });
  const { id, token, component } = await render(app);
  await server.handleJoin('c1', id, token);
  await (server as any).handleBrokerEvent(JSON.stringify({ type: 'Closed', connection_id: 'c1' }));
  await sleep(0);
  assert.equal(server.getStats().activeComponents, 0);
  assert.equal(component.unmounted, true);
  // A later join re-mounts a fresh instance from the token's signed descriptor
  assert.equal(await server.handleJoin('c2', id, token), true);
  assert.notEqual(lastInstance, component);
  assert.equal(lastInstance!.getComponentId(), id);
});

test('a reconnecting client can re-join within reconnectGraceMs', async () => {
  const { app, server } = makeServer({ reconnectGraceMs: 50 });
  const { id, token, component } = await render(app);
  await server.handleJoin('c1', id, token);
  await (server as any).handleBrokerEvent(JSON.stringify({ type: 'Closed', connection_id: 'c1' }));
  assert.equal(await server.handleJoin('c2', id, token), true);
  await sleep(80);
  assert.equal(server.getStats().activeComponents, 1);
  assert.equal(component.unmounted, false);
});

test('close() unmounts everything and clears timers', async () => {
  const { app, server } = makeServer();
  const { component } = await render(app);
  await server.close();
  assert.equal(server.getStats().activeComponents, 0);
  assert.equal(component.unmounted, true);
});

// ===== Client hooks: ["h", ...] frames and LiveView.pushEvent =====

let lastHookInstance: HookFixture | undefined;

class HookFixture extends LiveView {
  received: unknown[] = [];
  mount() {
    this.setState({ n: 0 });
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastHookInstance = this;
  }
  render() {
    return `<div><span>${this.state.n}</span></div>`;
  }
  @Event()
  point(payload: unknown) {
    this.received.push(payload);
    this.setState({ n: this.state.n + 1 });
  }
  @Event()
  feed() {
    this.pushEvent('data', { v: 1 });
    this.setState({ n: this.state.n + 1 });
    this.pushEvent('data', { v: 2 });
  }
  /** Not allowlisted: must never be callable from a hook. */
  secret() {
    this.received.push('secret');
  }
  push(name: string, payload: unknown) {
    this.pushEvent(name, payload);
  }
}

function makeHookServer() {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/hooks', HookFixture);
  const sent: Array<[string, unknown]> = [];
  (server as any).send = (connectionId: string, message: string) =>
    sent.push([connectionId, JSON.parse(message)]);
  const frame = (connectionId: string, f: unknown[]) =>
    (server as any).handleClientFrame(connectionId, JSON.stringify(f)) as Promise<void>;
  return { app, server, sent, frame };
}

async function renderHooks(app: Hono) {
  const html = await (await app.request('/hooks')).text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  return { id, token, component: lastHookInstance! };
}

test('hook events are rejected unless the component is joined on that connection', async () => {
  const { app, server, frame } = makeHookServer();
  const { id, token, component } = await renderHooks(app);
  await frame('c1', ['h', id, 'point', { x: 1 }]);
  assert.deepEqual(component.received, [], 'unjoined connection');
  await server.handleJoin('c1', id, token);
  await frame('c2', ['h', id, 'point', { x: 2 }]);
  assert.deepEqual(component.received, [], 'joined by another connection');
  await frame('c1', ['h', id, 'point', { x: [3, 'a|"b"'] }]);
  await frame('c1', ['h', id, 'point', 7]);
  assert.deepEqual(component.received, [{ x: [3, 'a|"b"'] }, 7], 'payload passed as-is');
});

test('hook events only reach allowlisted handlers', async () => {
  const { app, server, frame } = makeHookServer();
  const { id, token, component } = await renderHooks(app);
  await server.handleJoin('c1', id, token);
  for (const name of ['secret', 'push', 'pushEvent', '_mount', 'mount', 'render', 'handleEvent']) {
    await frame('c1', ['h', id, name, {}]);
  }
  assert.deepEqual(component.received, []);
  assert.equal(component.isMounted(), true);
  // Malformed hook frames are dropped.
  await frame('c1', ['h', id, 'point']);
  await frame('c1', ['h', id, '', {}]);
  await frame('c1', ['h', id, 'point', 1, 2]);
  assert.deepEqual(component.received, []);
});

test('hook events run in the per-component queue and are re-rendered', async () => {
  const { app, server, sent, frame } = makeHookServer();
  const { id, token, component } = await renderHooks(app);
  await server.handleJoin('c1', id, token);
  await Promise.all([
    frame('c1', ['h', id, 'point', 1]),
    server.handleClientEvent('c1', id, 'point', { target: {} }),
    frame('c1', ['h', id, 'point', 3])
  ]);
  assert.equal(component.received.length, 3);
  assert.deepEqual(component.received[2], 3);
  const patches = sent.filter(([, m]) => (m as unknown[])[0] === 'p');
  assert.equal(patches.length, 3);
});

test("pushEvent during a handler is sent after that event's patch frame", async () => {
  const { app, server, sent } = makeHookServer();
  const { id, token } = await renderHooks(app);
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'feed', {});
  assert.deepEqual(
    sent.map(([conn, m]) => [conn, (m as unknown[])[0]]),
    [
      ['c1', 'p'],
      ['c1', 'h'],
      ['c1', 'h']
    ]
  );
  assert.deepEqual(sent[1]![1], ['h', id, 'data', { v: 1 }]);
  assert.deepEqual(sent[2]![1], ['h', id, 'data', { v: 2 }]);
});

test('pushEvent outside events goes to the joined connection, and is dropped when unjoined', async () => {
  const { app, server, sent } = makeHookServer();
  const { id, token, component } = await renderHooks(app);
  component.push('data', [1]);
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(sent, [], 'not joined yet: dropped');
  await server.handleJoin('c1', id, token);
  sent.length = 0; // the join sync may send a patch; only hook frames matter here
  component.push('data', [2]);
  component.push('data', undefined);
  // Outside events, pushes go through the component queue (sent asynchronously)
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(sent, [
    ['c1', ['h', id, 'data', [2]]],
    ['c1', ['h', id, 'data', null]]
  ]);
  await (server as any).handleBrokerEvent(JSON.stringify({ type: 'Closed', connection_id: 'c1' }));
  component.push('data', [3]);
  await new Promise(r => setTimeout(r, 5));
  assert.equal(sent.length, 2, 'connection closed: dropped');
  assert.throws(() => component.push('', 1));
});
