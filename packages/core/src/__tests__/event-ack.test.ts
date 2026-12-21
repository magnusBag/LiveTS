import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let lastInstance: Acker | undefined;

class Acker extends LiveView {
  mount() {
    this.setState({ count: 0 });
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastInstance = this;
  }
  render() {
    return `<div><span>${this.state.count}</span></div>`;
  }
  @Event()
  increment() {
    this.setState({ count: this.state.count + 1 });
  }
  @Event()
  noop() {}
  payloads: unknown[] = [];
  @Event()
  record(payload: unknown) {
    this.payloads.push(payload);
  }
  @Event()
  boom() {
    throw new Error('handler failed (expected by test)');
  }
  @Event()
  async slow() {
    await sleep(20);
    this.setState({ count: this.state.count + 1 });
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 45000 + Math.floor(Math.random() * 2000) * 2;

after(async () => {
  for (const s of servers) await s.close();
});

/** A server whose outgoing frames are captured instead of sent. */
async function setup() {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Acker);
  const sent: Array<[string, unknown[]]> = [];
  (server as any).send = (connectionId: string, message: string) => {
    sent.push([connectionId, JSON.parse(message)]);
  };
  const html = await (await app.request('/')).text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  return { server, sent, id, token, component: lastInstance! };
}

const frames = (sent: Array<[string, unknown[]]>, kind: string) =>
  sent.filter(([, f]) => f[0] === kind).map(([, f]) => f);

test('ack: a patch frame carries the ref as its 4th element', async () => {
  const { server, sent, id, token } = await setup();
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'increment', {}, 5);
  const patches = frames(sent, 'p');
  assert.equal(patches.length, 1);
  assert.equal(patches[0]![1], id);
  assert.equal(patches[0]![3], 5);
  assert.equal(frames(sent, 'a').length, 0, 'no separate ack when the patch carried it');
});

test('ack: no patch → ["a", id, ref]', async () => {
  const { server, sent, id, token } = await setup();
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'noop', {}, 6);
  assert.deepEqual(frames(sent, 'a'), [['a', id, 6]]);
  assert.equal(frames(sent, 'p').length, 0);
});

test('ack: a throwing handler is still acknowledged', async () => {
  const { server, sent, id, token } = await setup();
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'boom', {}, 7);
  assert.deepEqual(frames(sent, 'a'), [['a', id, 7]]);
});

test('ack: rejected events are acknowledged (not joined, not allowed, unknown component)', async () => {
  const { server, sent, id, token, component } = await setup();
  await server.handleClientEvent('c1', id, 'increment', {}, 1); // not joined yet
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c2', id, 'increment', {}, 2); // other connection
  await server.handleClientEvent('c1', id, '_unmount', {}, 3); // not an allowed handler
  await server.handleClientEvent('c1', 'no-such-component', 'increment', {}, 4);
  assert.deepEqual(
    sent.filter(([, f]) => f[0] === 'a'),
    [
      ['c1', ['a', id, 1]],
      ['c2', ['a', id, 2]],
      ['c1', ['a', id, 3]],
      ['c1', ['a', 'no-such-component', 4]]
    ]
  );
  assert.deepEqual(frames(sent, 'r'), [['r']], 'unknown component still reloads');
  assert.equal((component as any).state.count, 0);
});

test('ack: old clients without a ref get plain 3-element patch frames and no acks', async () => {
  const { server, sent, id, token } = await setup();
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'increment', {});
  await server.handleClientEvent('c1', id, 'noop', {});
  await server.handleClientEvent('c1', id, 'boom', {});
  const patches = frames(sent, 'p');
  assert.equal(patches.length, 1);
  assert.equal(patches[0]!.length, 3);
  assert.equal(frames(sent, 'a').length, 0);
});

test('ack: invalid refs passed to handleClientEvent are ignored', async () => {
  const { server, sent, id, token } = await setup();
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'noop', {}, -1);
  await server.handleClientEvent('c1', id, 'noop', {}, 1.5);
  assert.equal(frames(sent, 'a').length, 0);
});

test('ack: queued events are acknowledged in order, each after its own handler', async () => {
  const { server, sent, id, token } = await setup();
  await server.handleJoin('c1', id, token);
  await Promise.all([
    server.handleClientEvent('c1', id, 'slow', {}, 10),
    server.handleClientEvent('c1', id, 'noop', {}, 11),
    server.handleClientEvent('c1', id, 'slow', {}, 12)
  ]);
  const refs = sent.map(([, f]) => (f[0] === 'p' ? f[3] : f[2]));
  assert.deepEqual(refs, [10, 11, 12]);
});

test('ack: refs from raw wire frames (7th element) round-trip; 6-element frames still work', async () => {
  const { server, sent, id, token } = await setup();
  const frame = (...rest: unknown[]) => JSON.stringify(['e', id, ...rest]);
  const handle = (raw: string) => (server as any).handleClientFrame('c1', raw);
  await handle(JSON.stringify(['j', id, token]));
  await handle(frame('increment', '', false, 'button', 21));
  await handle(frame('noop', '', false, 'button', 22));
  await handle(frame('increment', '', false, 'button'));
  await handle(frame('noop', '', false, 'button', -5)); // malformed: dropped
  assert.deepEqual(
    sent.map(([, f]) => [f[0], f.length, f[0] === 'p' ? f[3] : f[2]]),
    [
      ['p', 4, 21],
      ['a', 3, 22],
      ['p', 3, undefined]
    ]
  );
});

test('event meta (8th element) reaches handlers as key + modifiers; frames without it stay unchanged', async () => {
  const { server, sent, id, token, component } = await setup();
  const frame = (...rest: unknown[]) => JSON.stringify(['e', id, ...rest]);
  const handle = (raw: string) => (server as any).handleClientFrame('c1', raw);
  await handle(JSON.stringify(['j', id, token]));
  await handle(frame('record', 'ab', false, 'input', 31, { key: 'Enter', shiftKey: true }));
  await handle(frame('record', '', false, 'button', 32));
  await handle(frame('record', '', false, 'input', 33, { key: 1 })); // malformed: dropped
  assert.deepEqual(component.payloads, [
    {
      type: 'record',
      target: { tagName: 'input', value: 'ab', checked: false, dataset: {} },
      key: 'Enter',
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      metaKey: false
    },
    {
      type: 'record',
      target: { tagName: 'button', value: '', checked: false, dataset: {} }
    }
  ]);
  assert.deepEqual(
    sent.map(([, f]) => f[2]),
    [31, 32]
  );
});
