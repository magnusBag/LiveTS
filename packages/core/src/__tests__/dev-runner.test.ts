/**
 * `livets dev` in real processes: it turns dev reload on for the app it runs,
 * and holds the dev lock across restarts.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultDevStateFile } from '../dev-state';
import { devLockPath, readDevLock } from '../dev-lock';

const CLI = path.resolve(__dirname, '../cli/index.ts');
const TSX = require.resolve('tsx/cjs');
const SERVER = JSON.stringify(path.resolve(__dirname, '../server.ts'));
const NODE_MODULES = path.resolve(__dirname, '../../../../node_modules');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'livets-runner-')));
const children: ChildProcess[] = [];
after(() => {
  for (const c of children) c.kill('SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Recursive fs.watch on Linux
const skip = Number(process.versions.node.split('.')[0]) < 20 && 'needs Node 20+';

const APP = `
const { Hono } = require('hono');
const { serve } = require('@hono/node-server');
const { LiveTSServer } = require(${SERVER});
const app = new Hono();
const port = Number(process.env.PORT);
const server = new LiveTSServer({ app, port });
app.get('/info', c => c.json({ pid: process.pid, dev: server.dev, devReload: server.isDevReload() }));
serve({ fetch: app.fetch, port, hostname: 'localhost' });
`;

function project(name: string): string {
  const root = path.join(tmp, name);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  fs.writeFileSync(path.join(root, 'app.ts'), APP);
  fs.symlinkSync(NODE_MODULES, path.join(root, 'node_modules'), 'dir');
  return root;
}

function livetsDev(cwd: string, port: number) {
  const env = { ...process.env, PORT: String(port) };
  delete env.NODE_TEST_CONTEXT; // the app must see a normal dev environment
  delete env.NODE_ENV;
  const child = spawn(process.execPath, ['-r', TSX, CLI, 'dev', 'app.ts'], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.push(child);
  let output = '';
  child.stdout?.on('data', d => (output += d));
  child.stderr?.on('data', d => (output += d));
  const exited = new Promise<number | null>(r => child.once('exit', code => r(code)));
  return { child, output: () => output, exited };
}

async function waitFor(what: () => boolean, describe: () => string, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!what()) {
    if (Date.now() > deadline || /Cannot find module/.test(describe()))
      throw new Error(`timed out; output: ${describe()}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

const info = async (port: number) =>
  (await (await fetch(`http://localhost:${port}/info`)).json()) as {
    pid: number;
    dev: boolean;
    devReload: boolean;
  };

test('livets dev turns devReload on and keeps one dev lock across restarts', { skip }, async () => {
  const root = project('one');
  const port = 6100 + Math.floor(Math.random() * 400) * 2;
  const first = livetsDev(root, port);
  await waitFor(() => /\[livets\] start ok/.test(first.output()), first.output);

  const before = await info(port);
  assert.equal(before.devReload, true);
  assert.equal(before.dev, true);
  // The runner owns the lock, so "kill <pid>" stops it and not just the app
  const lockFile = devLockPath(root);
  assert.equal(readDevLock(lockFile)?.pid, first.child.pid);
  assert.equal(readDevLock(lockFile)?.port, port);

  fs.appendFileSync(path.join(root, 'app.ts'), '// edited\n');
  await waitFor(
    () => /\[livets\] reload ok \d+ms restart app\.ts/.test(first.output()),
    first.output
  );
  assert.notEqual((await info(port)).pid, before.pid);
  assert.equal(readDevLock(lockFile)?.pid, first.child.pid);

  // A second one says where the first runs, and exits instead of waiting for edits
  const second = livetsDev(root, port);
  assert.equal(await second.exited, 1);
  assert.match(
    second.output(),
    new RegExp(`already running at http://localhost:${port} \\(pid ${first.child.pid}\\)`)
  );
  assert.equal(readDevLock(lockFile)?.pid, first.child.pid, 'the first lock is untouched');

  // While the app is broken the runner still holds the port and the lock
  fs.writeFileSync(path.join(root, 'app.ts'), "throw new Error('boom');\n");
  await waitFor(() => /reload failed app\.ts:1 Error: boom/.test(first.output()), first.output);
  assert.equal(readDevLock(lockFile)?.pid, first.child.pid);

  first.child.kill('SIGTERM');
  assert.equal(await first.exited, 0);
  assert.equal(fs.existsSync(lockFile), false);
  fs.rmSync(defaultDevStateFile(port, root), { force: true });
});

test('livets dev: the app exits when the runner is killed', { skip }, async () => {
  const root = project('two');
  const port = 7100 + Math.floor(Math.random() * 400) * 2;
  const runner = livetsDev(root, port);
  await waitFor(() => /\[livets\] start ok/.test(runner.output()), runner.output);
  const { pid } = await info(port);
  runner.child.kill('SIGKILL');
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await waitFor(() => !alive(), runner.output, 10000);
  fs.rmSync(defaultDevStateFile(port, root), { force: true });
});
