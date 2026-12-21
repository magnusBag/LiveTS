/**
 * A component whose render() returns more than one top-level element.
 * Before, only the first element was tracked: the page rendered correctly
 * but changes inside the other roots were never patched.
 */

import { test, expect } from '@playwright/test';
import { openLive } from './helpers';

test.describe('multi-root components', () => {
  test('updates every top-level element', async ({ page }) => {
    await openLive(page, '/fixtures/multi-root');

    const root = page.locator('[data-livets-id]');
    await expect(root).toHaveCount(1);
    await expect(root).toHaveAttribute('data-livets-root', '');
    // The wrapper takes no box of its own.
    expect(await root.evaluate(el => getComputedStyle(el).display)).toBe('contents');

    await page.locator('#mr-inc').click();
    await expect(page.locator('.mr-count')).toHaveText('1');
    await expect(page.locator('.mr-label')).toHaveText('Clicked 1 times');

    await page.locator('#mr-inc').click();
    await expect(page.locator('.mr-count')).toHaveText('2');
    await expect(page.locator('.mr-label')).toHaveText('Clicked 2 times');
  });

  test('roots can be added and removed', async ({ page }) => {
    await openLive(page, '/fixtures/multi-root');

    await page.locator('#mr-footer').click();
    await expect(page.locator('#mr-foot')).toHaveText('Footer at 0');
    await page.locator('#mr-inc').click();
    await expect(page.locator('#mr-foot')).toHaveText('Footer at 1');
    await expect(page.locator('.mr-label')).toHaveText('Clicked 1 times');
    await page.locator('#mr-footer').click();
    await expect(page.locator('#mr-foot')).toHaveCount(0);
  });

  test('switching between one root and several keeps updating', async ({ page }) => {
    await openLive(page, '/fixtures/multi-root');
    const root = page.locator('[data-livets-id]');

    await page.locator('#mr-solo').click();
    await expect(page.locator('#mr-nav')).toHaveCount(0);
    // A single root carries the id itself, no wrapper.
    await expect(root).toHaveCount(1);
    expect(await root.evaluate(el => el.tagName)).toBe('MAIN');

    await page.locator('#mr-inc').click();
    await expect(page.locator('.mr-count')).toHaveText('1');

    await page.locator('#mr-solo').click();
    await expect(page.locator('.mr-label')).toHaveText('Clicked 1 times');
    await expect(root).toHaveAttribute('data-livets-root', '');
    await page.locator('#mr-inc').click();
    await expect(page.locator('.mr-count')).toHaveText('2');
    await expect(page.locator('.mr-label')).toHaveText('Clicked 2 times');
  });
});
