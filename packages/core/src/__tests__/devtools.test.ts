/**
 * Dev introspection: the ring-buffer core, the MCP endpoint (every tool,
 * called over HTTP), the panel endpoints, the localhost guard, and that
 * production never constructs any of it.
 */
import { test, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import { DevIntrospector, RingBuffer, toJsonSafe } from '../devtools/introspector';
import { isLocalHostname, isLoopbackAddress } from '../devtools/routes';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class Counter extends LiveView {
  static events = ['inc'];
  mount() {
    this.setState({ count: 0, step: Number(this.props.step ?? 1) });
  }
  render() {
    return `<div><span class="count">${this.state.count}</span><button ts-on:click="inc">+</button></div>`;
  }
  inc() {
    this.setState({ count: this.state.count + this.state.step });
  }
  @Event()
  setStep(payload: { target?: { value?: string }; step?: number }) {
    const step = payload.step ?? Number(payload.target?.value);
    this.setState({ step });
  }
  @Event()
  boom() {
    throw new Error('kaboom');
  }
  @Event()
  go() {
    this.navigate('/elsewhere');
  }
  @Event()
  notify() {
    this.pushEvent('toast', { text: 'hi' });
  }
  failLater() {
    this.setTimeout(() => {
      throw new Error('timer failed');
    }, 1);
  }
}

let lastCounter: Counter | undefined;
class TrackedCounter extends Counter {
  mount() {
    super.mount();
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastCounter = this;
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 45000 + Math.floor(Math.random() * 2000) * 2;

after(async () => {
  for (const s of servers) await s.close();
});

type DevtoolsOption = ConstructorParameters<typeof LiveTSServer>[0]['devtools'];
function makeServer(opts: { devtools?: DevtoolsOption } = { devtools: true }) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort, ...opts });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', TrackedCounter, { title: 'Counter page' });
  const sent: Array<[string, unknown[]]> = [];
  (server as any).send = (connectionId: string, message: string) => {
    sent.push([connectionId, JSON.parse(message)]);
  };
  return { app, server, sent };
}

async function renderPage(app: Hono, path = '/') {
  const res = await app.request(path);
  const html = await res.text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  return { id, token, html, component: lastCounter! };
}

let rpcId = 0;
async function rpc(
  app: Hono,
  method: string,
  params?: unknown,
  init: { headers?: Record<string, string>; env?: unknown } = {}
) {
  const res = await app.request(
    '/_livets/mcp',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...init.headers
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params })
    },
    init.env as any
  );
  return {
    status: res.status,
    body: res.status === 200 ? ((await res.json()) as any) : await res.text()
  };
}

/** tools/call → parsed JSON result (or the error text with isError). */
async function callTool(app: Hono, name: string, args: Record<string, unknown> = {}) {
  const { status, body } = await rpc(app, 'tools/call', { name, arguments: args });
  assert.equal(status, 200);
  assert.equal(body.jsonrpc, '2.0');
  const result = body.result;
  assert.ok(result, `tools/call ${name} returned a result: ${JSON.stringify(body)}`);
  const text = result.content[0].text as string;
  return result.isError
    ? { isError: true as const, text }
    : { isError: false as const, data: JSON.parse(text) };
}

// ===== Core =====

describe('RingBuffer', () => {
  test('keeps the newest `capacity` items, oldest first', () => {
    const rb = new RingBuffer<number>(3);
    assert.deepEqual(rb.toArray(), []);
    for (let i = 1; i <= 5; i++) rb.push(i);
    assert.equal(rb.size, 3);
    assert.deepEqual(rb.toArray(), [3, 4, 5]);
    rb.clear();
    assert.deepEqual(rb.toArray(), []);
    assert.throws(() => new RingBuffer(0));
  });
});

describe('toJsonSafe', () => {
  test('handles cycles, functions, maps, sets, dates, bigints and errors', () => {
    const o: any = { a: 1, f: function named() {}, m: new Map([['k', 1]]), s: new Set([1, 2]) };
    o.self = o;
    o.d = new Date(0);
    o.b = 10n;
    o.e = new Error('x');
    o.u = undefined;
    o.n = NaN;
    const safe = toJsonSafe(o) as any;
    assert.equal(safe.self, '[Circular]');
    assert.equal(safe.f, '[Function named]');
    assert.deepEqual(safe.m, { '[Map]': { k: 1 } });
    assert.deepEqual(safe.s, { '[Set]': [1, 2] });
    assert.equal(safe.d, '1970-01-01T00:00:00.000Z');
    assert.equal(safe.b, '10n');
    assert.deepEqual(safe.e, { name: 'Error', message: 'x' });
    assert.equal('u' in safe, false);
    assert.equal(safe.n, 'NaN');
    assert.doesNotThrow(() => JSON.stringify(safe));
  });

  test('a shared (non-cyclic) reference is not reported as circular', () => {
    const shared = { x: 1 };
    assert.deepEqual(toJsonSafe({ a: shared, b: shared }), { a: { x: 1 }, b: { x: 1 } });
  });

  test('caps large values', () => {
    const safe = toJsonSafe({ big: 'x'.repeat(10_000) }, 100) as any;
    assert.equal(safe.truncated, true);
    assert.equal(safe.preview.length, 100);
    assert.ok(safe.totalChars > 10_000);
  });
});

describe('DevIntrospector', () => {
  test('bounds activity per component and merges by seq', () => {
    const dev = new DevIntrospector({ perComponentLimit: 3 });
    dev.componentMounted('a', 'A', '/a', {}, 1, 'http');
    dev.componentMounted('b', 'B', '/b', {}, 1, 'http');
    for (let i = 0; i < 5; i++) dev.record({ componentId: 'a', kind: 'event', name: `e${i}` });
    dev.record({ componentId: 'b', kind: 'event', name: 'only' });
    const a = dev.activity({ componentId: 'a' });
    assert.deepEqual(
      a.map(e => e.name),
      ['e2', 'e3', 'e4']
    );
    const all = dev.activity();
    assert.ok(all.every((e, i) => i === 0 || e.seq > all[i - 1]!.seq));
    assert.equal(dev.getMeta('a')!.eventCount, 5);
    assert.deepEqual(
      dev.activity({ sinceSeq: a[2]!.seq }).map(e => e.name),
      ['only']
    );
    assert.deepEqual(
      dev.activity({ kinds: ['mount'] }).map(e => e.componentId),
      ['b'] // a's mount entry was pushed out of its 3-entry ring
    );
    assert.equal(dev.activity({ limit: 2 }).length, 2);
  });

  test('records errors in a bounded server-wide list', () => {
    const dev = new DevIntrospector({ errorLimit: 2 });
    dev.recordError('a', 'step1', new Error('one'));
    dev.recordError('a', 'step2', new Error('two'));
    dev.recordError('b', 'step3', 'three');
    const errors = dev.errorList();
    assert.deepEqual(
      errors.map(e => e.error),
      ['Error: two', 'three']
    );
    assert.equal(dev.errorList({ componentId: 'b' }).length, 1);
    assert.equal(dev.getMeta('a')!.errorCount, 2);
    assert.ok(errors[0]!.stack?.includes('two'));
  });

  test('evicts unmounted components first when full', () => {
    const dev = new DevIntrospector({ maxComponents: 2 });
    dev.componentMounted('a', 'A', '/', {}, 0, 'http');
    dev.componentMounted('b', 'B', '/', {}, 0, 'http');
    dev.componentUnmounted('a');
    dev.componentMounted('c', 'C', '/', {}, 0, 'http');
    assert.equal(dev.getMeta('a'), undefined);
    assert.ok(dev.getMeta('b'));
    assert.ok(dev.getMeta('c'));
    dev.componentMounted('d', 'D', '/', {}, 0, 'http');
    assert.equal(dev.componentIds().length, 2);
  });
});

describe('localhost checks', () => {
  test('loopback addresses and local hostnames', () => {
    assert.ok(isLoopbackAddress('127.0.0.1'));
    assert.ok(isLoopbackAddress('::1'));
    assert.ok(isLoopbackAddress('::ffff:127.0.0.1'));
    assert.ok(!isLoopbackAddress('10.0.0.2'));
    assert.ok(isLocalHostname('localhost'));
    assert.ok(isLocalHostname('app.localhost'));
    assert.ok(isLocalHostname('[::1]'));
    assert.ok(isLocalHostname('127.0.0.1'));
    assert.ok(!isLocalHostname('evil.com'));
    assert.ok(!isLocalHostname('localhost.evil.com'));
  });
});

// ===== Off / production =====

describe('dev tools off', () => {
  test('in production nothing is constructed, routed or injected', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const warn = console.warn;
    console.warn = () => {};
    try {
      const { app, server } = makeServer();
      assert.equal(server.getDevtools(), undefined);
      assert.equal((server as any).introspector, undefined);
      assert.equal((await app.request('/_livets/mcp', { method: 'POST' })).status, 404);
      assert.equal((await app.request('/_livets/devtools.js')).status, 404);
      const { html } = await renderPage(app);
      assert.ok(!html.includes('livets-devtools'));
    } finally {
      process.env.NODE_ENV = prev;
      console.warn = warn;
    }
  });

  test('devtools: false and LIVETS_DEVTOOLS=0 turn it off in dev', async () => {
    const off = makeServer({ devtools: false });
    assert.equal(off.server.getDevtools(), undefined);
    assert.equal((await off.app.request('/_livets/mcp', { method: 'POST' })).status, 404);

    const prev = process.env.LIVETS_DEVTOOLS;
    process.env.LIVETS_DEVTOOLS = '0';
    try {
      const env = makeServer({});
      assert.equal(env.server.getDevtools(), undefined);
    } finally {
      if (prev === undefined) delete process.env.LIVETS_DEVTOOLS;
      else process.env.LIVETS_DEVTOOLS = prev;
    }
  });

  test('on by default in dev; panel: false keeps MCP but no loader', async () => {
    const def = makeServer({});
    assert.ok(def.server.getDevtools());
    const noPanel = makeServer({ devtools: { panel: false } });
    const { html } = await renderPage(noPanel.app);
    assert.ok(!html.includes('livets-devtools-badge'));
    assert.equal((await rpc(noPanel.app, 'ping')).status, 200);
  });

  test('mcp: false keeps the panel but serves no MCP endpoint', async () => {
    const noMcp = makeServer({ devtools: { mcp: false } });
    assert.equal((await rpc(noMcp.app, 'ping')).status, 404);
    const { html } = await renderPage(noMcp.app);
    assert.match(html, /livets-devtools-badge/);
    assert.equal((await noMcp.app.request('/_livets/devtools/api/components')).status, 200);
  });
});

// ===== MCP protocol =====

describe('MCP endpoint', () => {
  test('initialize, notifications, ping, tools/list', async () => {
    const { app } = makeServer();
    const init = await rpc(app, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' }
    });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, '2025-06-18');
    assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } });
    assert.equal(init.body.result.serverInfo.name, 'livets-dev');
    assert.match(init.body.result.instructions, /list_components/);

    const unknownVersion = await rpc(app, 'initialize', { protocolVersion: '1999-01-01' });
    assert.equal(unknownVersion.body.result.protocolVersion, '2025-11-25');

    const note = await app.request('/_livets/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    });
    assert.equal(note.status, 202);
    assert.equal(await note.text(), '');

    assert.deepEqual((await rpc(app, 'ping')).body.result, {});

    const list = await rpc(app, 'tools/list');
    const names = list.body.result.tools.map((t: any) => t.name).sort();
    assert.deepEqual(names, [
      'dispatch_event',
      'get_component_html',
      'get_component_state',
      'get_errors',
      'get_recent_activity',
      'list_components',
      'list_routes'
    ]);
    for (const tool of list.body.result.tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(tool.description.length > 80, `${tool.name} has an agent-grade description`);
    }
  });

  test('JSON-RPC errors: unknown method, unknown tool, bad JSON, batch', async () => {
    const { app } = makeServer();
    assert.equal((await rpc(app, 'nope')).body.error.code, -32601);
    const unknownTool = await rpc(app, 'tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknownTool.body.error.code, -32602);
    assert.match(unknownTool.body.error.message, /list_components/);

    const bad = await app.request('/_livets/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json'
    });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as any).error.code, -32700);

    const batch = await app.request('/_livets/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' }
      ])
    });
    const body = (await batch.json()) as any[];
    assert.equal(body.length, 1);
    assert.equal(body[0].id, 1);
  });

  test('only local, same-site JSON POSTs are answered', async () => {
    const { app } = makeServer();
    assert.equal(
      (await rpc(app, 'ping', undefined, { headers: { Host: 'evil.com' } })).status,
      403
    );
    assert.equal(
      (await rpc(app, 'ping', undefined, { headers: { Origin: 'https://evil.com' } })).status,
      403
    );
    assert.equal(
      (await rpc(app, 'ping', undefined, { headers: { Origin: 'http://localhost:3000' } })).status,
      200
    );
    assert.equal(
      (
        await rpc(app, 'ping', undefined, {
          env: { incoming: { socket: { remoteAddress: '192.168.1.20' } } }
        })
      ).status,
      403
    );
    assert.equal(
      (
        await rpc(app, 'ping', undefined, {
          env: { incoming: { socket: { remoteAddress: '::ffff:127.0.0.1' } } }
        })
      ).status,
      200
    );
    const form = await app.request('/_livets/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    });
    assert.equal(form.status, 415);
    const get = await app.request('/_livets/mcp');
    assert.equal(get.status, 405);
  });
});

// ===== MCP tools =====

describe('MCP tools', () => {
  test('list_routes', async () => {
    const { app } = makeServer();
    const r = await callTool(app, 'list_routes');
    assert.deepEqual(r.isError ? r.text : r.data.routes, [
      { path: '/', className: 'TrackedCounter', title: 'Counter page' }
    ]);
  });

  test('list_components shows status, route, props and connections', async () => {
    const { app, server } = makeServer();
    const empty = await callTool(app, 'list_components');
    assert.ok(!empty.isError);
    assert.deepEqual(empty.data.components, []);

    const { id, token } = await renderPage(app, '/?step=3');
    let r = await callTool(app, 'list_components');
    assert.ok(!r.isError);
    assert.equal(r.data.components.length, 1);
    const c = r.data.components[0];
    assert.equal(c.componentId, id);
    assert.equal(c.className, 'TrackedCounter');
    assert.equal(c.route, '/');
    assert.deepEqual(c.props, { step: '3' });
    assert.equal(c.status, 'waiting-for-join');

    await server.handleJoin('conn-1', id, token);
    r = await callTool(app, 'list_components', { route: '/' });
    assert.ok(!r.isError);
    assert.equal(r.data.components[0].status, 'joined');
    assert.equal(r.data.components[0].connectionId, 'conn-1');
    assert.deepEqual(r.data.connections, [{ connectionId: 'conn-1', componentIds: [id] }]);

    const other = await callTool(app, 'list_components', { route: '/other' });
    assert.ok(!other.isError);
    assert.equal(other.data.components.length, 0);
  });

  test('get_component_state returns state, props and the valid handlers', async () => {
    const { app } = makeServer();
    const { id } = await renderPage(app, '/?step=2');
    const r = await callTool(app, 'get_component_state', { componentId: id.slice(0, 8) });
    assert.ok(!r.isError);
    assert.equal(r.data.componentId, id);
    assert.deepEqual(r.data.state, { count: 0, step: 2 });
    assert.deepEqual(r.data.props, { step: '2' });
    assert.deepEqual(r.data.eventHandlers, ['boom', 'go', 'inc', 'notify', 'setStep']);
  });

  test('get_component_html returns the last rendered HTML', async () => {
    const { app } = makeServer();
    const { id } = await renderPage(app);
    const r = await callTool(app, 'get_component_html', { componentId: id });
    assert.ok(!r.isError);
    assert.match(r.data.html, new RegExp(`data-livets-id="${id}"`));
    assert.match(r.data.html, /<span class="count">0<\/span>/);
  });

  test('unknown or missing componentId is a tool error that lists live components', async () => {
    const { app } = makeServer();
    const { id } = await renderPage(app);
    const r = await callTool(app, 'get_component_state', { componentId: 'does-not-exist' });
    assert.ok(r.isError);
    assert.match(r.text, /Unknown componentId/);
    assert.ok(r.text.includes(id));
    const missing = await callTool(app, 'get_component_html', {});
    assert.ok(missing.isError);
    assert.match(missing.text, /componentId/);
  });

  test('dispatch_event on a joined component patches the browser and records timings', async () => {
    const { app, server, sent } = makeServer();
    const { id, token } = await renderPage(app);
    await server.handleJoin('conn-1', id, token);
    sent.length = 0;

    const r = await callTool(app, 'dispatch_event', { componentId: id, event: 'inc' });
    assert.ok(!r.isError, r.isError ? r.text : '');
    assert.equal(r.data.ok, true);
    assert.deepEqual(r.data.state, { count: 1, step: 1 });
    assert.match(r.data.html, /<span class="count">1<\/span>/);
    const event = r.data.activity.find((a: any) => a.kind === 'event');
    assert.equal(event.name, 'inc');
    assert.equal(event.source, 'devtools');
    assert.equal(typeof event.handlerMs, 'number');
    assert.equal(typeof event.renderMs, 'number');
    assert.equal(typeof event.diffMs, 'number');
    assert.ok(event.patchCount >= 1);
    assert.ok(event.patchBytes > 0);
    assert.ok(Array.isArray(event.patches));
    // the joined browser got the patch
    const patch = sent.find(([conn, f]) => conn === 'conn-1' && f[0] === 'p');
    assert.ok(patch, 'patch frame sent to the joined connection');
  });

  test('dispatch_event with value or payload reaches the handler', async () => {
    const { app } = makeServer();
    const { id } = await renderPage(app);
    let r = await callTool(app, 'dispatch_event', {
      componentId: id,
      event: 'setStep',
      value: '5'
    });
    assert.ok(!r.isError);
    assert.equal(r.data.state.step, 5);
    r = await callTool(app, 'dispatch_event', {
      componentId: id,
      event: 'setStep',
      payload: { step: 9 }
    });
    assert.ok(!r.isError);
    assert.equal(r.data.state.step, 9);
    const bad = await callTool(app, 'dispatch_event', {
      componentId: id,
      event: 'setStep',
      payload: [1]
    });
    assert.ok(bad.isError);
  });

  test('dispatch_event before any join makes the first join replace the root', async () => {
    const { app, server, sent } = makeServer();
    const { id, token } = await renderPage(app);
    const r = await callTool(app, 'dispatch_event', { componentId: id, event: 'inc' });
    assert.ok(!r.isError);
    assert.equal(sent.length, 0, 'nothing is sent without a browser');
    await server.handleJoin('conn-1', id, token);
    const frame = sent.find(([, f]) => f[0] === 'p')![1] as any[];
    assert.deepEqual(frame[2][0].slice(0, 2), ['e', '']);
    assert.match(frame[2][0][2], /<span class="count">1<\/span>/);
  });

  test('dispatch_event with an unknown handler lists the valid ones', async () => {
    const { app } = makeServer();
    const { id } = await renderPage(app);
    const r = await callTool(app, 'dispatch_event', { componentId: id, event: 'incremnt' });
    assert.ok(r.isError);
    assert.match(r.text, /no event handler 'incremnt'/);
    assert.match(r.text, /boom, go, inc, notify, setStep/);
  });

  test('a throwing handler: dispatch_event ok=false, get_errors has the stack', async () => {
    const { app } = makeServer();
    const { id } = await renderPage(app);
    const err = console.error;
    console.error = () => {};
    try {
      const r = await callTool(app, 'dispatch_event', { componentId: id, event: 'boom' });
      assert.ok(!r.isError);
      assert.equal(r.data.ok, false);
    } finally {
      console.error = err;
    }
    const errors = await callTool(app, 'get_errors', { componentId: id });
    assert.ok(!errors.isError);
    assert.equal(errors.data.errors.length, 1);
    const e = errors.data.errors[0];
    assert.equal(e.name, "event 'boom'");
    assert.equal(e.error, 'Error: kaboom');
    assert.match(e.stack, /kaboom/);
    assert.equal(typeof errors.data.lastSeq, 'number');
  });

  test('get_errors: rejected client events and timer errors', async () => {
    const { app, server } = makeServer();
    const { id, token, component } = await renderPage(app);
    await server.handleJoin('conn-1', id, token);
    const warn = console.warn;
    const err = console.error;
    console.warn = () => {};
    console.error = () => {};
    try {
      await server.handleClientEvent('conn-1', id, 'incremnt', {});
      component.failLater();
      await sleep(20);
    } finally {
      console.warn = warn;
      console.error = err;
    }
    const r = await callTool(app, 'get_errors');
    assert.ok(!r.isError);
    const [rejected, timer] = r.data.errors;
    assert.match(rejected.error, /Rejected event 'incremnt'/);
    assert.match(rejected.message, /Valid handlers: boom, go, inc, notify, setStep/);
    assert.match(timer.name, /setTimeout/);
    assert.equal(timer.error, 'Error: timer failed');
  });

  test('get_recent_activity: kinds, limit, sinceSeq, navigation and pushes', async () => {
    const { app, server } = makeServer();
    const { id, token } = await renderPage(app);
    await server.handleJoin('conn-1', id, token);
    await server.handleClientEvent('conn-1', id, 'inc', {
      type: 'inc',
      target: { tagName: 'button', value: '', checked: false, dataset: {} }
    });
    await server.handleClientEvent('conn-1', id, 'notify', {});
    await server.handleClientEvent('conn-1', id, 'go', {});

    const all = await callTool(app, 'get_recent_activity', { componentId: id });
    assert.ok(!all.isError);
    const kinds = all.data.activity.map((a: any) => a.kind);
    assert.deepEqual(kinds, ['mount', 'join', 'event', 'push', 'event', 'event', 'navigate']);
    const inc = all.data.activity[2];
    assert.equal(inc.source, 'client');
    assert.equal(inc.payload.target.tagName, 'button');
    assert.equal(all.data.activity[3].name, 'toast');
    assert.deepEqual(all.data.activity[3].payload, { text: 'hi' });
    assert.equal(all.data.activity[6].name, '/elsewhere');

    const events = await callTool(app, 'get_recent_activity', { kinds: ['event'], limit: 2 });
    assert.ok(!events.isError);
    assert.deepEqual(
      events.data.activity.map((a: any) => a.name),
      ['notify', 'go']
    );

    const since = await callTool(app, 'get_recent_activity', { sinceSeq: inc.seq });
    assert.ok(!since.isError);
    assert.equal(since.data.activity[0].seq, inc.seq + 1);

    const badKinds = await callTool(app, 'get_recent_activity', { kinds: 'event' });
    assert.ok(badKinds.isError);
  });

  test('server-initiated renders and unmounts are recorded', async () => {
    const { app, server } = makeServer();
    const { id, token, component } = await renderPage(app);
    await server.handleJoin('conn-1', id, token);
    (component as any).setState({ count: 42 });
    // Queued behind the server render, so it resolves once that has run
    await new Promise(r => setImmediate(r));
    await (server as any).enqueueComponentTask(id, 'test', async () => {});
    await server.handleLeave('conn-1', id);
    const r = await callTool(app, 'get_recent_activity', { componentId: id });
    assert.ok(!r.isError);
    const kinds = r.data.activity.map((a: any) => a.kind);
    assert.deepEqual(kinds.slice(-3), ['render', 'leave', 'unmount']);
    const render = r.data.activity.find((a: any) => a.kind === 'render');
    assert.match(render.source, /server/);
    assert.equal(render.patchCount, 1);

    // gone from live queries, still in the log
    const state = await callTool(app, 'get_component_state', { componentId: id });
    assert.ok(state.isError);
    assert.match(state.text, /no longer mounted/);
    const listed = await callTool(app, 'list_components', { includeUnmounted: true });
    assert.ok(!listed.isError);
    assert.equal(listed.data.components[0].status, 'unmounted');
  });
});

// ===== Panel endpoints =====

describe('panel', () => {
  test('dev pages carry the loader; the panel script and data endpoints answer', async () => {
    const { app, server } = makeServer();
    const { id, token, html } = await renderPage(app);
    assert.match(html, /livets-devtools-badge/);
    assert.match(html, /\/_livets\/devtools\.js/);
    await server.handleJoin('conn-1', id, token);
    await server.handleClientEvent('conn-1', id, 'inc', {});

    const script = await app.request('/_livets/devtools.js');
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type') ?? '', /javascript/);
    assert.match(await script.text(), /__livetsDevtools/);

    const list = (await (await app.request('/_livets/devtools/api/components')).json()) as any;
    assert.equal(list.components[0].componentId, id);

    const detail = (await (
      await app.request(`/_livets/devtools/api/component/${id}?sinceSeq=0`)
    ).json()) as any;
    assert.equal(detail.mounted, true);
    assert.deepEqual(detail.state, { count: 1, step: 1 });
    assert.ok(detail.activity.some((a: any) => a.kind === 'event' && a.name === 'inc'));
    const newer = (await (
      await app.request(`/_livets/devtools/api/component/${id}?sinceSeq=${detail.lastSeq}`)
    ).json()) as any;
    assert.deepEqual(newer.activity, []);

    const foreign = await app.request('/_livets/devtools/api/components', {
      headers: { Origin: 'https://evil.example' }
    });
    assert.equal(foreign.status, 403);
  });
});
