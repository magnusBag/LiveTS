import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  acquireDevLock,
  devLockPath,
  devLockEnabledByDefault,
  DevServerRunningError,
  readDevLock,
  type DevLockInfo
} from '../dev-lock';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'livets-devlock-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
function project(): string {
  const dir = path.join(tmp, `p${n++}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  return dir;
}

function sleeper(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
}

function writeLock(root: string, info: Partial<DevLockInfo>): void {
  fs.mkdirSync(path.dirname(devLockPath(root)), { recursive: true });
  fs.writeFileSync(
    devLockPath(root),
    JSON.stringify({ port: 3000, wsPort: 3001, url: 'http://localhost:3000', ...info })
  );
}

const lockOptions = (root: string, port = 3000) => ({
  root,
  port,
  wsPort: port + 1,
  url: `http://localhost:${port}`,
  waitMs: 0
});

test('acquire writes .livets/dev.json, release removes it', () => {
  const root = project();
  const result = acquireDevLock(lockOptions(root));
  assert.equal(result.status, 'acquired');
  if (result.status !== 'acquired') return;
  const info = readDevLock(devLockPath(root));
  assert.equal(info?.pid, process.pid);
  assert.equal(info?.port, 3000);
  assert.equal(info?.url, 'http://localhost:3000');
  assert.ok(info && 'logPath' in info && 'startedAt' in info);
  assert.equal(fs.readFileSync(path.join(root, '.livets', '.gitignore'), 'utf8'), '*\n');
  result.handle.release();
  assert.equal(fs.existsSync(devLockPath(root)), false);
});

test('a live server on the same port refuses; another port is let through', async t => {
  const root = project();
  const child = sleeper();
  t.after(() => child.kill());
  writeLock(root, { pid: child.pid });

  assert.throws(
    () => acquireDevLock(lockOptions(root)),
    (e: unknown) =>
      e instanceof DevServerRunningError &&
      e.message ===
        `LiveTS dev server already running at http://localhost:3000 (pid ${child.pid}). Stop it with: kill ${child.pid}`
  );
  const other = acquireDevLock(lockOptions(root, 4000));
  assert.equal(other.status, 'other-port');
  // The running server's lock is untouched
  assert.equal(readDevLock(devLockPath(root))?.pid, child.pid);
});

test('a lock with a dead pid is stale and replaced', async () => {
  const root = project();
  const child = sleeper();
  const pid = child.pid as number;
  child.kill();
  await new Promise(resolve => child.once('exit', resolve));
  writeLock(root, { pid });
  const result = acquireDevLock(lockOptions(root));
  assert.equal(result.status, 'acquired');
  assert.equal(readDevLock(devLockPath(root))?.pid, process.pid);
  if (result.status === 'acquired') result.handle.release();
});

test('waits for a live owner that exits (watch-mode restart)', async () => {
  const root = project();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { stdio: 'ignore' });
  writeLock(root, { pid: child.pid });
  // acquireDevLock blocks this thread, so the child's exit is seen via its pid
  const result = acquireDevLock({ ...lockOptions(root), waitMs: 5000 });
  assert.equal(result.status, 'acquired');
  if (result.status === 'acquired') result.handle.release();
});

test('release leaves a lock that is not ours alone', () => {
  const root = project();
  const result = acquireDevLock(lockOptions(root));
  assert.equal(result.status, 'acquired');
  writeLock(root, { pid: 999999, token: 'someone-else' });
  if (result.status === 'acquired') result.handle.release();
  assert.equal(readDevLock(devLockPath(root))?.pid, 999999);
});

test('enabled by default only outside production, tests and LIVETS_DEV_LOCK=0', () => {
  assert.equal(devLockEnabledByDefault({}), true);
  assert.equal(devLockEnabledByDefault({ NODE_ENV: 'production' }), false);
  assert.equal(devLockEnabledByDefault({ NODE_ENV: 'test' }), false);
  assert.equal(devLockEnabledByDefault({ NODE_TEST_CONTEXT: 'child' }), false);
  assert.equal(devLockEnabledByDefault({ LIVETS_DEV_LOCK: '0' }), false);
});

// ----- LiveTSServer, in real processes -----

const SERVER_SCRIPT = `
const { Hono } = require(${JSON.stringify(require.resolve('hono'))});
const { LiveTSServer } = require(${JSON.stringify(path.resolve(__dirname, '..', 'server.ts'))});
const server = new LiveTSServer({ app: new Hono(), port: Number(process.env.PORT) });
console.log('started');
process.on('SIGTERM', () => server.close({ drain: true }).then(() => process.exit(0)));
setInterval(() => {}, 1000);
`;

function startServer(
  cwd: string,
  port: number
): { child: ChildProcess; output: () => string; exited: Promise<number | null> } {
  const env = { ...process.env, PORT: String(port) };
  delete env.NODE_TEST_CONTEXT; // the server must see a normal dev environment
  delete env.NODE_ENV;
  const child = spawn(process.execPath, ['-r', require.resolve('tsx/cjs'), '-e', SERVER_SCRIPT], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout?.on('data', d => (output += d));
  child.stderr?.on('data', d => (output += d));
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  return { child, output: () => output, exited };
}

async function waitFor(predicate: () => boolean, what: string, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

test('LiveTSServer: lock on start, second start refused, lock removed on drain', async t => {
  const root = project();
  const port = 4800 + Math.floor(Math.random() * 400) * 2;
  const first = startServer(root, port);
  t.after(() => first.child.kill('SIGKILL'));
  await waitFor(() => first.output().includes('started'), 'the first server');

  const lock = readDevLock(devLockPath(root));
  assert.equal(lock?.pid, first.child.pid);
  assert.equal(lock?.port, port);
  assert.equal(lock?.url, `http://localhost:${port}`);

  const second = startServer(root, port);
  t.after(() => second.child.kill('SIGKILL'));
  assert.equal(await second.exited, 1);
  assert.match(
    second.output(),
    new RegExp(
      `already running at http://localhost:${port} \\(pid ${first.child.pid}\\)\\. Stop it with: kill ${first.child.pid}`
    )
  );
  assert.doesNotMatch(second.output(), /EADDRINUSE|address already in use/i);

  first.child.kill('SIGTERM');
  assert.equal(await first.exited, 0);
  assert.equal(fs.existsSync(devLockPath(root)), false);
});

test('LiveTSServer: a stale lock from a killed server is ignored', async t => {
  const root = project();
  const port = 4800 + Math.floor(Math.random() * 400) * 2 + 1000;
  const first = startServer(root, port);
  t.after(() => first.child.kill('SIGKILL'));
  await waitFor(() => first.output().includes('started'), 'the first server');
  first.child.kill('SIGKILL'); // no cleanup: the lock stays behind
  await first.exited;
  assert.equal(readDevLock(devLockPath(root))?.pid, first.child.pid);

  const second = startServer(root, port);
  t.after(() => second.child.kill('SIGKILL'));
  await waitFor(() => second.output().includes('started'), 'the second server');
  assert.equal(readDevLock(devLockPath(root))?.pid, second.child.pid);
});
