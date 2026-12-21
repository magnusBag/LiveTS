/**
 * Declared effects end to end: the todo list reads and writes through the
 * server's db adapter and calls its declared "external" API; a handler that
 * calls an undeclared host is refused on the server, so the request never
 * arrives (the tracking endpoint's hit counter stays at 0).
 */

import { test, expect, type Page } from '@playwright/test';
import { openLive } from './helpers';

const trackHits = async (page: Page): Promise<number> =>
  (await (await page.request.get('/api/track/count')).json()).hits;

test('todos: add and complete through the db adapter', async ({ page }) => {
  await openLive(page, '/todos');
  const before = await page.locator('.todo').count();
  await page.locator('#todo-draft').fill('Ship declared effects');
  await page.locator('#todo-add').click();
  await expect(page.locator('.todo-title').last()).toHaveText('Ship declared effects');
  await expect(page.locator('.todo')).toHaveCount(before + 1);
  await page.locator('.todo-toggle').last().click();
  await expect(page.locator('.todo').last()).toHaveClass(/done/);
});

test('todos: the declared external fetch fills in a suggestion', async ({ page }) => {
  await openLive(page, '/todos');
  await page.locator('#todo-suggest').click();
  await expect(page.locator('#todo-draft')).not.toHaveValue('');
});

test('an undeclared fetch never leaves the server, and the page keeps working', async ({
  page
}) => {
  await openLive(page, '/fixtures/effects');
  const hits = await trackHits(page);
  await page.locator('#todo-track').click();
  // The page still answers events after the refused one
  await page.locator('#todo-draft').fill('after the blocked call');
  await page.locator('#todo-add').click();
  await expect(page.locator('.todo-title').last()).toHaveText('after the blocked call');
  expect(await trackHits(page)).toBe(hits);
});
