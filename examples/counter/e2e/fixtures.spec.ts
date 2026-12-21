/**
 * Fixture components (src/fixtures) that exercise paths the counter cannot:
 * structural DOM changes and values containing wire-format delimiters.
 *
 * Each test targets exactly one behaviour and guards a bug that existed before
 * the protocol v2 / tree-differ rewrite:
 *  [ID-SELECTOR] elements with an `id` were addressed as `#id` but looked up as
 *    `[data-ts-sel="#id"]`, so they were never patched.
 *  [POSITIONAL-DIFF] the old differ paired nodes by position and never emitted
 *    insert/remove, so structural changes corrupted the list.
 *  [PIPE-SPLIT] pipe-delimited event frames truncated values containing `|`.
 *  [DOUBLE-ESCAPE] text patches carried HTML-escaped text applied via
 *    `textContent`, so entities showed literally.
 */

import { test, expect, type Page } from '@playwright/test';
import { openLive } from './helpers';

test.describe('list fixture (structural diffing)', () => {
  test.beforeEach(async ({ page }) => {
    await openLive(page, '/fixtures/list');
  });

  const labels = (page: Page) => page.locator('#list .label');
  const buttonTexts = (page: Page) => page.locator('#list-fixture > button');

  test('renders the initial items', async ({ page }) => {
    await expect(labels(page)).toHaveText(['Item 1', 'Item 2']);
    await expect(page.locator('#list-count')).toHaveText('2');
    await expect(buttonTexts(page)).toHaveText(['Add', 'Clear']);
  });

  test('adding an item appends a new <li>', async ({ page }) => {
    await page.locator('#add').click();
    await expect(labels(page)).toHaveText(['Item 1', 'Item 2', 'Item 3']);
    await expect(buttonTexts(page)).toHaveText(['Add', 'Clear']);
  });

  test('removing an item removes its <li>', async ({ page }) => {
    await page.locator('.remove').first().click();
    await expect(labels(page)).toHaveText(['Item 2']);
    await expect(page.locator('#list li')).toHaveCount(1);
  });

  test('clear then add rebuilds the list', async ({ page }) => {
    await page.locator('#clear').click();
    await expect(page.locator('#list li')).toHaveCount(0);
    await page.locator('#add').click();
    await expect(labels(page)).toHaveText(['Item 3']);
  });

  test('handlers on patched-in rows work', async ({ page }) => {
    await page.locator('#add').click();
    await expect(page.locator('#list li')).toHaveCount(3);
    await page.locator('.remove').nth(2).click();
    await expect(labels(page)).toHaveText(['Item 1', 'Item 2']);
  });

  test('elements with an id are patched', async ({ page }) => {
    await page.locator('#add').click();
    await expect(page.locator('#list-count')).toHaveText('3');
  });
});

test.describe('echo fixture (wire-format escaping)', () => {
  test.beforeEach(async ({ page }) => {
    await openLive(page, '/fixtures/echo');
  });

  const output = (page: Page) => page.locator('.echo-output');

  test('echoes plain text', async ({ page }) => {
    await page.locator('#echo-input').fill('hello');
    await expect(output(page)).toHaveText('hello');
    await expect(page.locator('.echo-length')).toHaveText('5');
  });

  test('elements with an id are patched', async ({ page }) => {
    await page.locator('#echo-input').fill('hello');
    await expect(page.locator('#echo-mirror')).toHaveText('hello');
  });

  const cases: string[] = ['say "hi"', 'a|b|c', 'Tom & Jerry', '<b>not bold</b>'];

  for (const value of cases) {
    test(`round-trips ${JSON.stringify(value)} as text`, async ({ page }) => {
      // Guards [PIPE-SPLIT] / [DOUBLE-ESCAPE], see header.
      await page.locator('#echo-input').fill(value);
      await expect(output(page)).toHaveText(value);
      await expect(page.locator('.echo-length')).toHaveText(String(value.length));
      await expect(output(page).locator('b')).toHaveCount(0);
    });
  }
});
