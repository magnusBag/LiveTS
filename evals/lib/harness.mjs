// Shared plumbing for the eval runner: building a task's app directory,
// type-checking it, booting it on a free port and running its grader.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const EVALS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = path.resolve(EVALS_DIR, '..');
export const TASKS_DIR = path.join(EVALS_DIR, 'tasks');
const SKELETON_DIR = path.join(EVALS_DIR, 'skeleton');
const ROOT_MODULES = path.join(REPO_ROOT, 'node_modules');
const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

/** The LiveTS packages, resolved to this checkout instead of the npm registry. */
const LOCAL_PACKAGES = {
  '@magnusbag/livets-core': path.join(REPO_ROOT, 'packages/core'),
  '@magnusbag/livets-client': path.join(REPO_ROOT, 'packages/client'),
  '@magnusbag/livets-rust-core': path.join(REPO_ROOT, 'packages/rust-core')
};

/** Lists task ids (directory names under tasks/), sorted. */
export async function listTasks() {
  const entries = await readdir(TASKS_DIR, { withFileTypes: true });
  return entries
    .filter(e => e.isDirectory() && existsSync(path.join(TASKS_DIR, e.name, 'prompt.md')))
    .map(e => e.name)
    .sort();
}

export function readTaskMeta(taskId) {
  const file = path.join(TASKS_DIR, taskId, 'task.json');
  const meta = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return { id: taskId, title: taskId, difficulty: 1, ...meta };
}

/**
 * Builds an app directory: the shared skeleton, then the task's `start/`
 * overlay, then (for self-tests) its `reference/` overlay. Dependencies are
 * linked from this checkout, so no install or network is needed.
 */
export async function prepareApp({ taskId, dest, reference = false, agentsMd }) {
  const taskDir = path.join(TASKS_DIR, taskId);
  await mkdir(dest, { recursive: true });
  await cp(SKELETON_DIR, dest, { recursive: true });
  for (const overlay of ['start', ...(reference ? ['reference'] : [])]) {
    const dir = path.join(taskDir, overlay);
    if (existsSync(dir)) await cp(dir, dest, { recursive: true, force: true });
  }

  const pkgFile = path.join(dest, 'package.json');
  const pkg = JSON.parse(await readFile(pkgFile, 'utf8'));
  for (const [name, dir] of Object.entries(LOCAL_PACKAGES)) {
    if (pkg.dependencies?.[name]) pkg.dependencies[name] = `file:${dir}`;
  }
  await writeFile(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
  await linkDependencies(dest, pkg);

  if (agentsMd) {
    await cp(agentsMd, path.join(dest, 'AGENTS.md'));
    // Claude Code reads CLAUDE.md; point it at AGENTS.md, as create-next-app does.
    await writeFile(path.join(dest, 'CLAUDE.md'), '@AGENTS.md\n');
  }
  return dest;
}

/**
 * Installs the app's dependencies without npm or network. Third-party
 * packages are symlinked from the repo's node_modules. The LiveTS packages are
 * copied with only the files npm would publish (their `files` field), so the
 * agent sees what a real user gets from npm (dist and types, no sources or
 * tests) rather than this checkout.
 */
async function linkDependencies(dest, pkg) {
  const modules = path.join(dest, 'node_modules');
  const bin = path.join(modules, '.bin');
  await mkdir(bin, { recursive: true });
  const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  const pending = [...names];
  const installed = new Set();
  while (pending.length) {
    const name = pending.shift();
    if (installed.has(name)) continue;
    installed.add(name);
    const link = path.join(modules, name);
    await mkdir(path.dirname(link), { recursive: true });
    if (LOCAL_PACKAGES[name]) {
      const deps = await copyPublishedFiles(LOCAL_PACKAGES[name], link);
      pending.push(...deps); // their dependencies must resolve from the app's node_modules
      continue;
    }
    const target = path.join(ROOT_MODULES, name);
    if (!existsSync(target)) throw new Error(`Dependency ${name} not found at ${target}`);
    await symlink(target, link, 'dir');
  }
  // Reuse the root .bin links that point into linked packages (tsx, tsc, ...).
  for (const entry of await readdir(path.join(ROOT_MODULES, '.bin'))) {
    const target = await readlink(path.join(ROOT_MODULES, '.bin', entry)).catch(() => null);
    if (!target) continue;
    const pkgName = target
      .replace(/^\.\.\//, '')
      .split('/')
      .slice(0, target.startsWith('../@') ? 2 : 1)
      .join('/');
    if (names.includes(pkgName)) await symlink(target, path.join(bin, entry));
  }
}

/** Copies package.json plus the `files` entries (simple `*` globs) of a package. */
async function copyPublishedFiles(src, dest) {
  const pkg = JSON.parse(await readFile(path.join(src, 'package.json'), 'utf8'));
  await mkdir(dest, { recursive: true });
  await cp(path.join(src, 'package.json'), path.join(dest, 'package.json'));
  const entries = await readdir(src);
  for (const pattern of pkg.files ?? entries) {
    const re = new RegExp(
      '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
    );
    for (const entry of entries.filter(e => re.test(e))) {
      await cp(path.join(src, entry), path.join(dest, entry), { recursive: true });
    }
  }
  return Object.keys(pkg.dependencies ?? {});
}

/** Finds a port P where both P and P + 1 (the WebSocket broker) are free. */
export async function freePortPair() {
  for (let i = 0; i < 50; i++) {
    const port = 20000 + Math.floor(Math.random() * 20000);
    if ((await portFree(port)) && (await portFree(port + 1))) return port;
  }
  throw new Error('No free port pair found');
}

function portFree(port) {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

/**
 * Runs a command in its own process group. Resolves with exit code, output
 * and whether it timed out; the whole group is killed on timeout.
 */
export function run(cmd, { cwd, env, timeoutMs = 120_000, stdin, onOutput, shell = true } = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, {
      cwd,
      env: { ...process.env, ...env },
      shell,
      detached: true,
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
    });
    let output = '';
    let timedOut = false;
    const collect = chunk => {
      output += chunk;
      onOutput?.(chunk);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    if (stdin !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutMs);
    child.on('close', code => {
      clearTimeout(timer);
      killGroup(child); // reap anything the command left running (dev servers)
      resolve({ code, output, timedOut });
    });
  });
}

function killGroup(child, signal = 'SIGKILL') {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

/** `tsc --noEmit` in the app directory. */
export async function typecheck(dir) {
  const res = await run('node_modules/.bin/tsc --noEmit -p .', { cwd: dir, timeoutMs: 120_000 });
  return { ok: res.code === 0 && !res.timedOut, output: res.output.trim() };
}

/** Starts `npm start` on `port` and waits until GET / answers. */
export async function startApp(dir, port, { timeoutMs = 45_000 } = {}) {
  const child = spawn('npm start', {
    cwd: dir,
    shell: true,
    detached: true,
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', c => (logs += c));
  child.stderr.on('data', c => (logs += c));
  let exited = false;
  child.on('exit', () => (exited = true));

  const stop = async () => {
    killGroup(child, 'SIGTERM');
    await new Promise(r => setTimeout(r, 200));
    killGroup(child, 'SIGKILL');
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited) break;
    try {
      // Any HTTP answer means it is up; a broken page fails the first check instead.
      await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(2000) });
      return { stop, logs: () => logs };
    } catch {
      // not up yet
    }
    await new Promise(r => setTimeout(r, 250));
  }
  await stop();
  throw new Error(
    `App did not start on port ${port} (${exited ? 'process exited' : 'timeout'}):\n${logs.slice(-2000)}`
  );
}

/**
 * Grader context. A grader is `export default async function (t)` and calls
 * `t.check(name, fn)` for each behaviour. The first failing check stops the
 * grader, so a broken app fails fast.
 */
export function createGraderContext({ baseUrl, browser, expect }) {
  const checks = [];
  const contexts = [];

  class CheckFailed extends Error {}

  return {
    baseUrl,
    browser,
    expect,
    checks,
    CheckFailed,

    url(p = '/') {
      return new URL(p, baseUrl).toString();
    },

    async check(name, fn) {
      const started = Date.now();
      try {
        await fn();
        checks.push({ name, ok: true, ms: Date.now() - started });
      } catch (err) {
        const message = String(err?.message ?? err)
          .replace(ANSI, '')
          .slice(0, 1500);
        checks.push({ name, ok: false, ms: Date.now() - started, error: message });
        throw new CheckFailed(name);
      }
    },

    /**
     * Opens a page in a fresh browser context (a separate "user"). Counts the
     * page's network messages (WebSocket frames sent plus HTTP requests) in
     * `page.netSent()`, and waits briefly for a live connection if the page
     * opens one.
     */
    async open(p = '/', { context } = {}) {
      const ctx = context ?? (await browser.newContext());
      if (!context) contexts.push(ctx);
      const page = await ctx.newPage();
      page.setDefaultTimeout(7_000);
      page.setDefaultNavigationTimeout(20_000);
      let sent = 0;
      let wsOpened = false;
      let firstFrame;
      const framed = new Promise(r => (firstFrame = r));
      page.on('websocket', ws => {
        wsOpened = true;
        ws.on('framesent', () => {
          sent++;
          firstFrame();
        });
      });
      page.on('request', () => sent++);
      page.netSent = () => sent;
      page.pageErrors = [];
      page.on('pageerror', e => page.pageErrors.push(String(e)));
      await page.goto(this.url(p), { waitUntil: 'load' });
      await page.waitForTimeout(100);
      if (wsOpened) await Promise.race([framed, page.waitForTimeout(3000)]);
      return page;
    },

    async newContext() {
      const ctx = await browser.newContext();
      contexts.push(ctx);
      return ctx;
    },

    /** Raw HTML of a GET, as a crawler or curl sees it (no JavaScript). */
    async html(p = '/') {
      const res = await fetch(this.url(p));
      return { status: res.status, text: await res.text() };
    },

    /** Marks the window so a later check can tell whether a full reload happened. */
    async markWindow(page) {
      await page.evaluate(() => (window.__evalMarker = 'kept'));
    },
    async windowKept(page) {
      return page.evaluate(() => window.__evalMarker === 'kept');
    },

    async close() {
      await Promise.all(contexts.map(c => c.close().catch(() => {})));
    }
  };
}

/** Imports and runs a task's grader against a running app. */
export async function grade({ taskId, baseUrl, browser, expect }) {
  const t = createGraderContext({ baseUrl, browser, expect });
  const graderFile = path.join(TASKS_DIR, taskId, 'grader.mjs');
  const { default: grader } = await import(pathToFileURL(graderFile).href);
  try {
    await grader(t);
  } catch (err) {
    if (!(err instanceof t.CheckFailed)) {
      t.checks.push({ name: 'grader', ok: false, error: String(err?.stack ?? err).slice(0, 1500) });
    }
  } finally {
    await t.close();
  }
  return t.checks;
}
