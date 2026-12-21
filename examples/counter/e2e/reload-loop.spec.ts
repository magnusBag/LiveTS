/**
 * Reload-loop protection: when the server cannot recover a component it sends
 * ["r"] and the client reloads, but at most 3 times in 30 s per tab. After
 * that it shows a "Connection lost. Click to reload." banner instead of
 * hammering the server (e.g. nodes with mismatched secrets).
 */

import { test, expect } from '@playwright/test';

test('a client that keeps getting ["r"] stops reloading and shows a banner', async ({ page }) => {
  // On every page load, before the connector joins, make the component unknown
  // to the server and its token invalid: every join is answered with ["r"].
  // (An init script rather than page.route: Chromium's local-network-access
  // checks block the WebSocket from a fulfilled response.)
  await page.addInitScript(() => {
    try {
      if (sessionStorage.getItem('test:no-tamper')) return;
    } catch {
      // ignore
    }
    document.addEventListener('DOMContentLoaded', () => {
      const root = document.querySelector('[data-livets-id]');
      root?.setAttribute('data-livets-id', '00000000-0000-4000-8000-000000000000');
      root?.setAttribute('data-livets-token', 'forged');
    });
  });

  let loads = 0;
  page.on('load', () => loads++);
  await page.goto('/fixtures/echo');

  const banner = page.locator('#livets-connection-lost');
  await expect(banner).toBeVisible({ timeout: 15_000 });
  await expect(banner).toHaveText('Connection lost. Click to reload.');
  // First load + 3 automatic reloads, then it stops
  expect(loads).toBe(4);
  await page.waitForTimeout(1500);
  expect(loads).toBe(4);

  // Clicking is an explicit user reload; it resets the counter
  await page.evaluate(() => sessionStorage.setItem('test:no-tamper', '1'));
  await banner.click();
  await expect(page.locator('#echo-fixture')).toBeVisible();
  await expect(banner).toHaveCount(0);
  expect(loads).toBe(5);
});
