/**
 * Restart / deploy recovery.
 *
 * These tests spawn their own fixture server (src/fixtures/restart-server.ts)
 * on E2E_RESTART_PORT (default 4250, WS broker on +1; +2 per extra parallel
 * worker), then kill it and start
 * it again mid-session. A real process restart is the honest test: all
 * in-memory component state is gone and only the signed join token (and, for
 * the persisted fixture, the file-backed StateStore) survive.
 *
 * Each test checks the page was NOT reloaded: `window.__marker` survives and
 * no main-frame navigation happened.
 */

import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { instrumentWebSocket, socketCount, waitForConnected } from './helpers';

const BASE_PORT = Number(process.env.E2E_RESTART_PORT ?? 4250);
// Set per test: BASE_PORT for worker 0, +2 per extra parallel worker (--repeat-each)
let PORT = BASE_PORT;
let BASE = `http://localhost:${PORT}`;
const EXAMPLE_DIR = fileURLToPath(new URL('..', import.meta.url));

let stateDir: string;
let proc: ChildProcess | undefined;

async function startServer(): Promise<void> {
  // `node --import tsx` (not the tsx CLI) so the signals reach the server itself
  proc = spawn(process.execPath, ['--import', 'tsx', 'src/fixtures/restart-server.ts'], {
    cwd: EXAMPLE_DIR,
    env: { ...process.env, PORT: String(PORT), STATE_FILE: join(stateDir, 'state.json') },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  proc.stderr?.on('data', d => (stderr += String(d)));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`fixture server exited: ${stderr}`);
    try {
      const res = await fetch(`${BASE}/healthz`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`fixture server did not start: ${stderr}`);
}

async function stopServer(signal: NodeJS.Signals): Promise<void> {
  const p = proc;
  proc = undefined;
  if (!p || p.exitCode !== null || p.signalCode !== null) return;
  const exited = new Promise<void>(r => p.once('exit', () => r()));
  p.kill(signal);
  await exited;
}

/** Opens a fixture page, sets a marker and counts main-frame navigations. */
async function openWithMarker(page: Page, path: string): Promise<() => number> {
  let navigations = 0;
  page.on('framenavigated', f => {
    if (f === page.mainFrame()) navigations++;
  });
  await instrumentWebSocket(page);
  await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' });
  await waitForConnected(page);
  await page.evaluate(() => {
    (window as unknown as { __marker: string }).__marker = 'still-here';
  });
  return () => navigations;
}

const marker = (page: Page) =>
  page.evaluate(() => (window as unknown as { __marker?: string }).__marker);

test.describe('server restart recovery', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async () => {
    PORT = BASE_PORT + 2 * test.info().parallelIndex;
    BASE = `http://localhost:${PORT}`;
    stateDir = mkdtempSync(join(tmpdir(), 'livets-restart-'));
    await startServer();
  });

  test.afterEach(async () => {
    await stopServer('SIGKILL');
    rmSync(stateDir, { recursive: true, force: true });
  });

  test('graceful restart (SIGTERM drain): persisted state is restored without a reload', async ({
    page
  }) => {
    const navigations = await openWithMarker(page, '/fixtures/restart-persisted?label=kept');
    const count = page.locator('#restart-count');
    for (let i = 1; i <= 3; i++) {
      await page.locator('#restart-increment').click();
      await expect(count).toHaveText(String(i));
    }
    const sockets = await socketCount(page);

    await stopServer('SIGTERM'); // drains: ["d"] + close 1012
    await startServer();

    await waitForConnected(page, sockets + 1);
    // The recovered component continues from the persisted count
    await page.locator('#restart-increment').click();
    await expect(count).toHaveText('4');
    await expect(page.locator('#restart-label')).toHaveText('kept');

    expect(await marker(page)).toBe('still-here');
    expect(navigations()).toBe(1);
    await expect(page.locator('#livets-connection-lost')).toHaveCount(0);
  });

  test('crash (SIGKILL): component is re-mounted from its token without a reload', async ({
    page
  }) => {
    const navigations = await openWithMarker(page, '/fixtures/restart?label=crash');
    const count = page.locator('#restart-count');
    await page.locator('#restart-increment').click();
    await page.locator('#restart-increment').click();
    await expect(count).toHaveText('2');
    const sockets = await socketCount(page);

    await stopServer('SIGKILL');
    await startServer();

    await waitForConnected(page, sockets + 1);
    // Not persisted: the re-mount starts from mount() and the DOM is brought
    // in line with it by a root replace.
    await expect(count).toHaveText('0');
    await expect(page.locator('#restart-label')).toHaveText('crash');
    await page.locator('#restart-increment').click();
    await expect(count).toHaveText('1');

    expect(await marker(page)).toBe('still-here');
    expect(navigations()).toBe(1);
  });
});
