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
