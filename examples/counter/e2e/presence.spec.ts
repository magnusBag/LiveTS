/**
 * Presence ("who's online") in the chat fixture: joins, a closed tab leaving
 * at once, and one user with two tabs. Node crashes and drain handoff are
 * covered at unit level (packages/core/src/__tests__/presence.test.ts), with
 * two server instances over one pub/sub bus.
 */

import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { openLive } from './helpers';

const online = (page: Page) => page.locator('#chat-online .online-user');
const onlineNames = (page: Page) => page.locator('#chat-online .online-name');

async function openTab(context: BrowserContext, room: string, user: string, name = user) {
  const page = await context.newPage();
  await openLive(page, `/fixtures/chat?room=${room}&user=${user}&name=${name}`);
  return page;
}

async function openUser(browser: Browser, room: string, user: string) {
  const context = await browser.newContext();
  const page = await openTab(context, room, user);
  return { context, page };
}

const roomName = () => `presence-${test.info().testId}-${Date.now()}`;

test('users see each other join, with a notice', async ({ browser }) => {
  const room = roomName();
  const alice = await openUser(browser, room, 'alice');
  try {
    // Tracked once the browser joins: the page lists alice herself
    await expect(onlineNames(alice.page)).toHaveText(['alice']);
    const bob = await openUser(browser, room, 'bob');
    try {
      await expect(onlineNames(alice.page)).toHaveText(['alice', 'bob']);
      await expect(onlineNames(bob.page)).toHaveText(['alice', 'bob']);
      await expect(alice.page.locator('#chat-online-count')).toHaveText('2');
      await expect(alice.page.locator('#chat-notice')).toHaveText('bob joined');
    } finally {
      await bob.context.close();
    }
  } finally {
    await alice.context.close();
  }
});

test('closing a tab removes the user right away (no reconnect-grace wait)', async ({
  browser,
  request
}) => {
  const room = roomName();
  const alice = await openUser(browser, room, 'alice');
  const bob = await openUser(browser, room, 'bob');
  try {
    await expect(onlineNames(alice.page)).toHaveText(['alice', 'bob']);
    const closedAt = Date.now();
    // Like a user closing the tab: unload handlers run (pagehide sends a leave)
    await bob.page.close({ runBeforeUnload: true });
    await expect(onlineNames(alice.page)).toHaveText(['alice']);
    // Well under the 10 s reconnect grace the server would otherwise wait
    expect(Date.now() - closedAt).toBeLessThan(5000);
    await expect(alice.page.locator('#chat-notice')).toHaveText('bob left');
    const res = await request.get(`/fixtures/chat/${room}/online`);
    expect(await res.json()).toEqual([{ key: 'alice', tabs: 1 }]);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});

test('two tabs of one user: listed once; offline only after the last tab closes', async ({
  browser
}) => {
  const room = roomName();
  const watcher = await openUser(browser, room, 'watcher');
  const aliceContext = await browser.newContext();
  try {
    const tab1 = await openTab(aliceContext, room, 'alice', 'Alice');
    const tab2 = await openTab(aliceContext, room, 'alice', 'Alice');
    const aliceRow = online(watcher.page).filter({ hasText: 'Alice' });
    await expect(aliceRow).toHaveCount(1);
    await expect(aliceRow.locator('.online-tabs')).toHaveText('2 tabs');
    await expect(online(tab2)).toHaveCount(2);

    await tab1.close({ runBeforeUnload: true });
    await expect(aliceRow.locator('.online-tabs')).toHaveText('1 tab');
    await expect(watcher.page.locator('#chat-notice')).not.toContainText('left');

    await tab2.close({ runBeforeUnload: true });
    await expect(aliceRow).toHaveCount(0);
    await expect(onlineNames(watcher.page)).toHaveText(['watcher']);
    await expect(watcher.page.locator('#chat-notice')).toHaveText('Alice left');
  } finally {
    await aliceContext.close();
    await watcher.context.close();
  }
});

test('a dropped connection that reconnects within the grace does not flap', async ({ browser }) => {
  const room = roomName();
  const watcher = await openUser(browser, room, 'watcher');
  const bob = await openUser(browser, room, 'bob');
  try {
    await expect(onlineNames(watcher.page)).toHaveText(['watcher', 'bob']);
    // Network blip: the socket drops, the connector reconnects and re-joins
    await bob.page.evaluate(() => {
      const sockets = (window as unknown as { __lvSockets: WebSocket[] }).__lvSockets;
      sockets[sockets.length - 1]!.close();
    });
    await bob.page.waitForFunction(() => {
      const sockets = (window as unknown as { __lvSockets: WebSocket[] }).__lvSockets;
      return sockets.length >= 2 && sockets[sockets.length - 1]!.readyState === WebSocket.OPEN;
    });
    await watcher.page.waitForTimeout(300);
    await expect(onlineNames(watcher.page)).toHaveText(['watcher', 'bob']);
    await expect(watcher.page.locator('#chat-notice')).toHaveText('bob joined');
  } finally {
    await bob.context.close();
    await watcher.context.close();
  }
});
