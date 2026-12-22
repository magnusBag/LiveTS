/**
 * Render skipping (no-op updates), coalescing of updates into one render, and
 * the escape hatches (forceRender, static alwaysRender).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import type { ServerOptions } from '../types';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const nextTurn = () => new Promise(r => setImmediate(r));

// Something render() reads that is not state: needs forceRender/alwaysRender
let banner = 'hello';
let lastInstance: Skippy | undefined;
const renders = new Map<string, number>();

class Skippy extends LiveView {
  mount() {
    // Development checks (#18) call render() twice; these tests count calls
    this._setChecks(false);
    this.setState({ n: 0, items: [] as string[] });
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastInstance = this;
  }
  render() {
    renders.set(this.componentId, (renders.get(this.componentId) ?? 0) + 1);
    const items = (this.state.items as string[]).map(i => `<li>${i}</li>`).join('');
    return `<div><p>${banner}</p><span>${this.state.n}</span><ul>${items}</ul></div>`;
  }
  // Public wrappers so tests can drive the protected API
  set(n: number) {
    this.setState({ n });
  }
  force() {
    this.forceRender();
  }
  push(item: string) {
    // In-place mutation, then setState with the same array reference
    (this.state.items as string[]).push(item);
    this.setState({ items: this.state.items });
  }
  hookPush(name: string) {
    this.pushEvent(name, {});
  }
  @Event()
  inc() {
    this.setState({ n: this.state.n + 1 });
  }
  @Event()
  same() {
    this.setState({ n: this.state.n });
  }
  @Event()
  nothing() {}
  @Event()
  many() {
    for (let i = 0; i < 10; i++) this.setState({ n: this.state.n + 1 });
  }
  @Event()
  bannerOnly() {
    banner = 'changed';
  }
  @Event()
  bannerForced() {
    banner = 'forced';
    this.forceRender();
  }
  @Event()
  pushItem() {
    this.push('x');
  }
  @Event()
  goSomewhere() {
    this.navigate('/elsewhere');
  }
  @Event()
  async slow() {
    await sleep(20);
    this.setState({ n: this.state.n + 1 });
  }
}

class AlwaysRenders extends Skippy {
  static alwaysRender = true;
}

const servers: LiveTSServer[] = [];
let nextPort = 47000 + Math.floor(Math.random() * 1000) * 2;

after(async () => {
  for (const s of servers) await s.close();
});

type Sent = Array<[string, unknown[]]>;

async function joined(
  Component: typeof Skippy = Skippy,
  opts: Partial<Omit<ServerOptions, 'app'>> = {}
) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort, ...opts });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Component);
  const sent: Sent = [];
  (server as any).send = (connectionId: string, message: string) => {
    sent.push([connectionId, JSON.parse(message)]);
  };
  banner = 'hello';
  const html = await (await app.request('/')).text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  assert.equal(await server.handleJoin('c1', id, token), true);
  sent.length = 0;
  const component = lastInstance!;
  const rendersSince = (() => {
    const base = renders.get(id)!;
    return () => renders.get(id)! - base;
  })();
  // Resolves once every server render requested so far has run. It queues an
  // empty task behind them, so it does not depend on how fast the machine is.
  const settled = async () => {
    await nextTurn();
    await (server as any).enqueueComponentTask(id, 'test', async () => {});
  };
  return { server, sent, id, component, rendersSince, settled };
}

const kinds = (sent: Sent) => sent.map(([, f]) => f[0]);
const patches = (sent: Sent) => sent.filter(([, f]) => f[0] === 'p').map(([, f]) => f);

// ----- skipping no-op updates -----

test('a handler that sets equal state skips render and diff but still acks', async () => {
  const { server, sent, id, rendersSince } = await joined();
  await server.handleClientEvent('c1', id, 'same', {}, 1);
  assert.equal(rendersSince(), 0, 'render() was not called');
  assert.deepEqual(
    sent.map(([, f]) => f),
    [['a', id, 1]]
  );
});

test('a handler that changes nothing skips the render; no ref means no frame at all', async () => {
  const { server, sent, id, rendersSince } = await joined();
  await server.handleClientEvent('c1', id, 'nothing', {});
  assert.equal(rendersSince(), 0);
  assert.equal(sent.length, 0);
});

test('a handler that changes state renders and the patch carries the ref', async () => {
  const { server, sent, id, rendersSince } = await joined();
  await server.handleClientEvent('c1', id, 'inc', {}, 2);
  assert.equal(rendersSince(), 1);
  const p = patches(sent);
  assert.equal(p.length, 1);
  assert.equal(p[0]![3], 2);
  assert.equal(kinds(sent).includes('a'), false);
});

test('setState back to the rendered value counts as no change', async () => {
  const { server, sent, id, component, rendersSince, settled } = await joined();
  component.set(5);
  component.set(0); // back to what was rendered last
  await settled();
  assert.equal(rendersSince(), 0);
  assert.equal(sent.length, 0);
  await server.handleClientEvent('c1', id, 'nothing', {}, 3);
  assert.deepEqual(kinds(sent), ['a']);
});

test('a timer/pub-sub style no-op update renders nothing and sends nothing', async () => {
  const { sent, component, rendersSince, settled } = await joined();
  component.set(0);
  await settled();
  assert.equal(rendersSince(), 0);
  assert.equal(sent.length, 0);
});

test('an array mutated in place and passed to setState still renders', async () => {
  const { server, sent, id, component, settled } = await joined();
  await server.handleClientEvent('c1', id, 'pushItem', {}, 4);
  assert.equal(patches(sent).length, 1);
  assert.match(JSON.stringify(sent), /x/);
  // Outside an event too
  sent.length = 0;
  component.push('y');
  await settled();
  assert.equal(patches(sent).length, 1);
});

test('navigate() from a handler that changes no state: ack, then the navigate frame', async () => {
  const { server, sent, id, rendersSince } = await joined();
  await server.handleClientEvent('c1', id, 'goSomewhere', {}, 5);
  assert.equal(rendersSince(), 0);
  assert.deepEqual(kinds(sent), ['a', 'n']);
});

// ----- escape hatches -----

test('render reading a module variable: skipped unless forceRender() is called', async () => {
  const { server, sent, id, rendersSince } = await joined();
  await server.handleClientEvent('c1', id, 'bannerOnly', {}, 6);
  assert.equal(rendersSince(), 0, 'not state: skipped (documented)');
  assert.deepEqual(kinds(sent), ['a']);

  sent.length = 0;
  await server.handleClientEvent('c1', id, 'bannerForced', {}, 7);
  assert.equal(rendersSince(), 1);
  const p = patches(sent);
  assert.equal(p.length, 1);
  assert.match(JSON.stringify(p[0]), /forced/);
  assert.equal(p[0]![3], 7);
});

test('forceRender() outside an event pushes a patch', async () => {
  const { sent, component, rendersSince, settled } = await joined();
  banner = 'from a timer';
  component.force();
  component.force();
  await settled();
  assert.equal(rendersSince(), 1);
  const p = patches(sent);
  assert.equal(p.length, 1);
  assert.match(JSON.stringify(p[0]), /from a timer/);
  // The flag is cleared by the render
  component.set(0);
  await settled();
  assert.equal(rendersSince(), 1);
});

test('static alwaysRender = true renders on every event', async () => {
  const { server, sent, id, rendersSince } = await joined(AlwaysRenders);
  await server.handleClientEvent('c1', id, 'nothing', {}, 8);
  assert.equal(rendersSince(), 1);
  assert.deepEqual(kinds(sent), ['a'], 'same HTML: no patch, ack');
  sent.length = 0;
  await server.handleClientEvent('c1', id, 'bannerOnly', {}, 9);
  assert.equal(patches(sent).length, 1);
  assert.match(JSON.stringify(sent), /changed/);
});

// ----- coalescing -----

test('N setState calls in one handler: one render, one patch frame', async () => {
  const { server, sent, id, component, rendersSince } = await joined();
  await server.handleClientEvent('c1', id, 'many', {}, 10);
  assert.equal(rendersSince(), 1);
  assert.equal(component['state'].n, 10);
  assert.equal(sent.length, 1);
  assert.equal(patches(sent)[0]![3], 10);
});

test('N setState calls in one tick outside an event: one render, one frame', async () => {
  const { sent, component, rendersSince, settled } = await joined();
  for (let i = 1; i <= 20; i++) component.set(i);
  await settled();
  assert.equal(rendersSince(), 1);
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0]), /20/);
});

test('updates from separate callbacks in the same event-loop turn are coalesced', async () => {
  const { sent, component, rendersSince, settled } = await joined();
  // e.g. several pub/sub messages delivered by an adapter, one callback each
  await nextTurn();
  for (let i = 1; i <= 5; i++) setImmediate(() => component.set(i));
  await nextTurn(); // the callbacks run
  await settled();
  assert.equal(rendersSince(), 1);
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0]), /5/);
});

test('renderBatchMs coalesces updates spread over the window into one frame', async () => {
  const { sent, component, rendersSince, settled } = await joined(Skippy, { renderBatchMs: 40 });
  component.set(1);
  await nextTurn();
  component.set(2);
  await nextTurn();
  component.set(3);
  assert.equal(sent.length, 0, 'still inside the window');
  await sleep(60);
  await settled();
  assert.equal(rendersSince(), 1);
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0]), /3/);
  // A later update opens a new window
  component.set(4);
  await sleep(60);
  await settled();
  assert.equal(sent.length, 2);
});

test('renderBatchMs does not delay client events', async () => {
  const { server, sent, id } = await joined(Skippy, { renderBatchMs: 1000 });
  const t0 = Date.now();
  await server.handleClientEvent('c1', id, 'inc', {}, 11);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(patches(sent).length, 1);
});

test('a pending server render is skipped when a client event already rendered the change', async () => {
  const { server, sent, id, component, rendersSince, settled } = await joined(Skippy, {
    renderBatchMs: 20
  });
  component.set(7); // schedules a server render in 20 ms
  await server.handleClientEvent('c1', id, 'inc', {}, 12); // renders n = 8 now
  await sleep(40);
  await settled();
  assert.equal(rendersSince(), 1);
  assert.deepEqual(kinds(sent), ['p']);
  assert.match(JSON.stringify(sent[0]), /8/);
});

test('a hook push after setState is still sent after that render, with batching', async () => {
  const { sent, component, settled } = await joined(Skippy, { renderBatchMs: 15 });
  component.set(3);
  component.hookPush('after-render');
  await sleep(40);
  await settled();
  assert.deepEqual(kinds(sent), ['p', 'h']);
});

// ----- ordering -----

test('client events keep their order and every ref is acked once', async () => {
  const { server, sent, id, rendersSince } = await joined();
  await Promise.all([
    server.handleClientEvent('c1', id, 'slow', {}, 21),
    server.handleClientEvent('c1', id, 'nothing', {}, 22),
    server.handleClientEvent('c1', id, 'inc', {}, 23),
    server.handleClientEvent('c1', id, 'same', {}, 24),
    server.handleClientEvent('c1', id, 'inc', {}, 25)
  ]);
  assert.equal(rendersSince(), 3);
  const refs = sent.map(([, f]) => (f[0] === 'p' ? f[3] : f[2]));
  assert.deepEqual(kinds(sent), ['p', 'a', 'p', 'a', 'p']);
  assert.deepEqual(refs, [21, 22, 23, 24, 25]);
  assert.match(JSON.stringify(sent.at(-1)), /3/);
});
