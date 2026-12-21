import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';

let lastInstance: Page | undefined;

class Page extends LiveView {
  unmounted = false;
  mount() {
    this.setState({ count: 0 });
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastInstance = this;
  }
  render() {
    return `<main><span>${this.state.count}</span></main>`;
  }
  unmount() {
    this.unmounted = true;
  }
  @Event()
  go() {
    this.setState({ count: this.state.count + 1 });
    this.navigate('/list?x=1', { replace: true });
  }
  @Event()
  leave() {
    this.redirect('https://example.test/done');
  }
  @Event()
  bad() {
    this.navigate('//evil.test/');
  }
  @Event()
  fails() {
    this.navigate('/never');
    throw new Error('boom');
  }
  @Event()
  plain() {
    this.setState({ count: this.state.count + 1 });
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 45000 + Math.floor(Math.random() * 2000) * 2;

function makeServer() {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Page, {
    title: 'Page <one>',
    styles: ['/app.css'],
    scripts: ['/app.js']
  });
  const sent: string[] = [];
  (server as any).send = (_connectionId: string, message: string) => sent.push(message);
  return { app, server, sent };
}

after(async () => {
  for (const s of servers) await s.close();
});

async function mountJoined(app: Hono, server: LiveTSServer, connectionId = 'c1') {
  const res = await app.request('/');
  const html = await res.text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  assert.equal(await server.handleJoin(connectionId, id, token), true);
  return { id, token, component: lastInstance! };
}

test('X-LiveTS-Nav returns the component as JSON, mounted and joinable like a normal GET', async () => {
  const { app, server } = makeServer();
  const res = await app.request('/', { headers: { 'X-LiveTS-Nav': '1' } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('vary') ?? '', /X-LiveTS-Nav/i);

  const body = (await res.json()) as any;
  assert.equal(body.livets, 1);
  assert.equal(body.title, 'Page <one>');
  assert.deepEqual(body.styles, ['/app.css']);
  assert.deepEqual(body.scripts, ['/app.js']);
  assert.ok(!body.html.includes('<!DOCTYPE'), 'no layout');
  assert.ok(!body.html.includes('connector.js'), 'no layout');
  assert.match(
    body.html,
    /^<main data-livets-id="[^"]+" data-livets-token="[^"]+"><span>0<\/span>/
  );

  const id = /data-livets-id="([^"]+)"/.exec(body.html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(body.html)![1]!;
  assert.equal(server.getStats().activeComponents, 1);
  assert.equal(await server.handleJoin('c1', id, 'forged'), false);
  assert.equal(await server.handleJoin('c1', id, token), true);
});

test('a normal GET still returns the full layout and varies on the nav header', async () => {
  const { app } = makeServer();
  const res = await app.request('/');
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
  assert.match(res.headers.get('vary') ?? '', /X-LiveTS-Nav/i);
  assert.match(await res.text(), /^<!DOCTYPE html>/);
});

test('leave destroys the component and runs unmount', async () => {
  const { app, server } = makeServer();
  const { id, token, component } = await mountJoined(app, server);
  assert.equal(await server.handleLeave('c1', id), true);
  assert.equal(component.unmounted, true);
  assert.equal(server.getStats().activeComponents, 0);
  // The instance is gone. A later join with the same signed token (e.g. a
  // stale tab) is treated like recovery after a restart: a fresh instance.
  assert.equal(await server.handleJoin('c1', id, token), true);
  assert.equal(server.getStats().activeComponents, 1);
  assert.notEqual(lastInstance, component);
});

test('leave from another connection (or before joining) is ignored', async () => {
  const { app, server } = makeServer();
  const { id, component } = await mountJoined(app, server, 'c1');
  assert.equal(await server.handleLeave('c2', id), false);
  assert.equal(await server.handleLeave('c2', 'unknown'), false);
  assert.equal(component.unmounted, false);
  assert.equal(server.getStats().activeComponents, 1);

  // A rendered but not yet joined component cannot be left either.
  await app.request('/');
  const unjoined = lastInstance!;
  assert.equal(await server.handleLeave('c1', unjoined.getComponentId()), false);
  assert.equal(unjoined.unmounted, false);
});

test('an ["l", id] frame goes through the frame parser to handleLeave', async () => {
  const { app, server } = makeServer();
  const { id, component } = await mountJoined(app, server);
  const frame = (connectionId: string, data: unknown[]) =>
    (server as any).handleBrokerEvent(
      JSON.stringify({ type: 'Message', connection_id: connectionId, data: JSON.stringify(data) })
    );
  await frame('c2', ['l', id]);
  assert.equal(component.unmounted, false, 'wrong connection');
  await frame('c1', ['l', id]);
  assert.equal(component.unmounted, true);
});

test('navigate() sends an "n" frame after the patch', async () => {
  const { app, server, sent } = makeServer();
  const { id } = await mountJoined(app, server);
  await server.handleClientEvent('c1', id, 'go', {});
  assert.equal(sent.length, 2);
  assert.equal(JSON.parse(sent[0]!)[0], 'p');
  assert.deepEqual(JSON.parse(sent[1]!), ['n', { to: '/list?x=1', kind: 'live', replace: true }]);

  // Not repeated on the next event
  sent.length = 0;
  await server.handleClientEvent('c1', id, 'plain', {});
  assert.deepEqual(
    sent.map(m => JSON.parse(m)[0]),
    ['p']
  );
});

test('redirect() sends a full navigation', async () => {
  const { app, server, sent } = makeServer();
  const { id } = await mountJoined(app, server);
  await server.handleClientEvent('c1', id, 'leave', {});
  assert.deepEqual(
    sent.map(m => JSON.parse(m)),
    [['n', { to: 'https://example.test/done', kind: 'full' }]]
  );
});

test('invalid targets and failing handlers do not navigate', async () => {
  const { app, server, sent } = makeServer();
  const { id } = await mountJoined(app, server);
  await server.handleClientEvent('c1', id, 'bad', {});
  await server.handleClientEvent('c1', id, 'fails', {});
  await server.handleClientEvent('c1', id, 'plain', {});
  assert.ok(
    sent.every(m => JSON.parse(m)[0] !== 'n'),
    sent.join('\n')
  );
});
