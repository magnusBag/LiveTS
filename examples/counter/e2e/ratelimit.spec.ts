/**
 * Rate limiting against /fixtures/ratelimit: a handler declared with
 * `@Event({ rateLimit: { max: 2, per: '1m' } })`, and the per-connection
 * limit in the Rust broker (a flood is dropped, then the socket is closed
 * with 1008 and the client reconnects).
 */

import { test, expect } from '@playwright/test';
import { openLive, sendRaw, waitForConnected, componentId } from './helpers';

test.describe('rate limiting (/fixtures/ratelimit)', () => {
  test.beforeEach(async ({ page }) => {
    await openLive(page, '/fixtures/ratelimit');
  });

  test('extra calls to a limited handler are dropped, acked and reported', async ({ page }) => {
    const warnings: string[] = [];
    page.on('console', msg => {
      if (msg.type() === 'warning') warnings.push(msg.text());
    });
    await page.evaluate(() => {
      const w = window as unknown as { __rl: unknown[] };
      w.__rl = [];
      document.addEventListener('livets:ratelimit', e => w.__rl.push((e as CustomEvent).detail));
    });

    const button = page.locator('#rl-save');
    for (let i = 0; i < 5; i++) await button.click();

    // Only two calls ran; the rest were dropped and their loading state cleared
    await expect.poll(() => page.evaluate(() => (window as any).__rl.length)).toBe(3);
    await expect(page.locator('#rl-saves')).toHaveText('2');
    await expect(button).not.toHaveClass(/\bts-loading\b/);
    await expect(button).not.toHaveAttribute('aria-busy', /.*/);
    await expect(page.locator('[data-livets-id]')).not.toHaveClass(/\bts-loading\b/);

    const notices = await page.evaluate(() => (window as any).__rl);
    expect(notices[0]).toMatchObject({ scope: 'event', event: 'save' });
    expect(notices[0].retryAfterMs).toBeGreaterThan(0);
    expect(typeof notices[0].ref).toBe('number');

    // Development: a console warning and an on-page notice
    expect(warnings.some(w => w.includes("rate limited (event 'save')"))).toBe(true);
    await expect(page.locator('#livets-dev-notice')).toContainText("event 'save'");

    // Other handlers are unaffected
    await page.locator('#rl-other-btn').click();
    await expect(page.locator('#rl-other')).toHaveText('1');

    // ...and the hits show up in the Prometheus endpoint
    const metrics = await (await page.request.get('/metrics')).text();
    expect(metrics).toMatch(
      /livets_events_total\{component="RateLimitFixture",event="save",outcome="rate_limited"\} [1-9]/
    );
  });

  test('a flooding connection is limited in the broker, closed with 1008, and reconnects', async ({
    page
  }) => {
    const id = await componentId(page);
    await page.evaluate(() => {
      const w = window as unknown as { __lvSockets: WebSocket[]; __close?: number; __t: unknown[] };
      w.__t = [];
      const socket = w.__lvSockets[w.__lvSockets.length - 1]!;
      socket.addEventListener('close', e => (w.__close = e.code));
      socket.addEventListener('message', e => {
        const frame = JSON.parse(String(e.data));
        if (frame[0] === 't') w.__t.push(frame[1]);
      });
    });

    // Far more frames than the default 200 burst + 500 dropped before closing
    const frame = JSON.stringify(['h', id, 'bump', {}]);
    await sendRaw(page, frame); // make sure the socket is usable first
    await page.evaluate(f => {
      const sockets = (window as unknown as { __lvSockets: WebSocket[] }).__lvSockets;
      const socket = sockets[sockets.length - 1]!;
      for (let i = 0; i < 2000 && socket.readyState === WebSocket.OPEN; i++) socket.send(f);
    }, frame);

    await expect.poll(() => page.evaluate(() => (window as any).__close)).toBe(1008);
    const notices = await page.evaluate(() => (window as any).__t);
    expect(notices.length).toBeGreaterThan(0);
    expect(notices[0]).toMatchObject({ scope: 'connection' });

    // The client backs off, reconnects and re-joins the same component (the
    // re-join replaces the root, so the count is the server's)
    await waitForConnected(page, 2);
    await page.waitForTimeout(500);
    const bumped = Number(await page.locator('#rl-other').textContent());
    // About the burst (200) plus what refilled meanwhile got through, not 2000
    expect(bumped).toBeGreaterThan(0);
    expect(bumped).toBeLessThanOrEqual(600);
    await page.locator('#rl-other-btn').click();
    await expect(page.locator('#rl-other')).toHaveText(String(bumped + 1));
  });
});
