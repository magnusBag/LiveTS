/**
 * Dev reload: state-shape rule, dev state store, error locations, state kept
 * across a dev restart, and in-place hot swap of component modules.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { DevFileStateStore, defaultDevStateFile, stateShapeMismatch } from '../dev-state';
import { formatLocation, locateReloadError } from '../dev-errors';
import { parseDevArgs } from '../cli/dev';
import { main, COMMANDS } from '../cli/index';
import { DEV_RELOAD_ENV, devRunnerPid, storeValueMismatch } from '../dev-state';
import { defineStore } from '../store';
import { LiveComponent } from '../live-view';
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
  const server = new LiveTSServer({ app, port, secret: SECRET, devReload: { stateFile } });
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
  assert.throws(() => parseDevArgs(['a.ts', '--port', 'x']), /port number/);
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

// ----- when dev reload is on -----

async function withEnv<T>(env: Record<string, string>, fn: () => T | Promise<T>): Promise<T> {
  const before = Object.keys(env).map(k => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function plainServer(options: Partial<ConstructorParameters<typeof LiveTSServer>[0]> = {}) {
  const app = new Hono();
  const port = nextPort;
  nextPort += 2;
  const server = new LiveTSServer({ app, port, secret: SECRET, ...options });
  servers.push(server);
  return { app, server, port };
}

test('devReload is off by default, also with dev on: no state file, no endpoint', async () => {
  const { app, server, port } = plainServer({ dev: true });
  server.registerComponent('/', Counter);
  assert.equal(server.dev, true);
  assert.equal(server.isDevReload(), false);
  assert.equal((server as any).stateStore, undefined);
  assert.equal((server as any).devController, undefined);
  assert.equal((await app.request('/livets/dev/status')).status, 404);
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'inc', {});
  await server.close({ drain: true });
  assert.equal(existsSync(defaultDevStateFile(port)), false);
});

test('devReload does not change dev: the error overlay setting stays separate', () => {
  const { server } = plainServer({
    dev: false,
    devReload: { stateFile: join(dir, 'separate.json') }
  });
  assert.equal(server.dev, false);
  assert.equal(server.isDevReload(), true);
});

test('the livets dev env var counts only in a direct child of the runner, never in production', async () => {
  const send = process.send;
  try {
    process.send = (() => true) as typeof process.send;
    await withEnv({ [DEV_RELOAD_ENV]: String(process.ppid) }, () => {
      assert.equal(devRunnerPid(), process.ppid);
    });
    // Inherited by some other process
    await withEnv({ [DEV_RELOAD_ENV]: '1' }, () => {
      assert.equal(devRunnerPid(), process.ppid === 1 ? 1 : undefined);
      if (process.ppid !== 1) assert.equal(plainServer().server.isDevReload(), false);
    });
    await quietly(() =>
      withEnv({ [DEV_RELOAD_ENV]: String(process.ppid), NODE_ENV: 'production' }, () => {
        assert.equal(devRunnerPid(), undefined);
        assert.equal(plainServer().server.isDevReload(), false);
        assert.equal(plainServer({ devReload: true }).server.isDevReload(), false);
      })
    );
    process.send = undefined;
    await withEnv({ [DEV_RELOAD_ENV]: String(process.ppid) }, () => {
      assert.equal(devRunnerPid(), undefined, 'no IPC channel');
    });
  } finally {
    process.send = send;
  }
});

// ----- CLI -----

test('livets: dev is a subcommand next to the existing ones', async () => {
  assert.deepEqual(Object.keys(COMMANDS).sort(), ['agents-md', 'check', 'dev', 'trace']);
  const run = async (...argv: string[]) => {
    let stdout = '';
    let stderr = '';
    const { log } = console;
    console.log = (text: string) => (stdout += `${text}\n`); // `check` prints this way
    try {
      const code = await main(argv, {
        cwd: dir,
        stdout: t => (stdout += t),
        stderr: t => (stderr += t)
      });
      return { code, stdout, stderr };
    } finally {
      console.log = log;
    }
  };
  for (const name of Object.keys(COMMANDS)) {
    assert.match((await run('--help')).stdout, new RegExp(`^  ${name} `, 'm'));
    const help = await run(name, '--help');
    assert.equal(help.code, 0);
    assert.ok(help.stdout.includes(`Usage: livets ${name}`), help.stdout);
  }
  const missing = await run('dev');
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /missing <entry>/);
  const production = await withEnv({ NODE_ENV: 'production' }, () => run('dev', 'app.ts'));
  assert.equal(production.code, 1);
  assert.match(production.stderr, /does not run with NODE_ENV=production/);
});

// ----- hot swap and other features -----

let modules = 0;
/** Writes a component module, loads it and serves its `Hot` export at `/`. */
async function hotNode(body: string, options: { load?: boolean } = {}) {
  const file = join(dir, `mod-${++modules}.ts`);
  writeModule(file, body);
  const node = makeDevNode(join(dir, `mod-${modules}.json`));
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  if (options.load !== false) node.server.registerComponent('/', require(file).Hot);
  const dev = (node.server as any).devController as DevController;
  const live = (id: string) => (node.server as any).activeComponents.get(id) as any;
  const edit = (next: string) => {
    writeModule(file, next);
    return dev.handleChanges([file]);
  };
  return { ...node, file, dev, live, edit };
}

const frames = (sent: Array<[string, unknown[]]>, kind: string) =>
  sent.filter(([, f]) => f[0] === kind);

test('hot swap renders even though the state is unchanged', async () => {
  const node = await hotNode(hotCounter('same-1'));
  const { id, token } = await render(node.app);
  await node.server.handleJoin('c1', id, token);
  assert.equal(node.live(id)._needsRender(), false, 'an event would skip this render');
  node.sent.length = 0;
  assert.equal((await node.edit(hotCounter('same-2'))).action, 'done');
  assert.ok(JSON.stringify(frames(node.sent, 'p')).includes('same-2'));
});

test('hot swap before the first join: the join replaces the outdated page', async () => {
  const node = await hotNode(hotCounter('early-1'));
  const { id, token } = await render(node.app);
  await node.edit(hotCounter('early-2'));
  assert.equal(await node.server.handleJoin('c1', id, token), true);
  assert.ok(JSON.stringify(frames(node.sent, 'p')).includes('early-2'));
});

test('hot swap: a version that cannot mount is reported, and the next good one still applies', async () => {
  const node = await hotNode(hotCounter('v1'));
  const { id, token } = await render(node.app);
  await node.server.handleJoin('c1', id, token);
  await node.server.handleClientEvent('c1', id, 'inc', {});
  const broken = await quietly(() =>
    node.edit(hotCounter('v2').replace('mount() {', "mount() { throw new Error('nope');"))
  );
  assert.equal(broken.action, 'failed');
  node.sent.length = 0;
  await node.server.handleClientEvent('c1', id, 'inc', {});
  assert.ok(JSON.stringify(node.sent).includes('"2"'), 'the old instance keeps running');

  assert.deepEqual(await node.edit(hotCounter('v3')), {
    action: 'done',
    mode: 'hot',
    components: 1,
    fresh: []
  });
  assert.match(node.live(id)._render(), /<h1>v3<\/h1><span>2</);
});

const TREE = (
  title: string,
  childState = 'n: 0'
) => `import { LiveComponent } from ${JSON.stringify(resolve(__dirname, '../live-view'))};
class Item extends LiveComponent {
  static events = ['bump'];
  mount() { this.setState({ ${childState} }); }
  render() { return '<li>' + this.state.n + '</li>'; }
  bump() { this.setState({ n: this.state.n + 1 }); }
}
export class Hot extends LiveView {
  static events = ['inc'];
  mount() { this.setState({ count: 0 }); }
  render() { return '<ul title="${title}" data-count="' + this.state.count + '">' + this.child(Item, { id: 'a' }) + '</ul>'; }
  inc() { this.setState({ count: this.state.count + 1 }); }
}`;

test('composition: a hot swap keeps parent and child state; a misfitting child alone starts fresh', async () => {
  const node = await hotNode(TREE('one'));
  const { id, token } = await render(node.app);
  await node.server.handleJoin('c1', id, token);
  await node.server.handleClientEvent('c1', id, 'inc', {});
  await node.server.handleClientEvent('c1', id, '@a:bump', {});
  await node.server.handleClientEvent('c1', id, '@a:bump', {});

  assert.deepEqual(await node.edit(TREE('two')), {
    action: 'done',
    mode: 'hot',
    components: 1,
    fresh: []
  });
  let html = node.live(id)._render() as string;
  assert.match(html, /title="two" data-count="1"/);
  assert.match(html, /<li[^>]*>2<\/li>/);

  const result = await quietly(() => node.edit(TREE('three', "n: 0, label: 'x'")));
  assert.deepEqual((result as { fresh: string[] }).fresh, [
    'Item state no longer fits (added: label), mounted fresh'
  ]);
  html = node.live(id)._render() as string;
  assert.match(html, /title="three" data-count="1"/);
  assert.match(html, /<li[^>]*>0<\/li>/);
});

test('composition: a dev restart restores child state', async () => {
  class Item extends LiveComponent {
    static events = ['bump'];
    mount() {
      this.setState({ n: 0 });
    }
    render() {
      return `<li>${this.state.n}</li>`;
    }
    bump() {
      this.setState({ n: (this.state.n as number) + 1 });
    }
  }
  class List extends LiveView {
    mount() {
      this.setState({ open: true });
    }
    render() {
      return `<ul>${this.child(Item, { id: 'a' })}</ul>`;
    }
  }
  const stateFile = join(dir, 'children.json');
  const a = makeDevNode(stateFile);
  a.server.registerComponent('/', List);
  const { id, token } = await render(a.app);
  await a.server.handleJoin('c1', id, token);
  await a.server.handleClientEvent('c1', id, '@a:bump', {});
  await a.server.close({ drain: { reconnectWindowMs: 0, timeoutMs: 100 } });
  const b = makeDevNode(stateFile);
  b.server.registerComponent('/', List);
  assert.equal(await b.server.handleJoin('c2', id, token), true);
  assert.match(JSON.stringify(b.sent[0]), />1<\/li>/);
  assert.equal(frames(b.sent, 'dv').length, 0, 'nothing was dropped');
});

test('hot swap keeps session store scope and presence, and updates DevTools', async () => {
  const cart = defineStore('dev-test-cart', {
    scope: 'session',
    initial: { items: 0 },
    actions: { add: (s: { items: number }) => ({ items: s.items + 1 }) }
  });
  (globalThis as any).__cart = cart;
  const source = (title: string) => `export class Hot extends LiveView {
  static events = ['add'];
  mount() {
    this.cart = this.use((globalThis as any).__cart);
    this.track('room', 'ada');
    this.setState({ ready: true });
  }
  declare cart: any;
  render() { return '<p title="${title}">' + this.cart.state.items + '</p>'; }
  add() { this.cart.actions.add(); }
}`;
  const node = await hotNode(source('one'));
  const { id, token } = await render(node.app);
  await node.server.handleJoin('c1', id, token);
  await node.server.handleClientEvent('c1', id, 'add', {});
  const left: string[] = [];
  const presence = node.server.getPresence();
  presence.watch('room', diff => void left.push(...diff.left));
  assert.equal(presence.list('room').length, 1);

  assert.equal((await node.edit(source('two'))).action, 'done');
  assert.match(node.live(id)._render(), /title="two"[^>]*>1</);
  assert.equal(presence.list('room').length, 1, 'still present');
  assert.equal(presence.list('room')[0]!.metas.length, 1, 'the old instance let go');
  await new Promise(r => setTimeout(r, 150));
  assert.deepEqual(left, [], 'never went offline');

  const api = node.server.getDevtools()!;
  assert.deepEqual(api.getComponentState({ componentId: id }).state, { ready: true });
  const activity = api.getRecentActivity({ componentId: id }).activity;
  assert.ok(activity.some(a => a.kind === 'mount' && a.source === 'hot swap'));
  assert.ok(activity.some(a => a.kind === 'render' && a.source === 'hot swap'));
});

test('hot swap: traces of the old and the new instance go to separate files', async () => {
  const cwd = process.cwd();
  const traces = join(dir, 'traces');
  const node = await hotNode(hotCounter('t1'));
  const recorder = (node.server as any).recorder;
  recorder.options.dir = traces;
  const { id, token } = await render(node.app);
  await node.server.handleJoin('c1', id, token);
  await node.server.handleClientEvent('c1', id, 'inc', {});
  await node.edit(hotCounter('t2'));
  await node.server.handleClientEvent('c1', id, 'inc', {});
  await node.server.flushTraces();
  assert.deepEqual(
    readdirSync(traces)
      .filter(f => f.endsWith('.jsonl'))
      .sort(),
    [`${id}.2.jsonl`, `${id}.jsonl`]
  );
  const second = readFileSync(join(traces, `${id}.2.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l) as Record<string, unknown>);
  assert.equal(second.filter(r => r.t === 'header').length, 1);
  assert.equal(second.find(r => r.t === 'mount')!.restore, '{"count":1}');
  assert.equal(second.filter(r => r.t === 'event').length, 1);
  assert.equal(process.cwd(), cwd);
});

test('hot swap asks for a restart when the module exports a LiveComponent or defines a store', async () => {
  const child = await hotNode(TREE('x').replace('class Item', 'export class Item'));
  await render(child.app);
  const childResult = await child.edit(TREE('y').replace('class Item', 'export class Item'));
  assert.equal(childResult.action, 'restart');
  assert.match((childResult as { reason: string }).reason, /exports a LiveComponent/);

  const storePath = JSON.stringify(resolve(__dirname, '../store'));
  const withStore = (t: string) =>
    `import { defineStore } from ${storePath};\nconst s = defineStore('in-module', { scope: 'global', initial: {} });\n${hotCounter(t)}`;
  const store = await hotNode(withStore('a'));
  const storeResult = await store.edit(withStore('b'));
  assert.equal(storeResult.action, 'restart');
  assert.match((storeResult as { reason: string }).reason, /defines a store/);
});

test('a changed file the app never loaded is not executed', async () => {
  const node = makeDevNode(join(dir, 'seed.json'));
  node.server.registerComponent('/', Counter);
  const file = join(dir, 'seed.ts');
  writeFileSync(file, '(globalThis as any).__seeded = true;\nexport class Seed {}\n');
  const dev = (node.server as any).devController as DevController;
  assert.equal((await dev.handleChanges([file])).action, 'restart');
  assert.equal((globalThis as any).__seeded, undefined);
});

test('shared stores: values survive a dev restart unless they no longer fit', async () => {
  assert.equal(storeValueMismatch({ u1: 1, u2: 2 }, {}), null, 'keys used as data');
  assert.equal(storeValueMismatch({ a: 1 }, { a: 1, b: 2 }), 'added: b');
  assert.equal(storeValueMismatch({ a: 1 }, { a: [] }), 'changed: a');

  const define = (initial: Record<string, unknown>) =>
    defineStore('dev-test-flags', {
      scope: 'global',
      initial,
      actions: { on: (s: Record<string, unknown>) => ({ ...s, on: true }) }
    });
  const stateFile = join(dir, 'stores.json');
  const a = makeDevNode(stateFile);
  (await a.server.store(define({ on: false }))).actions.on!();
  await a.server.close({ drain: { reconnectWindowMs: 0, timeoutMs: 100 } });
  const b = makeDevNode(stateFile);
  assert.deepEqual((await b.server.store(define({ on: false }))).state, { on: true });
  await b.server.close();
  const c = makeDevNode(stateFile);
  const fresh = await quietly(() => c.server.store(define({ on: false, beta: [] })));
  assert.deepEqual(fresh.state, { on: false, beta: [] });
});
