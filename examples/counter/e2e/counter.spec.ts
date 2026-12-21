/**
 * Counter example, end to end: real server, real WebSocket, real Rust broker.
 */

import { test, expect, type Page } from '@playwright/test';
import { dropConnection, openLive, socketCount, waitForConnected } from './helpers';

// The count is the only <div> with `font-bold` (the <h1> also has it).
const count = (page: Page) => page.locator('div.font-bold');
const plus = (page: Page) => page.locator('button[ts-on\\:click="increment"]');
const minus = (page: Page) => page.locator('button[ts-on\\:click="decrement"]');

test.beforeEach(async ({ page }) => {
  await openLive(page, '/');
});

test('server-renders the initial state', async ({ page }) => {
  await expect(page.locator('h1')).toHaveText('LiveTS Counter');
  await expect(count(page)).toHaveText('0');
  await expect(count(page)).toHaveClass(/text-red-600/);
  await expect(plus(page)).toHaveText('+1');
  await expect(minus(page)).toHaveText('-1');
  await expect(page.locator('#status-message')).toContainText('negative or zero');
});

test('clicking +1 updates the count over the WebSocket', async ({ page }) => {
  await plus(page).click();
  await expect(count(page)).toHaveText('1');
  await expect(count(page)).toHaveClass(/text-green-600/);
  await expect(page.locator('#status-message')).toContainText('positive');

  await minus(page).click();
  await minus(page).click();
  await expect(count(page)).toHaveText('-1');
  await expect(count(page)).toHaveClass(/text-red-600/);
});

test('step slider changes the step and button labels', async ({ page }) => {
  await page.locator('input[type="range"]').fill('5');

  await expect(page.locator('#step-label')).toContainText('Step size: 5');
  await expect(plus(page)).toHaveText('+5');
  await expect(minus(page)).toHaveText('-5');

  await plus(page).click();
  await expect(count(page)).toHaveText('5');
});

test('reset returns the count to zero', async ({ page }) => {
  await plus(page).click();
  await expect(count(page)).toHaveText('1');
  await plus(page).click();
  await expect(count(page)).toHaveText('2');

  await page.getByRole('button', { name: 'Reset' }).click();
  await expect(count(page)).toHaveText('0');
  await expect(count(page)).toHaveClass(/text-red-600/);
});

test('rapid double-click applies both increments', async ({ page }) => {
  // Two events in flight at once: both must be applied, in order, exactly once.
  await plus(page).dblclick();
  await expect(count(page)).toHaveText('2');

  // Burst of clicks without waiting for each patch.
  for (let i = 0; i < 5; i++) await plus(page).click({ delay: 0 });
  await expect(count(page)).toHaveText('7');
});

test('random sets a count whose colour matches its sign', async ({ page }) => {
  const random = page.getByRole('button', { name: 'Random' });
  for (let i = 0; i < 5; i++) {
    const before = await count(page).textContent();
    await random.click();
    // Wait for a change (a repeat of the same number is ~0.5% likely; tolerate it).
    await expect
      .poll(async () => (await count(page).textContent()) !== before, { timeout: 2_000 })
      .toBe(true)
      .catch(() => undefined);

    const value = Number((await count(page).textContent())?.trim());
    expect(value).toBeGreaterThanOrEqual(-100);
    expect(value).toBeLessThanOrEqual(100);
    await expect(count(page)).toHaveClass(value > 0 ? /text-green-600/ : /text-red-600/);
  }
});

test('reconnects after the WebSocket drops and keeps state', async ({ page }) => {
  await plus(page).click();
  await expect(count(page)).toHaveText('1');

  const before = await socketCount(page);
  await dropConnection(page);
  // Connector retries after ~1s.
  await waitForConnected(page, before + 1);

  await plus(page).click();
  await expect(count(page)).toHaveText('2');
});
