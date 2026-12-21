/**
 * Server-initiated updates: the server pushes patches without any client
 * event, driven by managed timers (clock fixture) and pub/sub (chat fixture).
 */

import { test, expect, type Browser, type Page } from '@playwright/test';
import { componentId, dropConnection, openLive, socketCount, waitForConnected } from './helpers';

const ticks = async (page: Page) =>
  Number((await page.locator('#clock-ticks').textContent())?.trim());

test.describe('clock fixture (managed timers)', () => {
  test('ticks without any user input', async ({ page }) => {
    await openLive(page, '/fixtures/clock');
    const start = await ticks(page);
    const time = await page.locator('#clock-time').textContent();
    await expect.poll(() => ticks(page)).toBeGreaterThanOrEqual(start + 3);
    await expect(page.locator('#clock-time')).not.toHaveText(time ?? '');
  });

  test('pausing clears the interval; resuming restarts it', async ({ page }) => {
    await openLive(page, '/fixtures/clock');
    await expect.poll(() => ticks(page)).toBeGreaterThanOrEqual(1);
    await page.locator('#clock-toggle').click();
    await expect(page.locator('#clock-toggle')).toHaveText('Resume');
    const paused = await ticks(page);
    await page.waitForTimeout(600);
    expect(await ticks(page)).toBe(paused);
    await page.locator('#clock-toggle').click();
    await expect(page.locator('#clock-toggle')).toHaveText('Pause');
    await expect.poll(() => ticks(page)).toBeGreaterThan(paused);
  });

  test('after a reconnect the page shows current server state and keeps ticking', async ({
    page
  }) => {
    await openLive(page, '/fixtures/clock');
    await expect.poll(() => ticks(page)).toBeGreaterThanOrEqual(1);
    const before = await socketCount(page);
    await dropConnection(page);
    // Ticks happen on the server while the socket is down (pushes are skipped)
    const atDrop = await ticks(page);
    await waitForConnected(page, before + 1);
    await expect.poll(() => ticks(page)).toBeGreaterThan(atDrop + 2);
    // The replaced root is fully live: its handlers still work
    await page.locator('#clock-toggle').click();
    await expect(page.locator('#clock-toggle')).toHaveText('Resume');
  });

  test('a closed page leaves no interval running', async ({ browser, request }) => {
    // Default reconnect grace is 10 s before the server reaps the component
    test.setTimeout(45_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    await openLive(page, '/fixtures/clock');
    const id = await componentId(page);
    const live = async () =>
      ((await (await request.get('/fixtures/clock/status')).json()) as { liveClocks: string[] })
        .liveClocks;
    await expect.poll(live).toContain(id);

    await context.close();

    await expect.poll(live, { timeout: 25_000, intervals: [500] }).not.toContain(id);
    // A leaked interval would tick again (every 200 ms) and re-register the id
    await new Promise(r => setTimeout(r, 1000));
    expect(await live()).not.toContain(id);
  });
});

test.describe('chat fixture (pub/sub between users)', () => {
  async function openChat(browser: Browser, room: string, name: string) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await openLive(page, `/fixtures/chat?room=${room}&name=${name}`);
    return { context, page };
  }

  async function say(page: Page, text: string) {
    await page.locator('#chat-input').fill(text);
    await page.locator('#chat-send').click();
  }

  const messages = (page: Page) => page.locator('#chat-messages .chat-message');

  test('two browser contexts see each other’s messages', async ({ browser }) => {
    const room = `room-${test.info().testId}-${Date.now()}`;
    const alice = await openChat(browser, room, 'alice');
    const bob = await openChat(browser, room, 'bob');
    try {
      await say(alice.page, 'hi bob');
      await expect(messages(bob.page)).toHaveText(['alice: hi bob']);
      await expect(messages(alice.page)).toHaveText(['alice: hi bob']);
      await expect(alice.page.locator('#chat-input')).toHaveValue('');

      await say(bob.page, 'hi <alice> & co');
      await expect(messages(alice.page)).toHaveText(['alice: hi bob', 'bob: hi <alice> & co']);
      await expect(messages(bob.page)).toHaveText(['alice: hi bob', 'bob: hi <alice> & co']);
    } finally {
      await alice.context.close();
      await bob.context.close();
    }
  });

  test('a broadcast from an HTTP route reaches every open page', async ({ browser, request }) => {
    const room = `room-${test.info().testId}-${Date.now()}`;
    const a = await openChat(browser, room, 'a');
    const b = await openChat(browser, room, 'b');
    try {
      const res = await request.post(`/fixtures/chat/${room}/announce`, {
        data: { from: 'server', text: 'maintenance at noon' }
      });
      expect(res.ok()).toBe(true);
      await expect(messages(a.page)).toHaveText(['server: maintenance at noon']);
      await expect(messages(b.page)).toHaveText(['server: maintenance at noon']);
    } finally {
      await a.context.close();
      await b.context.close();
    }
  });

  test('rooms are isolated', async ({ browser }) => {
    const stamp = `${test.info().testId}-${Date.now()}`;
    const a = await openChat(browser, `a-${stamp}`, 'a');
    const b = await openChat(browser, `b-${stamp}`, 'b');
    try {
      await say(a.page, 'only for room a');
      await expect(messages(a.page)).toHaveText(['a: only for room a']);
      await b.page.waitForTimeout(300);
      await expect(messages(b.page)).toHaveCount(0);
    } finally {
      await a.context.close();
      await b.context.close();
    }
  });
});
