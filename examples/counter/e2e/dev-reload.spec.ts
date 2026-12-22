/**
 * Dev reload (`livets dev`): edits to a running app show up in the open page
 * without a page reload, and component state survives.
 *
 * Each test copies src/fixtures/dev-app to a temp dir, starts the real runner
 * there (packages/core/dist/cli/index.js) on E2E_DEV_PORT (default 4350, WS broker
 * on +1; +2 per extra parallel worker), edits the copy and waits for the
 * runner's one-line status (`[livets] reload ok …` / `[livets] reload failed …`),
 * which is exactly what an agent would wait on.
 */

import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  realpathSync
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { defaultDevStateFile } from '@magnusbag/livets-core';
import { instrumentWebSocket, socketCount, waitForConnected } from './helpers';

const BASE_PORT = Number(process.env.E2E_DEV_PORT ?? 4350);
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI = join(REPO_ROOT, 'packages/core/dist/cli/index.js');
const FIXTURE = fileURLToPath(new URL('../src/fixtures/dev-app', import.meta.url));

class DevSession {
  readonly lines: string[] = [];
  private proc?: ChildProcess;
  private stderr = '';

  private constructor(
    readonly dir: string,
    readonly port: number
  ) {}

  static async start(port: number): Promise<DevSession> {
    // realpath: the runner reports paths relative to its (resolved) cwd
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'livets-dev-e2e-')));
    cpSync(FIXTURE, join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{ "private": true, "type": "module" }\n');
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
    const session = new DevSession(dir, port);
    session.spawn();
    await session.waitForLine(/^\[livets\] start ok \d+ms$/, 0);
    return session;
  }

  private spawn(): void {
    const proc = spawn(process.execPath, [CLI, 'dev', 'src/index.ts'], {
      cwd: this.dir,
      env: { ...process.env, PORT: String(this.port), LIVETS_SECRET: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let buffer = '';
    proc.stdout!.on('data', chunk => {
      buffer += String(chunk);
      const parts = buffer.split('\n');
      buffer = parts.pop()!;
      this.lines.push(...parts);
    });
    proc.stderr!.on('data', chunk => (this.stderr += String(chunk)));
    this.proc = proc;
  }

  get base(): string {
    return `http://localhost:${this.port}`;
  }

  /** Waits for the first `[livets]` line at or after `from` that matches. */
  async waitForLine(re: RegExp, from: number, timeoutMs = 20_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const line = this.lines.slice(from).find(l => re.test(l));
      if (line) return line;
      if (this.proc?.exitCode !== null) break;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(
      `no line matching ${re} (lines: ${JSON.stringify(this.lines)}, stderr: ${this.stderr.slice(-2000)})`
    );
  }

  /**
   * Rewrites a file of the copied app and returns the next `[livets] reload`
   * line (ok or failed) printed after it.
   */
  async edit(file: string, change: (source: string) => string): Promise<string> {
    const path = join(this.dir, 'src', file);
    const before = readFileSync(path, 'utf8');
    const after = change(before);
    expect(after, `edit of ${file} must change it`).not.toBe(before);
    const from = this.lines.length;
    writeFileSync(path, after);
    return this.waitForLine(/^\[livets\] reload (ok|failed) /, from);
  }

  async status(): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.base}/livets/dev/status`);
    expect(res.ok).toBe(true);
    return (await res.json()) as Record<string, unknown>;
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise<void>(r => proc.once('exit', () => r()));
      proc.kill('SIGINT'); // runner drains the app, then exits
      const timer = setTimeout(() => proc.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(timer);
    }
    rmSync(this.dir, { recursive: true, force: true });
    rmSync(defaultDevStateFile(this.port, this.dir), { force: true });
  }
}

/** Opens the app, sets a marker and counts main-frame navigations. */
async function open(page: Page, dev: DevSession): Promise<() => number> {
  let navigations = 0;
  page.on('framenavigated', f => {
    if (f === page.mainFrame()) navigations++;
  });
  await instrumentWebSocket(page);
  await page.goto(`${dev.base}/`, { waitUntil: 'domcontentloaded' });
  await waitForConnected(page);
  await page.evaluate(() => {
    (window as unknown as { __marker: string }).__marker = 'still-here';
  });
  return () => navigations;
}

async function clickTimes(page: Page, n: number): Promise<void> {
  const count = page.locator('#dev-count');
  const start = Number(await count.textContent());
  for (let i = 1; i <= n; i++) {
    await page.locator('#dev-increment').click();
    await expect(count).toHaveText(String(start + i));
  }
}

async function expectNotReloaded(page: Page, navigations: () => number): Promise<void> {
  expect(await page.evaluate(() => (window as unknown as { __marker?: string }).__marker)).toBe(
    'still-here'
  );
  expect(navigations()).toBe(1);
}

test.describe('dev reload (livets dev)', () => {
  test.describe.configure({ mode: 'serial' });

  let dev: DevSession;

  test.beforeEach(async () => {
    dev = await DevSession.start(BASE_PORT + 2 * test.info().parallelIndex);
  });

  test.afterEach(async () => {
    await dev?.stop();
  });

  test('editing a component file swaps it in place: page updates, count kept, no reload', async ({
    page
  }) => {
    const navigations = await open(page, dev);
    await clickTimes(page, 3);
    const sockets = await socketCount(page);

    const line = await dev.edit('counter.ts', s =>
      s.replace('<h1 id="dev-title">Dev counter</h1>', '<h1 id="dev-title">Edited counter</h1>')
    );
    expect(line).toMatch(/^\[livets\] reload ok \d+ms hot src\/counter\.ts$/);

    await expect(page.locator('#dev-title')).toHaveText('Edited counter');
    await expect(page.locator('#dev-count')).toHaveText('3');
    // The new class handles events, from the kept state
    await clickTimes(page, 1);
    await expect(page.locator('#dev-count')).toHaveText('4');
    // Same socket: a hot swap needs no reconnect
    expect(await socketCount(page)).toBe(sockets);
    await expectNotReloaded(page, navigations);

    const status = await dev.status();
    expect(status).toMatchObject({ seq: 1, status: 'ok', mode: 'hot', files: ['src/counter.ts'] });
  });

  test('editing the server entry restarts it: the page reconnects and keeps its state', async ({
    page
  }) => {
    const navigations = await open(page, dev);
    await clickTimes(page, 2);
    const sockets = await socketCount(page);

    const line = await dev.edit('index.ts', s => `${s}\n// edited by the e2e test\n`);
    expect(line).toMatch(/^\[livets\] reload ok \d+ms restart src\/index\.ts$/);

    await waitForConnected(page, sockets + 1);
    await expect(page.locator('#dev-count')).toHaveText('2');
    await clickTimes(page, 1);
    await expectNotReloaded(page, navigations);
    await expect(page.locator('#livets-connection-lost')).toHaveCount(0);
  });

  test('state that no longer fits the component is dropped with a console note', async ({
    page
  }) => {
    const notes: string[] = [];
    page.on('console', m => {
      if (m.text().startsWith('[livets]')) notes.push(m.text());
    });
    const navigations = await open(page, dev);
    await clickTimes(page, 2);

    const line = await dev.edit('counter.ts', s =>
      s
        .replace('count: number;', 'count: number;\n  label: string;')
        .replace('{ count: 0 };', "{ count: 0, label: 'fresh' };")
        .replace(
          '<h1 id="dev-title">Dev counter</h1>',
          '<h1 id="dev-title">${this.state.label}</h1>'
        )
    );
    expect(line).toMatch(/^\[livets\] reload ok \d+ms hot src\/counter\.ts$/);

    await expect(page.locator('#dev-title')).toHaveText('fresh');
    await expect(page.locator('#dev-count')).toHaveText('0');
    await expect.poll(() => notes.join('\n')).toContain('DevCounter state no longer fits');
    expect(notes.join('\n')).toContain('added: label');
    await expectNotReloaded(page, navigations);
  });

  test('a broken component reports reload failed with file:line; the old code keeps running', async ({
    page
  }) => {
    const navigations = await open(page, dev);
    await clickTimes(page, 1);
    const original = readFileSync(join(dev.dir, 'src/counter.ts'), 'utf8');

    const failed = await dev.edit('counter.ts', s =>
      s.replace('count: this.state.count + 1', 'count: this.state.count +')
    );
    expect(failed).toMatch(/^\[livets\] reload failed src\/counter\.ts:\d+ \S/);
    const status = await dev.status();
    expect(status).toMatchObject({ status: 'failed', mode: 'hot', file: 'src/counter.ts' });
    expect(typeof status.line).toBe('number');

    // Old code still serves events
    await clickTimes(page, 1);

    const fixed = await dev.edit('counter.ts', () =>
      original.replace('Dev counter</h1>', 'Fixed counter</h1>')
    );
    expect(fixed).toMatch(/^\[livets\] reload ok \d+ms hot src\/counter\.ts$/);
    await expect(page.locator('#dev-title')).toHaveText('Fixed counter');
    await expect(page.locator('#dev-count')).toHaveText('2');
    expect(await dev.status()).toMatchObject({ status: 'ok', mode: 'hot' });
    await expectNotReloaded(page, navigations);
  });

  test('a CSS change reloads stylesheets without reloading the page', async ({ page }) => {
    const navigations = await open(page, dev);
    await clickTimes(page, 1);
    const title = page.locator('#dev-title');
    await expect(title).toHaveCSS('color', 'rgb(0, 0, 255)');

    const line = await dev.edit('style.css', s => s.replace('rgb(0, 0, 255)', 'rgb(255, 0, 0)'));
    expect(line).toMatch(/^\[livets\] reload ok \d+ms css src\/style\.css$/);

    await expect(title).toHaveCSS('color', 'rgb(255, 0, 0)');
    await expect(page.locator('link[rel="stylesheet"]')).toHaveCount(1);
    await expect(page.locator('#dev-count')).toHaveText('1');
    await expectNotReloaded(page, navigations);
  });

  test('the other files of a failed reload are applied once the broken one is fixed', async ({
    page
  }) => {
    await open(page, dev);
    const original = readFileSync(join(dev.dir, 'src/counter.ts'), 'utf8');
    const css = join(dev.dir, 'src/style.css');
    // One batch: a good CSS change and a broken component
    writeFileSync(css, readFileSync(css, 'utf8').replace('rgb(0, 0, 255)', 'rgb(255, 0, 0)'));
    const failed = await dev.edit('counter.ts', s => s.replace('count + 1', 'count +'));
    expect(failed).toMatch(/^\[livets\] reload failed src\/counter\.ts:\d+/);

    const fixed = await dev.edit('counter.ts', () => `${original}\n// fixed\n`);
    expect(fixed).toMatch(/^\[livets\] reload ok \d+ms hot src\/counter\.ts src\/style\.css$/);
    await expect(page.locator('#dev-title')).toHaveCSS('color', 'rgb(255, 0, 0)');
  });

  test('an app that fails to start reports it, keeps the status endpoint up, and recovers', async ({
    page
  }) => {
    const navigations = await open(page, dev);
    await clickTimes(page, 2);
    const sockets = await socketCount(page);
    const original = readFileSync(join(dev.dir, 'src/index.ts'), 'utf8');

    const failed = await dev.edit('index.ts', s =>
      s.replace(
        'const app = new Hono();',
        "const app = new Hono();\nthrow new Error('boom at startup');"
      )
    );
    expect(failed).toMatch(/^\[livets\] reload failed src\/index\.ts:\d+ Error: boom at startup$/);
    // The runner answers for the app while it is down
    expect(await dev.status()).toMatchObject({
      status: 'failed',
      mode: 'restart',
      file: 'src/index.ts',
      message: 'Error: boom at startup'
    });
    expect((await fetch(`${dev.base}/`)).status).toBe(503);

    const fixed = await dev.edit('index.ts', () => `${original}\n// fixed\n`);
    expect(fixed).toMatch(/^\[livets\] reload ok \d+ms restart src\/index\.ts$/);
    await waitForConnected(page, sockets + 1);
    await expect(page.locator('#dev-count')).toHaveText('2');
    await clickTimes(page, 1);
    await expectNotReloaded(page, navigations);
  });
});
