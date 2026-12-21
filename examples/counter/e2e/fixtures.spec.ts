/**
 * Fixture components (src/fixtures) that exercise paths the counter cannot:
 * structural DOM changes and values containing wire-format delimiters.
 *
 * Each test targets exactly one behaviour so a `test.fail()` flips to passing
 * when (and only when) its bug is fixed. See regressions.spec.ts for the
 * `test.fail()` convention.
 *
 * Bugs referenced below (observed on main from the actual WS frames):
 *  [ID-SELECTOR] The differ addresses elements that have an `id` as `#id`, but
 *    the client always queries `[data-ts-sel="<sel>"]`, so any element with an
 *    id (and therefore no injected data-ts-sel) never gets patched.
 *  [POSITIONAL-DIFF] The differ pairs old/new nodes by position and only emits
 *    text/attribute patches, never insert/remove: adding an item rewrites the
 *    *next* element (the "Clear" button becomes "Item 3"); removing one turns
 *    a later node into garbage. Structural changes need insert/remove/replace.
 *  [PIPE-SPLIT] The compact event frame `"e|id|name|value|..."` is split on
 *    `|`, so a value containing `|` is rejected by Rust ("Expected 6 parts")
 *    and truncated by the TS fallback. Fixed by JSON array frames.
 *  [DOUBLE-ESCAPE] Text patches carry the HTML-escaped string (`a&amp;b`) but
 *    the client applies them with `textContent`, so entities show literally.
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
    test.fail(); // BUG [POSITIONAL-DIFF]
    await page.locator('#add').click();
    await expect(labels(page)).toHaveText(['Item 1', 'Item 2', 'Item 3']);
    await expect(buttonTexts(page)).toHaveText(['Add', 'Clear']);
  });

  test('removing an item removes its <li>', async ({ page }) => {
    test.fail(); // BUG [POSITIONAL-DIFF]
    await page.locator('.remove').first().click();
    await expect(labels(page)).toHaveText(['Item 2']);
    await expect(page.locator('#list li')).toHaveCount(1);
  });

  test('clear then add rebuilds the list', async ({ page }) => {
    test.fail(); // BUG [POSITIONAL-DIFF]
    await page.locator('#clear').click();
    await expect(page.locator('#list li')).toHaveCount(0);
    await page.locator('#add').click();
    await expect(labels(page)).toHaveText(['Item 3']);
  });

  test('handlers on patched-in rows work', async ({ page }) => {
    test.fail(); // BUG [POSITIONAL-DIFF]
    await page.locator('#add').click();
    await expect(page.locator('#list li')).toHaveCount(3);
    await page.locator('.remove').nth(2).click();
    await expect(labels(page)).toHaveText(['Item 1', 'Item 2']);
  });

  test('elements with an id are patched', async ({ page }) => {
    test.fail(); // BUG [ID-SELECTOR]: patch targets "#list-count"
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
    test.fail(); // BUG [ID-SELECTOR]: patch targets "#echo-mirror"
    await page.locator('#echo-input').fill('hello');
    await expect(page.locator('#echo-mirror')).toHaveText('hello');
  });

  const cases: Array<{ value: string; bug?: string }> = [
    { value: 'say "hi"', bug: 'DOUBLE-ESCAPE' },
    { value: 'a|b|c', bug: 'PIPE-SPLIT' },
    { value: 'Tom & Jerry', bug: 'DOUBLE-ESCAPE' },
    { value: '<b>not bold</b>', bug: 'DOUBLE-ESCAPE' }
  ];

  for (const { value, bug } of cases) {
    test(`round-trips ${JSON.stringify(value)} as text`, async ({ page }) => {
      // BUG [PIPE-SPLIT] / [DOUBLE-ESCAPE], see header.
      test.fail(!!bug, `known bug: ${bug}`);
      await page.locator('#echo-input').fill(value);
      await expect(output(page)).toHaveText(value);
      await expect(page.locator('.echo-length')).toHaveText(String(value.length));
      await expect(output(page).locator('b')).toHaveCount(0);
    });
  }
});
