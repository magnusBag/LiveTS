/**
 * Dev reload: state-shape rule, dev state store, error locations, state kept
 * across a dev restart, and in-place hot swap of component modules.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { DevFileStateStore, stateShapeMismatch } from '../dev-state';
import { formatLocation, locateReloadError } from '../dev-errors';
import { parseDevArgs } from '../dev-runner';
import type { DevController, DevChangeResult } from '../dev';

const SECRET = 'dev-test-secret-shared-by-restarts-0123456789';
const dir = mkdtempSync(join(tmpdir(), 'livets-dev-test-'));
const servers: LiveTSServer[] = [];
let nextPort = 45000 + Math.floor(Math.random() * 2000) * 2;

after(async () => {
  for (const s of servers) await s.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { warn, error } = console;
  console.warn = () => {};
  console.error = () => {};
  return fn().finally(() => {
    console.warn = warn;
    console.error = error;
  });
}

function makeDevNode(stateFile: string) {
  const app = new Hono();
  const port = nextPort;
  nextPort += 2;
  const server = new LiveTSServer({ app, port, secret: SECRET, dev: { stateFile } });
  servers.push(server);
  const sent: Array<[string, unknown[]]> = [];
  (server as any).send = (connectionId: string, message: string) => {
    sent.push([connectionId, JSON.parse(message)]);
  };
  return { app, server, sent };
}

async function render(app: Hono, path = '/') {
  const html = await (await app.request(path)).text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  return { html, id, token };
}

class Counter extends LiveView {
  static events = ['inc'];
  mount() {
    this.setState({ count: 0 });
  }
  render() {
    return `<div><span>${this.state.count}</span></div>`;
  }
  inc() {
    this.setState({ count: this.state.count + 1 });
  }
}

// ----- state shape -----

test('stateShapeMismatch: same keys and kinds fit; added, removed and retyped keys do not', () => {
  assert.equal(stateShapeMismatch({ a: 1, b: 'x' }, { a: 2, b: 'y' }), null);
  assert.equal(stateShapeMismatch({ a: null }, { a: 'x' }), null, 'null matches anything');
  assert.equal(stateShapeMismatch({ a: [1] }, { a: [] }), null);
  assert.equal(stateShapeMismatch({ a: 1 }, { a: 1, b: 2 }), 'added: b');
  assert.equal(stateShapeMismatch({ a: 1, b: 2 }, { a: 1 }), 'removed: b');
  assert.equal(stateShapeMismatch({ a: 1 }, { a: '1' }), 'changed: a');
  assert.equal(stateShapeMismatch({ a: [] }, { a: {} }), 'changed: a');
  assert.equal(
    stateShapeMismatch({ a: 1, c: 1 }, { a: 'x', b: 1 }),
    'added: b; removed: c; changed: a'
  );
});

// ----- dev state store -----

test('DevFileStateStore keeps entries across instances once flushed, and expires them', async () => {
  const file = join(dir, 'store.json');
  const a = new DevFileStateStore(file);
  await a.set('k', 'v');
  await a.set('gone', 'x', 1);
  await a.flush();
  a.close();
  await new Promise(r => setTimeout(r, 5));

  const b = new DevFileStateStore(file);
  assert.equal(await b.get('k'), 'v');
  assert.equal(await b.get('gone'), undefined);
  await b.delete('k');
  b.close();
  const c = new DevFileStateStore(file);
  assert.equal(await c.get('k'), undefined);
  c.close();
});

// ----- error locations -----

test('locateReloadError finds file and line in esbuild, Node and stack-trace output', () => {
  const cwd = '/app';
  assert.deepEqual(
    locateReloadError(
      'Error [TransformError]: Transform failed with 1 error:\n/app/src/a.ts:3:4: ERROR: Expected ";" but found "y"\n    at x (/app/node_modules/esbuild/lib/main.js:1:1)',
      cwd
    ),
    { file: 'src/a.ts', line: 3, message: 'Expected ";" but found "y"' }
  );
  assert.deepEqual(
    locateReloadError(
      '/app/src/index.ts:12\nthrow new Error("boom");\n      ^\n\nError: boom\n    at <anonymous> (/app/src/index.ts:12:7)',
      cwd
    ),
    { file: 'src/index.ts', line: 12, message: 'Error: boom' }
  );
  const err = new TypeError('bad');
  err.stack =
    'TypeError: bad\n    at f (/app/node_modules/x/y.js:1:1)\n    at C.render (file:///app/src/c.ts?livets-hot=3:20:9)';
  assert.deepEqual(locateReloadError(err, cwd), {
    file: 'src/c.ts',
    line: 20,
    message: 'TypeError: bad'
  });
  assert.deepEqual(locateReloadError(new Error('no frames'), '/elsewhere'), {
    message: 'Error: no frames'
  });
  assert.equal(formatLocation({ file: 'src/a.ts', line: 3, message: '' }), 'src/a.ts:3');
  assert.equal(formatLocation({ message: '' }, 'src/b.ts'), 'src/b.ts');
});

test('parseDevArgs', () => {
  assert.deepEqual(parseDevArgs(['src/index.ts', '--watch', 'src', '--port', '4000', '--', '-x']), {
    entry: 'src/index.ts',
    watch: ['src'],
    nodeArgs: [],
    appArgs: ['-x'],
    port: 4000
  });
  assert.equal(parseDevArgs(['--help']), null);
  assert.throws(() => parseDevArgs([]), /missing <entry>/);
  assert.throws(() => parseDevArgs(['a.ts', '--nope']), /unknown option/);
});

// ----- stage 1: restart keeps state -----

test('dev restart: drain saves every component (no persist flag) and the next process restores it', async () => {
  const stateFile = join(dir, 'restart.json');
  const a = makeDevNode(stateFile);
  a.server.registerComponent('/', Counter);
  const { id, token } = await render(a.app);
  assert.equal(await a.server.handleJoin('c1', id, token), true);
  for (let i = 0; i < 3; i++) await a.server.handleClientEvent('c1', id, 'inc', {});

  await a.server.close({ drain: { reconnectWindowMs: 0, timeoutMs: 100 } });
  // Dev drain frames ask clients to retry at a fixed short interval
  assert.ok(a.sent.some(([, f]) => f[0] === 'd' && f[2] === 200));

  const b = makeDevNode(stateFile);
  b.server.registerComponent('/', Counter);
  assert.equal(await b.server.handleJoin('c2', id, token), true);
  const html = (b.sent[0]![1][2] as string[][])[0]![2]!;
  assert.ok(html.includes('<span>3</span>'), `restored count, got ${html}`);
});

test('dev restart: state that no longer fits is dropped and the client gets a note', async () => {
  const stateFile = join(dir, 'misfit.json');
  const a = makeDevNode(stateFile);
  a.server.registerComponent('/', Counter);
  const { id, token } = await render(a.app);
  await a.server.handleJoin('c1', id, token);
  await a.server.handleClientEvent('c1', id, 'inc', {});
  await a.server.close({ drain: { reconnectWindowMs: 0, timeoutMs: 100 } });

  class Reshaped extends LiveView {
    mount() {
      this.setState({ count: 0, label: 'new' });
    }
    render() {
      return `<div><b>${this.state.label}</b><span>${this.state.count}</span></div>`;
    }
  }
  const b = makeDevNode(stateFile);
  b.server.registerComponent('/', Reshaped);
  assert.equal(await quietly(() => b.server.handleJoin('c2', id, token)), true);
  const html = (b.sent[0]![1][2] as string[][])[0]![2]!;
  assert.ok(html.includes('<b>new</b><span>0</span>'), `fresh mount, got ${html}`);
  const note = b.sent.find(([, f]) => f[0] === 'dv');
  assert.ok(note, 'dev note frame sent');
  assert.match(
    (note![1][1] as { message: string }).message,
    /Reshaped state no longer fits \(added: label\), mounted fresh/
  );
});

// ----- stage 2: hot swap -----

const LIVE_VIEW_PATH = resolve(__dirname, '../live-view');

function writeModule(file: string, body: string): void {
  writeFileSync(file, `import { LiveView } from ${JSON.stringify(LIVE_VIEW_PATH)};\n${body}\n`);
}

function hotCounter(title: string, extraState = ''): string {
  return `export class Hot extends LiveView {
  static events = ['inc'];
  mount() { this.setState({ count: 0${extraState} }); }
  render() { return '<div><h1>${title}</h1><span>' + this.state.count + '</span></div>'; }
  inc() { this.setState({ count: this.state.count + 1 }); }
}`;
}

test('hot swap: a changed component module replaces live instances, keeps state and patches the client', async () => {
  const file = join(dir, 'hot-component.ts');
  writeModule(file, hotCounter('v1'));
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require(file) as { Hot: new () => LiveView };
  const node = makeDevNode(join(dir, 'hot.json'));
  node.server.registerComponent('/', mod.Hot);
  const { id, token } = await render(node.app);
  await node.server.handleJoin('c1', id, token);
  await node.server.handleClientEvent('c1', id, 'inc', {});
  await node.server.handleClientEvent('c1', id, 'inc', {});
  const dev = (node.server as any).devController as DevController;

  // 1. Title changed: patched in place, count kept
  node.sent.length = 0;
  writeModule(file, hotCounter('v2'));
  let result: DevChangeResult = await dev.handleChanges([file]);
  assert.deepEqual(result, { action: 'done', mode: 'hot', components: 1, fresh: [] });
  assert.equal(node.sent.length, 1);
  assert.equal(node.sent[0]![1][0], 'p');
  assert.ok(JSON.stringify(node.sent[0]![1]).includes('v2'));
  assert.ok((await render(node.app)).html.includes('<h1>v2</h1>'), 'route uses the new class');
  node.sent.length = 0;
  await node.server.handleClientEvent('c1', id, 'inc', {});
  assert.ok(JSON.stringify(node.sent[0]![1]).includes('"3"'), 'count continued from 2');

  // 2. State reshaped: mounted fresh, with a note
  node.sent.length = 0;
  writeModule(file, hotCounter('v3', ", label: 'x'"));
  result = await quietly(() => dev.handleChanges([file]));
  assert.equal(result.action, 'done');
  assert.match(
    (result as { fresh: string[] }).fresh[0]!,
    /Hot state no longer fits \(added: label\)/
  );
  assert.ok(node.sent.some(([, f]) => f[0] === 'dv'));

  // 3. Syntax error: reported with file and line, old code keeps running
  writeFileSync(file, `${readFileSync(file, 'utf8')}\nexport const = ;\n`);
  result = await dev.handleChanges([file]);
  assert.equal(result.action, 'failed');
  assert.match((result as { file: string }).file, /hot-component\.ts$/);
  assert.equal(typeof (result as { line?: number }).line, 'number');
  node.sent.length = 0;
  await node.server.handleClientEvent('c1', id, 'inc', {});
  assert.ok(JSON.stringify(node.sent[0]![1]).includes('"1"'), 'v3 instance still handles events');

  // 4. A module that exports more than components needs a restart
  writeModule(file, `${hotCounter('v4')}\nexport const shared = new Map();`);
  result = await dev.handleChanges([file]);
  assert.equal(result.action, 'restart');

  // CSS: browsers reload stylesheets, nothing re-renders
  node.sent.length = 0;
  result = await dev.handleChanges([join(dir, 'site.css')]);
  assert.deepEqual(result, { action: 'done', mode: 'css', components: 0, fresh: [] });
  assert.deepEqual(node.sent, [['c1', ['dv', { type: 'css' }]]]);
});

test('hot swap: a file with no component in use asks for a restart', async () => {
  const node = makeDevNode(join(dir, 'unused.json'));
  node.server.registerComponent('/', Counter);
  const file = join(dir, 'unused-component.ts');
  writeModule(file, hotCounter('x'));
  require(file);
  const dev = (node.server as any).devController as DevController;
  assert.equal((await dev.handleChanges([file])).action, 'restart');
  assert.equal((await dev.handleChanges([join(dir, 'config.json')])).action, 'restart');
});
