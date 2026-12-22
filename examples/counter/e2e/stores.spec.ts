/**
 * Shared stores: a session-scoped cart shown by two different components
 * (shop page and cart page), and a global counter shared by two browsers.
 */

import { test, expect, type Browser } from '@playwright/test';
import { openLive } from './helpers';

test.describe('session store (cart)', () => {
  test('two components in one browser session stay in step, live', async ({ context }) => {
    const shop = await context.newPage();
    const cartPage = await context.newPage();
    await openLive(shop, '/fixtures/shop');
    await openLive(cartPage, '/fixtures/cart');
    await expect(cartPage.locator('#cart-empty')).toBeVisible();

    await shop.locator('#add-apple').click();
    await shop.locator('#add-apple').click();
    await shop.locator('#add-fig').click();
    await expect(shop.locator('#cart-count')).toHaveText('3');
    // The other tab, a different component, is patched without any input
    await expect(cartPage.locator('#cart-count')).toHaveText('3');
    await expect(cartPage.locator('.cart-line[data-sku="apple"] .qty')).toHaveText('2');
    await expect(cartPage.locator('.cart-line[data-sku="fig"] .qty')).toHaveText('1');

    await cartPage.locator('.cart-line[data-sku="apple"] .remove').click();
    await expect(shop.locator('#cart-count')).toHaveText('1');
    await cartPage.locator('#cart-clear').click();
    await expect(shop.locator('#cart-count')).toHaveText('0');
    await expect(cartPage.locator('#cart-empty')).toBeVisible();
  });

  test('the cart survives live navigation and a full reload', async ({ page }) => {
    await openLive(page, '/fixtures/shop');
    await page.locator('#add-pear').click();
    await expect(page.locator('#cart-count')).toHaveText('1');

    await page.locator('#cart-badge').click();
    await expect(page).toHaveURL(/\/fixtures\/cart$/);
    await expect(page.locator('.cart-line[data-sku="pear"] .qty')).toHaveText('1');

    await page.reload();
    await expect(page.locator('.cart-line[data-sku="pear"] .qty')).toHaveText('1');
  });

  test('another browser session has its own cart', async ({ page, browser }) => {
    await openLive(page, '/fixtures/shop');
    await page.locator('#add-fig').click();
    await expect(page.locator('#cart-count')).toHaveText('1');

    const other = await browser.newContext();
    try {
      const otherPage = await other.newPage();
      await openLive(otherPage, '/fixtures/cart');
      await expect(otherPage.locator('#cart-empty')).toBeVisible();
      await expect(otherPage.locator('#cart-count')).toHaveText('0');
    } finally {
      await other.close();
    }
  });

  test('the session cookie is HttpOnly', async ({ page, context }) => {
    await openLive(page, '/fixtures/shop');
    const cookie = (await context.cookies()).find(c => c.name === 'livets_sid');
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe('Lax');
    expect(await page.evaluate(() => document.cookie)).not.toContain('livets_sid');
  });
});

test.describe('global store (shared counter)', () => {
  async function openIn(browser: Browser) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await openLive(page, '/fixtures/shared-counter');
    return { context, page };
  }

  test('two browsers see one count', async ({ browser }) => {
    const a = await openIn(browser);
    const b = await openIn(browser);
    try {
      const count = (p: typeof a.page) =>
        p
          .locator('#shared-count')
          .textContent()
          .then(t => Number(t));
      const start = await count(a.page);
      await expect.poll(() => count(b.page)).toBe(start);

      await a.page.locator('#shared-increment').click();
      await expect.poll(() => count(b.page)).toBe(start + 1);
      await b.page.locator('#shared-increment').click();
      await b.page.locator('#shared-increment').click();
      await expect.poll(() => count(a.page)).toBe(start + 3);
      await expect.poll(() => count(b.page)).toBe(start + 3);
    } finally {
      await a.context.close();
      await b.context.close();
    }
  });
});
