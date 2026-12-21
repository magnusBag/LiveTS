import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import { encodeDevErrorFrame } from '../protocol';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const errorLog = join(mkdtempSync(join(tmpdir(), 'livets-dev-errors-')), 'errors.jsonl');

class Faulty extends LiveView {
  mount() {
    this.setState({ broken: false, count: 0 });
  }
  render() {
    if (this.state.broken) throw new Error('render exploded (expected by test)');
    return `<div><span>${this.state.count}</span></div>`;
  }
  @Event()
  boom() {
    throw new Error('handler failed (expected by test)');
  }
  @Event()
  breakRender() {
    this.setState({ broken: true });
  }
  @Event()
  increment() {
    this.setState({ count: this.state.count + 1 });
  }
}

class BrokenOnLoad extends LiveView {
  mount() {}
  render(): string {
    throw new Error('initial render failed <script>');
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 47000 + Math.floor(Math.random() * 2000) * 2;

after(async () => {
  for (const s of servers) await s.close();
});

/** Silences console output of the code under test, returning what was logged. */
function captureConsole() {
  const logged: string[] = [];
  const orig = { error: console.error, warn: console.warn };
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => logged.push(args.map(String).join(' '));
  return {
    logged,
    restore: () => Object.assign(console, orig)
  };
}

async function setup(dev: boolean) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort, dev, errorLog });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Faulty);
  server.registerComponent('/broken', BrokenOnLoad);
  const sent: unknown[][] = [];
  (server as any).send = (_connectionId: string, message: string) => {
    sent.push(JSON.parse(message));
  };
  const html = await (await app.request('/')).text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  await server.handleJoin('c1', id, token);
  sent.length = 0;
  return { server, app, sent, id };
}

const kinds = (sent: unknown[][]) => sent.map(f => f[0]);

test('dev defaults to NODE_ENV !== production', () => {
  const prev = process.env.NODE_ENV;
  const make = (dev?: boolean) => {
    const server = new LiveTSServer({ app: new Hono(), port: nextPort, dev });
    nextPort += 2;
    servers.push(server);
    return server;
  };
  try {
    process.env.NODE_ENV = 'production';
    assert.equal(make().dev, false);
    process.env.NODE_ENV = 'development';
    assert.equal(make().dev, true);
    assert.equal(make(false).dev, false);
  } finally {
    if (prev === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prev;
  }
});

test('dev: a throwing handler sends an "x" frame with stack, then the ack', async () => {
  const { server, sent, id } = await setup(true);
  const con = captureConsole();
  try {
    await server.handleClientEvent('c1', id, 'boom', {}, 7);
  } finally {
    con.restore();
  }
  assert.deepEqual(kinds(sent), ['x', 'a']);
  const err = sent[0]![1] as Record<string, unknown>;
  assert.equal(err.kind, 'handler');
  assert.equal(err.componentId, id);
  assert.equal(err.component, 'Faulty');
  assert.equal(err.event, 'boom');
  assert.equal(
    err.message,
    "Error in Faulty handler for event 'boom': handler failed (expected by test)"
  );
  assert.equal(err.code, 'LTS0002');
  assert.equal(err.title, 'Error in event handler');
  assert.match(String(err.fix), /handler/);
  assert.match(String(err.docs), /errors\.md#lts0002$/);
  assert.match(String(err.file), /dev-errors\.test\.ts:\d+:\d+$/);
  assert.match(String(err.stack), /handler failed[\s\S]*dev-errors\.test/);
  assert.deepEqual(sent[1], ['a', id, 7]);
  assert.ok(con.logged.some(l => l.includes("[LTS0002] Error in Faulty handler for event 'boom'")));
});

test('prod: a throwing handler sends only the ack (no message, no stack)', async () => {
  const { server, sent, id } = await setup(false);
  const con = captureConsole();
  try {
    await server.handleClientEvent('c1', id, 'boom', {}, 7);
    await server.handleClientEvent('c1', id, 'breakRender', {}, 8);
    await server.handleClientEvent('c1', id, 'nope', {}, 9);
  } finally {
    con.restore();
  }
  assert.deepEqual(sent, [
    ['a', id, 7],
    ['a', id, 8],
    ['a', id, 9]
  ]);
  const wire = JSON.stringify(sent);
  assert.ok(!wire.includes('expected by test') && !wire.includes('stack'));
  // The server log still has the details
  assert.ok(con.logged.some(l => l.includes('handler failed')));
});

test('dev: a throwing render is reported as kind "render"', async () => {
  const { server, sent, id } = await setup(true);
  const con = captureConsole();
  try {
    await server.handleClientEvent('c1', id, 'breakRender', {}, 3);
  } finally {
    con.restore();
  }
  assert.deepEqual(kinds(sent), ['x', 'a']);
  const err = sent[0]![1] as Record<string, unknown>;
  assert.equal(err.kind, 'render');
  assert.equal(err.event, 'breakRender');
  assert.equal(err.code, 'LTS0003');
  assert.match(String(err.message), /render exploded \(expected by test\)/);
  assert.ok(
    con.logged.some(l => l.includes("[LTS0003] Error in Faulty render after event 'breakRender'"))
  );
});

test('dev: an event without an allowlisted handler names the fix', async () => {
  const { server, sent, id } = await setup(true);
  const con = captureConsole();
  try {
    await server.handleClientEvent('c1', id, 'incremnet', {}, 4);
  } finally {
    con.restore();
  }
  assert.deepEqual(kinds(sent), ['x', 'a']);
  const err = sent[0]![1] as Record<string, unknown>;
  assert.equal(err.kind, 'event-not-allowed');
  assert.equal(err.event, 'incremnet');
  assert.equal(err.stack, undefined);
  assert.equal(err.code, 'LTS0001');
  assert.match(String(err.fix), /@Event\(\)/);
  assert.deepEqual(err.options, ['boom', 'breakRender', 'increment']);
  assert.equal(err.optionsLabel, 'Valid handlers on Faulty');
  assert.equal(err.didYouMean, 'increment');
  const log = con.logged.join('\n');
  assert.match(log, /\[LTS0001\] Faulty has no event handler 'incremnet'/);
  assert.match(log, /static events/);
  assert.match(log, /this\.on\('incremnet'/);
  assert.match(
    log,
    /Valid handlers on Faulty: boom, breakRender, increment\. Did you mean 'increment'\?/
  );
  assert.match(log, /Docs: https:\/\/\S+errors\.md#lts0001/);
});

test('dev: the event queue keeps working after an error', async () => {
  const { server, sent, id } = await setup(true);
  const con = captureConsole();
  try {
    await server.handleClientEvent('c1', id, 'boom', {}, 1);
  } finally {
    con.restore();
  }
  sent.length = 0;
  await server.handleClientEvent('c1', id, 'increment', {}, 2);
  assert.deepEqual(kinds(sent), ['p']);
  assert.equal(sent[0]![3], 2);
});

test('unknown component on join: reload frame and a log naming the fix', async () => {
  const { server, sent } = await setup(true);
  const con = captureConsole();
  try {
    await server.handleJoin('c2', 'missing-id', 'not-a-token');
  } finally {
    con.restore();
  }
  assert.deepEqual(sent, [['r']]);
  assert.ok(con.logged.some(l => /\[LTS0203\] Unknown component missing-id[\s\S]*secret/.test(l)));
});

test('initial render error: dev shows the error page, prod a bare 500', async () => {
  const dev = await setup(true);
  const prod = await setup(false);
  const con = captureConsole();
  let devBody: string, prodBody: string;
  try {
    const devRes = await dev.app.request('/broken');
    const prodRes = await prod.app.request('/broken');
    assert.equal(devRes.status, 500);
    assert.equal(prodRes.status, 500);
    devBody = await devRes.text();
    prodBody = await prodRes.text();
  } finally {
    con.restore();
  }
  assert.match(devBody, /BrokenOnLoad failed to render/);
  assert.match(devBody, /initial render failed &lt;script&gt;/);
  assert.equal(prodBody, 'Internal Server Error');
  assert.ok(con.logged.some(l => l.includes('[LTS0004] Error rendering BrokenOnLoad for /broken')));
});

test('encodeDevErrorFrame omits absent optional fields', () => {
  assert.equal(
    encodeDevErrorFrame({ kind: 'render', componentId: 'a', component: 'B', message: 'm' }),
    '["x",{"kind":"render","componentId":"a","component":"B","message":"m"}]'
  );
});
