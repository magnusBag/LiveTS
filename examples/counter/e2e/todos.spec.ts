/**
 * The todo example (a component with state/payload schemas and invariants)
 * in a real browser: payloads from ts-on:input/change/click pass their
 * schemas and the dev checks hold.
 */

import { test, expect } from '@playwright/test';
import { openLive } from './helpers';

test.beforeEach(async ({ page }) => {
  await openLive(page, '/todo-machine');
});

test('adds, toggles, filters and removes todos', async ({ page }) => {
  const items = page.locator('#todo-list li');

  await page.locator('#draft').fill('  buy milk  ');
  await page.locator('#add').click();
  await expect(items).toHaveCount(1);
  // add() trims: the noBlankTodos invariant holds
  await expect(items.first().locator('.text')).toHaveText('buy milk');

  await page.locator('#draft').fill('write tests');
  await page.locator('#add').click();
  await expect(items).toHaveCount(2);
  await expect(page.locator('#remaining')).toHaveText('2 left');

  await items.first().locator('input[type="checkbox"]').check();
  await expect(page.locator('#remaining')).toHaveText('1 left');
  await expect(items.first()).toHaveClass(/done/);

  await page.locator('button.filter[value="active"]').click();
  await expect(items).toHaveCount(1);
  await expect(items.first().locator('.text')).toHaveText('write tests');

  await page.locator('button.filter[value="all"]').click();
  await page.locator('#clear-done').click();
  await expect(items).toHaveCount(1);

  await items.first().locator('button.remove').click();
  await expect(items).toHaveCount(0);
  await expect(page.locator('#remaining')).toHaveText('0 left');
});
