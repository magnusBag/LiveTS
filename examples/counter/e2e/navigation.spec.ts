/**
 * Live navigation (`ts-nav` links, back/forward, server-side navigate and
 * redirect) against the nav fixtures (src/fixtures/nav-components.ts).
 *
 * "No full reload" is checked with `window.__marker`: it is set once after the
 * first load and only survives if the document is never replaced.
 */

import { test, expect, type Page } from '@playwright/test';
import { openLive, socketCount, componentId, sentFrames } from './helpers';

async function setMarker(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __marker: string }).__marker = 'kept';
  });
}

function marker(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (window as unknown as { __marker?: string }).__marker);
}

async function isActive(page: Page, id: string): Promise<boolean> {
  const res = await page.request.get(`/fixtures/nav-status?id=${encodeURIComponent(id)}`);
  return ((await res.json()) as { active: boolean }).active;
}

test.describe('live navigation', () => {
  test.beforeEach(async ({ page }) => {
    await openLive(page, '/fixtures/nav-a');
    await setMarker(page);
  });

  test('a ts-nav link swaps the page without a reload', async ({ page }) => {
    const oldId = await componentId(page);
    expect(await isActive(page, oldId)).toBe(true);

    await page.locator('#to-b').click();

    await expect(page).toHaveURL(/\/fixtures\/nav-b$/);
    await expect(page.locator('h1')).toHaveText('Nav B');
    await expect(page).toHaveTitle('Nav B');
    expect(await marker(page)).toBe('kept');
    expect(await socketCount(page)).toBe(1);

    // The old component was left and unmounted right away (no reap timer).
    expect(await sentFrames(page)).toContain(JSON.stringify(['l', oldId]));
    await expect.poll(() => isActive(page, oldId)).toBe(false);
    expect(await isActive(page, await componentId(page))).toBe(true);
  });

  test('the new page is interactive', async ({ page }) => {
    await page.locator('#nav-increment').click();
    await expect(page.locator('#nav-count')).toHaveText('1');

    await page.locator('#to-b').click();
    await expect(page.locator('h1')).toHaveText('Nav B');
    await expect(page.locator('#nav-count')).toHaveText('0');
    await page.locator('#nav-increment').click();
    await page.locator('#nav-increment').click();
    await expect(page.locator('#nav-count')).toHaveText('2');
    expect(await socketCount(page)).toBe(1);
  });

  test('back and forward navigate live', async ({ page }) => {
    await page.locator('#to-b').click();
    await expect(page.locator('h1')).toHaveText('Nav B');
    const bId = await componentId(page);

    await page.goBack();
    await expect(page).toHaveURL(/\/fixtures\/nav-a$/);
    await expect(page.locator('h1')).toHaveText('Nav A');
    await expect(page).toHaveTitle('Nav A');
    await expect.poll(() => isActive(page, bId)).toBe(false);
    // A fresh, working component for A
    await page.locator('#nav-increment').click();
    await expect(page.locator('#nav-count')).toHaveText('1');

    await page.goForward();
    await expect(page).toHaveURL(/\/fixtures\/nav-b$/);
    await expect(page.locator('h1')).toHaveText('Nav B');
    await page.locator('#nav-increment').click();
    await expect(page.locator('#nav-count')).toHaveText('1');

    expect(await marker(page)).toBe('kept');
    expect(await socketCount(page)).toBe(1);
  });

  test('a handler can navigate live with this.navigate()', async ({ page }) => {
    const oldId = await componentId(page);
    await page.locator('#navigate-b').click();

    await expect(page).toHaveURL(/\/fixtures\/nav-b$/);
    await expect(page.locator('h1')).toHaveText('Nav B');
    expect(await marker(page)).toBe('kept');
    expect(await socketCount(page)).toBe(1);
    await expect.poll(() => isActive(page, oldId)).toBe(false);

    await page.locator('#nav-increment').click();
    await expect(page.locator('#nav-count')).toHaveText('1');
  });

  test('a handler can redirect with a full page load', async ({ page }) => {
    await page.locator('#redirect-b').click();
    await expect(page).toHaveURL(/\/fixtures\/nav-b$/);
    await expect(page.locator('h1')).toHaveText('Nav B');
    expect(await marker(page)).toBeUndefined();
  });

  test('links without ts-nav load the page normally', async ({ page }) => {
    await page.locator('#to-b-plain').click();
    await expect(page.locator('h1')).toHaveText('Nav B');
    expect(await marker(page)).toBeUndefined();
  });

  for (const [name, click] of [
    ['ctrl-click', { modifiers: ['ControlOrMeta'] }],
    ['middle click', { button: 'middle' }]
  ] as const) {
    test(`a ${name} is not intercepted`, async ({ page, context }) => {
      const popup = context.waitForEvent('page');
      await page.locator('#to-b').click(click);
      const opened = await popup;
      await opened.waitForLoadState('domcontentloaded');
      await expect(opened.locator('h1')).toHaveText('Nav B');

      await expect(page).toHaveURL(/\/fixtures\/nav-a$/);
      await expect(page.locator('h1')).toHaveText('Nav A');
      expect(await sentFrames(page)).not.toContainEqual(expect.stringMatching(/^\["l"/));
      await opened.close();
    });
  }
});

test.describe('live navigation + client hooks', () => {
  test('hooks on the old page are destroyed when navigating away', async ({ page }) => {
    await openLive(page, '/fixtures/hooks');
    const log = () =>
      page.evaluate(() => [...((window as unknown as { __hookLog?: string[] }).__hookLog ?? [])]);
    await expect.poll(log).toContain('Sparkline:mounted');
    await setMarker(page);

    // A ts-nav link outside the component (inside the swapped layout root).
    await page.evaluate(() => {
      const a = document.createElement('a');
      a.href = '/fixtures/nav-a';
      a.setAttribute('ts-nav', '');
      a.id = 'to-nav-a';
      a.textContent = 'to nav a';
      document.querySelector('[data-livets-root]')!.appendChild(a);
    });
    await page.click('#to-nav-a');

    await expect(page).toHaveURL(/\/fixtures\/nav-a$/);
    expect(await marker(page)).toBe('kept');
    await expect.poll(log).toContain('Sparkline:destroyed');
  });
});
