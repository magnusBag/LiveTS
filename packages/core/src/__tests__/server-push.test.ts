/**
 * Server-initiated updates: setState outside client events, managed timers,
 * pub/sub, and their lifecycle (cleanup on destroy, reconnect re-sync).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import { InMemoryPubSub, type PubSubAdapter, type PubSubHandler } from '../pubsub';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let lastInstance: Pushy | undefined;
const renders = new Map<string, number>();

class Pushy extends LiveView {
  log: string[] = [];
  mount() {
    this.setState({ n: 0 });
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastInstance = this;
  }
  render() {
    renders.set(this.componentId, (renders.get(this.componentId) ?? 0) + 1);
    return `<div><span>${this.state.n}</span></div>`;
  }
  // Public wrappers so tests can drive the protected API
  set(n: number) {
    this.setState({ n });
  }
  get n(): number {
    return this.state.n;
  }
  every(ms: number, fn: () => void | Promise<void>) {
    return this.setInterval(fn, ms);
  }
  once(ms: number, fn: () => void | Promise<void>) {
    return this.setTimeout(fn, ms);
  }
  cancel(handle: ReturnType<typeof setTimeout> | undefined) {
    this.clearTimer(handle);
  }
  listen(topic: string, fn: (payload: unknown) => void) {
    return this.subscribe(topic, fn);
  }
  shout(topic: string, payload: unknown) {
    return this.broadcast(topic, payload);
  }
  counts() {
    return this._resourceCounts();
  }
  // Cross-feature: hook pushes and navigation from outside events
  hookPush(name: string, payload: unknown) {
    this.pushEvent(name, payload);
  }
  goTo(path: string) {
    this.navigate(path);
  }
  @Event()
  async slow() {
    this.log.push('slow:start');
    await sleep(30);
    this.setState({ n: this.state.n + 1 });
    this.log.push('slow:end');
  }
  @Event()
  go() {
    this.navigate('/next');
  }
  @Event()
  bump() {
    this.setState({ n: this.state.n + 1 });
    this.setState({ n: this.state.n + 1 });
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 43000 + Math.floor(Math.random() * 2000) * 2;

function makeServer(
  opts: { reconnectGraceMs?: number; pubsub?: PubSubAdapter; secret?: string } = {}
) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort, ...opts });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Pushy);
  const sent: Array<[string, unknown[]]> = [];
  (server as any).send = (connectionId: string, message: string) => {
    sent.push([connectionId, JSON.parse(message)]);
  };
  return { app, server, sent };
}

after(async () => {
  for (const s of servers) await s.close();
});

async function render(app: Hono) {
  const res = await app.request('/');
  const html = await res.text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  return { id, token, component: lastInstance! };
}

async function joined(opts: Parameters<typeof makeServer>[0] = {}) {
  const ctx = makeServer(opts);
  const r = await render(ctx.app);
  assert.equal(await ctx.server.handleJoin('c1', r.id, r.token), true);
  ctx.sent.length = 0;
  return { ...ctx, ...r };
}

const patchFrames = (sent: Array<[string, unknown[]]>) => sent.filter(([, f]) => f[0] === 'p');

// ----- setState outside events -----

test('setState outside an event pushes one batched patch frame', async () => {
  const { component, sent, id } = await joined();
  // Counts render() calls; the dev pure-render check renders twice
  component._setChecks(false);
  const before = renders.get(id)!;
  component.set(1);
  component.set(2);
  component.set(3);
  assert.equal(sent.length, 0, 'nothing is sent synchronously');
  await sleep(10);
  const frames = patchFrames(sent);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]![0], 'c1');
  assert.equal(frames[0]![1][1], id);
  assert.ok(JSON.stringify(frames[0]![1]).includes('3'));
  // one render for the push (+1 for the cache-less old html is not needed: cached)
  assert.equal(renders.get(id)! - before, 1);
});

test('setState during a client event causes no extra push', async () => {
  const { server, component, sent, id } = await joined();
  await server.handleClientEvent('c1', id, 'bump', {});
  await sleep(10);
  assert.equal(component.n, 2);
  assert.equal(patchFrames(sent).length, 1, 'only the event render is sent');
});

test('server renders wait for an in-flight event (same queue)', async () => {
  const { server, component, sent, id } = await joined();
  const order: string[] = [];
  (server as any).send = (_c: string, message: string) => {
    order.push(`send:${JSON.parse(message)[2][0]?.[2] ?? ''}`);
    sent.push(['c1', JSON.parse(message)]);
  };
  const event = server.handleClientEvent('c1', id, 'slow', {});
  await sleep(5);
  // Mid-handler: the handler has not finished, a timer-driven setState arrives
  component.log.push('external');
  component.set(100);
  await event;
  await sleep(10);
  assert.deepEqual(component.log, ['slow:start', 'external', 'slow:end']);
  // The event's render already includes both changes (100 + 1); no extra push
  assert.equal(component.n, 101);
  assert.equal(patchFrames(sent).length, 1);
  assert.ok(order[0]!.includes('101'));
});

test('a server render queued behind an event runs after it', async () => {
  const { server, component, sent, id } = await joined();
  const event = server.handleClientEvent('c1', id, 'slow', {});
  await event;
  component.set(50); // after the event finished: a separate push
  await sleep(10);
  const frames = patchFrames(sent);
  assert.equal(frames.length, 2);
  assert.ok(JSON.stringify(frames[1]![1]).includes('50'));
});

test('setState before the component is joined only updates state; join syncs it', async () => {
  const { app, server, sent } = makeServer();
  const { id, token, component } = await render(app);
  component.set(7);
  await sleep(10);
  assert.equal(sent.length, 0);
  assert.equal(await server.handleJoin('c1', id, token), true);
  const frames = patchFrames(sent);
  assert.equal(frames.length, 1);
  assert.ok(JSON.stringify(frames[0]![1]).includes('7'));
});

test('a first join with unchanged state sends nothing; repeat join is a no-op', async () => {
  const { app, server, sent } = makeServer();
  const { id, token } = await render(app);
  assert.equal(await server.handleJoin('c1', id, token), true);
  assert.equal(await server.handleJoin('c1', id, token), true);
  assert.equal(sent.length, 0);
});

test('pushes are skipped while disconnected; rejoin replaces the root with current HTML', async () => {
  const { server, component, sent, id, token } = await joined({ reconnectGraceMs: 1000 });
  await (server as any).handleBrokerEvent(JSON.stringify({ type: 'Closed', connection_id: 'c1' }));
  component.set(42);
  await sleep(10);
  assert.equal(sent.length, 0, 'nothing pushed to a closed connection');
  assert.equal(await server.handleJoin('c2', id, token), true);
  assert.equal(sent.length, 1);
  const [conn, frame] = sent[0]!;
  assert.equal(conn, 'c2');
  assert.equal(frame[0], 'p');
  const patches = frame[2] as string[][];
  assert.equal(patches.length, 1);
  assert.equal(patches[0]![0], 'e');
  assert.equal(patches[0]![1], '');
  assert.match(patches[0]![2]!, /<span>42<\/span>/);
  assert.match(patches[0]![2]!, new RegExp(`data-livets-id="${id}"`));
  // And pushes resume on the new connection
  component.set(43);
  await sleep(10);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]![0], 'c2');
});

test('a failing send does not throw out of a timer', async () => {
  const { server, component } = await joined();
  const realBroker = (server as any).rustBroker;
  (server as any).rustBroker = {
    sendToConnection() {
      throw new Error('Send failed: connection closed');
    },
    stop: async () => {}
  };
  delete (server as any).send; // use the real send(), which catches
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    component.once(1, () => component.set(9));
    await sleep(20);
  } finally {
    console.error = origError;
    (server as any).rustBroker = realBroker;
  }
  assert.equal(component.n, 9);
  assert.equal(errors.length, 1);
});

// ----- managed timers -----

test('setInterval ticks push updates and setTimeout fires once', async () => {
  const { component, sent } = await joined();
  let ticks = 0;
  const h = component.every(5, () => {
    ticks++;
    component.set(ticks);
  });
  let fired = 0;
  component.once(5, () => {
    fired++;
  });
  await sleep(40);
  component.cancel(h);
  const at = ticks;
  await sleep(20);
  assert.ok(at >= 3, `ticked ${at} times`);
  assert.equal(ticks, at, 'clearTimer stops the interval');
  assert.equal(fired, 1);
  assert.ok(patchFrames(sent).length >= 3);
  assert.deepEqual(component.counts(), { timers: 0, subscriptions: 0, presences: 0 });
});

test('timer callback errors are caught and logged; the interval keeps running', async () => {
  const { component } = await joined();
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let calls = 0;
  try {
    const h = component.every(5, () => {
      calls++;
      throw new Error('boom');
    });
    component.once(5, async () => {
      throw new Error('async boom');
    });
    await sleep(30);
    component.cancel(h);
  } finally {
    console.error = origError;
  }
  assert.ok(calls >= 2);
  assert.ok(errors.length >= 3);
});

test('timers are cleared when the component is destroyed (reaped after disconnect)', async () => {
  const { server, component } = await joined({ reconnectGraceMs: 20 });
  let ticks = 0;
  component.every(5, () => {
    ticks++;
    component.set(ticks);
  });
  component.once(500, () => {
    ticks += 1000;
  });
  assert.equal(server.getStats().timers, 2);
  await (server as any).handleBrokerEvent(JSON.stringify({ type: 'Closed', connection_id: 'c1' }));
  await sleep(50);
  assert.equal(server.getStats().activeComponents, 0);
  assert.equal(server.getStats().timers, 0);
  assert.deepEqual(component.counts(), { timers: 0, subscriptions: 0, presences: 0 });
  const at = ticks;
  await sleep(30);
  assert.equal(ticks, at, 'no ticks after destroy');
  // New timers on a destroyed component are refused
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(
      component.every(5, () => {}),
      undefined
    );
  } finally {
    console.warn = origWarn;
  }
});

test('timers started in mount are cleared if mount fails', async () => {
  let ticks = 0;
  class Broken extends LiveView {
    mount() {
      this.setInterval(() => {
        ticks++;
      }, 5);
      throw new Error('mount failed');
    }
    render() {
      return '<div></div>';
    }
  }
  const origError = console.error;
  console.error = () => {};
  try {
    const app = new Hono();
    const server = new LiveTSServer({ app, port: nextPort });
    nextPort += 2;
    servers.push(server);
    server.registerComponent('/broken', Broken);
    const res = await app.request('/broken');
    assert.equal(res.status, 500);
    await sleep(30);
  } finally {
    console.error = origError;
  }
  assert.equal(ticks, 0);
});

// ----- pub/sub -----

test('components receive broadcasts from other components and from the server', async () => {
  const { app, server, sent } = makeServer();
  const a = await render(app);
  const b = await render(app);
  await server.handleJoin('ca', a.id, a.token);
  await server.handleJoin('cb', b.id, b.token);
  sent.length = 0;
  const got: unknown[] = [];
  a.component.listen('room', p => {
    got.push(['a', p]);
    a.component.set(Number(p));
  });
  b.component.listen('room', p => {
    got.push(['b', p]);
    b.component.set(Number(p));
  });
  await sleep(5);
  await a.component.shout('room', 5);
  await sleep(10);
  assert.deepEqual(got, [
    ['a', 5],
    ['b', 5]
  ]);
  assert.deepEqual(
    patchFrames(sent)
      .map(([c]) => c)
      .sort(),
    ['ca', 'cb']
  );
  await server.broadcast('room', 6);
  await sleep(10);
  assert.equal(a.component.n, 6);
  assert.equal(b.component.n, 6);
});

test('subscriptions are removed when the component is destroyed', async () => {
  const pubsub = new InMemoryPubSub();
  const { server, component } = await joined({ pubsub, reconnectGraceMs: 0 });
  let got = 0;
  component.listen('t', () => got++);
  component.listen('t2', () => got++);
  await sleep(5);
  assert.equal(pubsub.subscriberCount(), 2);
  assert.equal(server.getStats().subscriptions, 2);
  await (server as any).handleBrokerEvent(JSON.stringify({ type: 'Closed', connection_id: 'c1' }));
  await sleep(10);
  assert.equal(server.getStats().activeComponents, 0);
  assert.equal(pubsub.subscriberCount(), 0);
  await server.broadcast('t', 1);
  await sleep(5);
  assert.equal(got, 0);
});

test('unsubscribe early stops delivery', async () => {
  const pubsub = new InMemoryPubSub();
  const { component, server } = await joined({ pubsub });
  let got = 0;
  const off = component.listen('t', () => got++);
  await sleep(5);
  await server.broadcast('t', 1);
  await sleep(5);
  off();
  await sleep(5);
  await server.broadcast('t', 2);
  await sleep(5);
  assert.equal(got, 1);
  assert.equal(pubsub.subscriberCount('t'), 0);
});

test('a custom async adapter is used for subscribe/publish/unsubscribe', async () => {
  const calls: string[] = [];
  const inner = new InMemoryPubSub();
  const adapter: PubSubAdapter = {
    async publish(topic, payload) {
      calls.push(`publish:${topic}`);
      // Simulate a network hop that serializes the payload
      inner.publish(topic, JSON.parse(JSON.stringify(payload)));
    },
    async subscribe(topic, handler: PubSubHandler) {
      calls.push(`subscribe:${topic}`);
      await sleep(5);
      const off = inner.subscribe(topic, handler);
      return async () => {
        calls.push(`unsubscribe:${topic}`);
        off();
      };
    }
  };
  const { server, component } = await joined({ pubsub: adapter, reconnectGraceMs: 0 });
  assert.equal(server.getPubSub(), adapter);
  const got: unknown[] = [];
  component.listen('news', p => got.push(p));
  await sleep(20);
  await server.broadcast('news', { title: 'hi' });
  await sleep(5);
  assert.deepEqual(got, [{ title: 'hi' }]);
  await (server as any).handleBrokerEvent(JSON.stringify({ type: 'Closed', connection_id: 'c1' }));
  await sleep(10);
  assert.deepEqual(calls, ['subscribe:news', 'publish:news', 'unsubscribe:news']);
});

test('a subscription still pending when the component is destroyed is undone', async () => {
  let unsubscribed = 0;
  const adapter: PubSubAdapter = {
    publish() {},
    async subscribe() {
      await sleep(20);
      return () => {
        unsubscribed++;
      };
    }
  };
  const { server, component } = await joined({ pubsub: adapter, reconnectGraceMs: 0 });
  component.listen('slow', () => {});
  await (server as any).handleBrokerEvent(JSON.stringify({ type: 'Closed', connection_id: 'c1' }));
  await sleep(40);
  assert.equal(unsubscribed, 1);
});

test('handler errors are logged and do not affect other subscribers', async () => {
  const { app, server } = makeServer();
  const a = await render(app);
  const b = await render(app);
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let got = 0;
  try {
    a.component.listen('x', () => {
      throw new Error('bad handler');
    });
    b.component.listen('x', () => got++);
    await sleep(5);
    await server.broadcast('x', null);
    await sleep(5);
  } finally {
    console.error = origError;
  }
  assert.equal(got, 1);
  assert.equal(errors.length, 1);
});

test('broadcast and subscribe need a server; a publish error does not reject', async () => {
  class Bare extends Pushy {}
  const bare = new Bare();
  assert.throws(() => bare.listen('t', () => {}), /needs a component rendered by a LiveTSServer/);
  const { component } = await joined({
    pubsub: {
      publish() {
        throw new Error('down');
      },
      subscribe: () => () => {}
    }
  });
  const origError = console.error;
  console.error = () => {};
  try {
    await component.shout('t', 1); // resolves
  } finally {
    console.error = origError;
  }
});

// ----- Interplay with client hooks and navigation -----

test('a hook push from a timer arrives after the render its setState requested', async () => {
  const { component, sent } = await joined();
  component.once(1, () => {
    component.set(42);
    component.hookPush('points', { v: 1 });
  });
  await sleep(30);
  const kinds = sent.map(([, f]) => f[0]);
  assert.deepEqual(kinds, ['p', 'h']);
});

test('a hook push outside events to an unjoined component is dropped', async () => {
  const ctx = makeServer();
  const r = await render(ctx.app);
  r.component.hookPush('points', {});
  await sleep(10);
  assert.equal(ctx.sent.length, 0);
});

test('navigate() from a timer is sent without waiting for a client event', async () => {
  const { component, sent } = await joined();
  component.once(1, () => {
    component.set(7);
    component.goTo('/next');
  });
  await sleep(30);
  const kinds = sent.map(([, f]) => f[0]);
  assert.deepEqual(kinds, ['p', 'n']);
  assert.deepEqual(sent[1]![1], ['n', { to: '/next', kind: 'live' }]);
});

test('navigate() from a timer without a state change still navigates', async () => {
  const { component, sent } = await joined();
  component.once(1, () => component.goTo('/elsewhere'));
  await sleep(30);
  assert.deepEqual(
    sent.map(([, f]) => f),
    [['n', { to: '/elsewhere', kind: 'live' }]]
  );
});

// ----- Interplay with restart recovery -----

test('a component recovered on another node still pushes server updates and hook events', async () => {
  const secret = 'x'.repeat(48);
  const a = makeServer({ secret });
  const b = makeServer({ secret });
  const r = await render(a.app); // rendered on A, never joined there
  assert.equal(await b.server.handleJoin('c9', r.id, r.token), true, 'B re-mounts it');
  const recovered = lastInstance!;
  assert.notEqual(recovered, r.component);
  assert.equal(recovered.getComponentId(), r.id);
  b.sent.length = 0;

  recovered.once(1, () => {
    recovered.set(5);
    recovered.hookPush('points', { v: 5 });
  });
  await sleep(30);
  assert.deepEqual(
    b.sent.map(([conn, f]) => [conn, f[0], f[1]]),
    [
      ['c9', 'p', r.id],
      ['c9', 'h', r.id]
    ]
  );
});

// ----- Interplay with loading states (event refs) -----

test('an event that navigates is acked before the navigation frame', async () => {
  const { server, sent, id } = await joined();
  await server.handleClientEvent('c1', id, 'go', {}, 5);
  assert.deepEqual(
    sent.map(([, f]) => f),
    [
      ['a', id, 5],
      ['n', { to: '/next', kind: 'live' }]
    ]
  );
});

test('a patched event carries its ref and sends nothing else', async () => {
  const { server, sent, id } = await joined();
  await server.handleClientEvent('c1', id, 'bump', {}, 3);
  await sleep(10);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]![1][0], 'p');
  assert.equal(sent[0]![1][3], 3);
});
