/**
 * Async (worker-thread) diffs: threshold selection, per-component ordering
 * when diffs complete out of order, cache consistency, and error fallback.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer, DEFAULT_ASYNC_DIFF_THRESHOLD } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import type { ServerOptions } from '../types';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const instances: Sized[] = [];

/** `?rows=N` sets the size of its HTML; `n` is the changing value. */
class Sized extends LiveView {
  mount() {
    this.setState({ n: 0, rows: Number(this.props.rows ?? 0) });
    instances.push(this);
  }
  render() {
    let rows = '';
    for (let i = 0; i < this.state.rows; i++) rows += `<li>row ${i}</li>`;
    return `<div><span>${this.state.n}</span><ul>${rows}</ul></div>`;
  }
  @Event()
  increment() {
    this.setState({ n: this.state.n + 1 });
  }
  set(n: number) {
    this.setState({ n });
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 47000 + Math.floor(Math.random() * 2000) * 2;

after(async () => {
  for (const s of servers) await s.close();
});

type Sent = Array<[string, any[]]>;

/** A server whose outgoing frames are captured instead of sent. */
function setup(options: Partial<ServerOptions> = {}) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort, ...options });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Sized);
  const sent: Sent = [];
  (server as any).send = (connectionId: string, message: string) => {
    sent.push([connectionId, JSON.parse(message)]);
  };
  const engine = (server as any).rustEngine;
  assert.ok(engine, 'these tests need the native engine');
  const calls = { sync: 0, async: 0 };
  const realSync = engine.renderComponentMessage.bind(engine);
  const realAsync = engine.renderComponentMessageAsync.bind(engine);
  engine.renderComponentMessage = (...a: [string, string, string]) => {
    calls.sync++;
    return realSync(...a);
  };
  engine.renderComponentMessageAsync = (...a: [string, string, string]) => {
    calls.async++;
    return realAsync(...a);
  };
  const open = async (rows = 0) => {
    const html = await (await app.request(`/?rows=${rows}`)).text();
    const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
    const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
    return { id, token, component: instances.at(-1)! };
  };
  return { server, sent, engine, calls, realAsync, open };
}

const patchesFor = (sent: Sent, id: string) =>
  sent.filter(([, f]) => f[0] === 'p' && f[1] === id).map(([, f]) => f);

/** The value of the component's <span> as set by a text patch or full replace. */
function spanValue(frame: any[]): number {
  for (const op of frame[2]) {
    if (op[0] === 't') return Number(op[2]);
    if (op[0] === 'e') return Number(/<span>([^<]*)<\/span>/.exec(op[2])![1]);
  }
  throw new Error(`no value in ${JSON.stringify(frame)}`);
}

test('default threshold is exported and positive', () => {
  assert.ok(DEFAULT_ASYNC_DIFF_THRESHOLD > 0);
  assert.ok(Number.isFinite(DEFAULT_ASYNC_DIFF_THRESHOLD));
});

test('invalid asyncDiffThreshold is rejected', () => {
  for (const bad of [-1, NaN]) {
    assert.throws(
      () => new LiveTSServer({ app: new Hono(), port: 1, asyncDiffThreshold: bad }),
      /asyncDiffThreshold/
    );
  }
});

test('threshold: small diffs stay sync, large ones go async', async () => {
  const threshold = 2000;
  const { server, sent, calls, open } = setup({ asyncDiffThreshold: threshold });
  const small = await open(0);
  const large = await open(200); // ~2.7 KB of HTML
  assert.ok(small.component._render().length < threshold);
  assert.ok(large.component._render().length >= threshold);
  await server.handleJoin('c1', small.id, small.token);
  await server.handleJoin('c2', large.id, large.token);

  calls.sync = calls.async = 0;
  await server.handleClientEvent('c1', small.id, 'increment', {});
  assert.deepEqual(calls, { sync: 1, async: 0 });
  await server.handleClientEvent('c2', large.id, 'increment', {});
  assert.deepEqual(calls, { sync: 1, async: 1 });
  // Both produce the same kind of minimal patch
  const smallOps = patchesFor(sent, small.id).at(-1)![2];
  const largeOps = patchesFor(sent, large.id).at(-1)![2];
  assert.deepEqual(smallOps, largeOps);
  assert.equal(smallOps.length, 1);
  assert.equal(smallOps[0][0], 't');
  assert.equal(smallOps[0][2], '1');
});

test('threshold: 0 makes every diff async, Infinity none', async () => {
  const all = setup({ asyncDiffThreshold: 0 });
  const a = await all.open(0);
  await all.server.handleJoin('c1', a.id, a.token);
  all.calls.sync = all.calls.async = 0;
  await all.server.handleClientEvent('c1', a.id, 'increment', {});
  assert.deepEqual(all.calls, { sync: 0, async: 1 });

  const none = setup({ asyncDiffThreshold: Infinity });
  const b = await none.open(2000);
  await none.server.handleJoin('c1', b.id, b.token);
  none.calls.sync = none.calls.async = 0;
  await none.server.handleClientEvent('c1', b.id, 'increment', {});
  assert.deepEqual(none.calls, { sync: 1, async: 0 });
});

test('ordering: a later diff that finishes first is still sent after the earlier one', async () => {
  const { server, sent, engine, realAsync, open } = setup({ asyncDiffThreshold: 0 });
  const { id, token, component } = await open(0);
  await server.handleJoin('c1', id, token);

  // Diffs finish in reverse order of start: 1st takes 60 ms, 2nd 40, 3rd 20, ...
  let started = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  engine.renderComponentMessageAsync = async (...a: [string, string, string]) => {
    const delay = 60 - 20 * started++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await sleep(Math.max(delay, 0));
    try {
      return await realAsync(...a);
    } finally {
      inFlight--;
    }
  };

  const events = [1, 2, 3].map(ref => server.handleClientEvent('c1', id, 'increment', {}, ref));
  await Promise.all(events);
  assert.deepEqual(patchesFor(sent, id).map(spanValue), [1, 2, 3]);
  assert.deepEqual(
    patchesFor(sent, id).map(f => f[3]),
    [1, 2, 3],
    'refs acked in order'
  );

  // A server-initiated render requested while an event's diff is in flight
  // is diffed against that event's render and sent after it.
  started = 0;
  const e4 = server.handleClientEvent('c1', id, 'increment', {}, 4);
  await sleep(15); // e4's diff (60 ms) is in flight
  component.set(100);
  await e4;
  await sleep(120);
  assert.deepEqual(patchesFor(sent, id).map(spanValue), [1, 2, 3, 4, 100]);
  assert.equal(maxInFlight, 1, "one component's diffs never overlap");
  // The cache holds the last render, so the next diff is against it
  assert.equal((server as any).getCachedHtml(id), component._render());
});

test('ordering: many components with concurrent async diffs stay consistent', async () => {
  const { server, sent, open } = setup({ asyncDiffThreshold: 0 });
  const comps = [];
  for (let i = 0; i < 12; i++) {
    const c = await open(i % 3 === 0 ? 400 : 5);
    await server.handleJoin(`c${i}`, c.id, c.token);
    comps.push(c);
  }
  const events: Promise<void>[] = [];
  for (let round = 0; round < 15; round++) {
    comps.forEach((c, i) => events.push(server.handleClientEvent(`c${i}`, c.id, 'increment', {})));
  }
  await Promise.all(events);
  for (const c of comps) {
    const values = patchesFor(sent, c.id).map(spanValue);
    assert.deepEqual(
      values,
      Array.from({ length: 15 }, (_, k) => k + 1)
    );
    assert.equal((server as any).getCachedHtml(c.id), c.component._render());
  }
});

test('errors: the async engine call rejects with the differ error', async () => {
  const { engine } = setup();
  await assert.rejects(
    engine.renderComponentMessageAsync('x', '<div>a</div>', 'just text'),
    /no root element/
  );
  assert.equal(await engine.renderComponentMessageAsync('x', '<p>a</p>', '<p>a</p>'), null);
});

test('errors: a failing async diff falls back to a full replace', async () => {
  const { server, sent, engine, realAsync, open } = setup({ asyncDiffThreshold: 0 });
  const { id, token, component } = await open(0);
  await server.handleJoin('c1', id, token);
  // A genuine rejection from the native module (input the differ refuses)
  engine.renderComponentMessageAsync = (cid: string, old: string) =>
    realAsync(cid, old, 'just text');
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void warnings.push(a);
  try {
    await server.handleClientEvent('c1', id, 'increment', {}, 9);
  } finally {
    console.warn = warn;
  }
  const last = patchesFor(sent, id).at(-1)!;
  assert.deepEqual(last[2], [['e', '', component._render()]]);
  assert.equal(last[3], 9, 'the fallback frame still acks the event');
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]![1]), /no root element/);
  assert.equal((server as any).getCachedHtml(id), component._render());
});

test('errors: a rejected diff does not break the component queue', async () => {
  const { server, sent, engine, realAsync, open } = setup({ asyncDiffThreshold: 0 });
  const { id, token } = await open(0);
  await server.handleJoin('c1', id, token);
  let fail = true;
  engine.renderComponentMessageAsync = (...a: [string, string, string]) =>
    fail ? Promise.reject(new Error('worker failed')) : realAsync(...a);
  const warn = console.warn;
  console.warn = () => {};
  try {
    await server.handleClientEvent('c1', id, 'increment', {});
  } finally {
    console.warn = warn;
  }
  fail = false;
  await server.handleClientEvent('c1', id, 'increment', {});
  const frames = patchesFor(sent, id);
  assert.equal(frames.at(-2)![2][0][0], 'e', 'failed diff → full replace');
  assert.equal(frames.at(-1)![2].length, 1, 'next diff is minimal again');
  assert.equal(frames.at(-1)![2][0][0], 't');
});
