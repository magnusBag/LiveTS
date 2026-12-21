/**
 * Keyboard (`ts-on:keydown`/`ts-on:keyup`) and focus (`ts-on:focus`/
 * `ts-on:blur`) bindings, against src/fixtures/keys-component.ts.
 */

import { test, expect } from '@playwright/test';
import { openLive, sentFrames } from './helpers';

test.beforeEach(async ({ page }) => {
  await openLive(page, '/fixtures/keys');
});

test('keydown sends the key and modifiers to the handler', async ({ page }) => {
  const input = page.locator('#keys-input');
  await input.focus();
  await page.keyboard.type('ab');
  await expect(page.locator('#keys-down')).toHaveText('b');
  await expect(page.locator('#keys-up')).toHaveText('b');
  // keydown fires before the character lands in the field
  await expect(page.locator('#keys-value')).toHaveText('a');

  await page.keyboard.press('Control+Shift+Enter');
  await expect(page.locator('#keys-down')).toHaveText('Ctrl+Shift+Enter');

  await page.keyboard.press('Escape');
  await expect(page.locator('#keys-down')).toHaveText('Escape');
  await expect(page.locator('#keys-up')).toHaveText('Escape');
});

test('only keyboard event frames carry the meta element', async ({ page }) => {
  await page.locator('#keys-input').press('x');
  await expect(page.locator('#keys-up')).toHaveText('x');
  const events = (await sentFrames(page)).map(f => JSON.parse(f)).filter(f => f[0] === 'e');
  const down = events.find(f => f[2] === 'down');
  expect(down).toHaveLength(8);
  expect(down[7]).toEqual({
    key: 'x',
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false
  });

  await page.locator('#focus-input').focus();
  await expect(page.locator('#focus-log')).toHaveText('focus');
  const focus = (await sentFrames(page)).map(f => JSON.parse(f)).find(f => f[2] === 'focused');
  expect(focus).toHaveLength(7);
});

test('focus and blur bindings fire on the element only', async ({ page }) => {
  const field = page.locator('#focus-input');
  await field.focus();
  await expect(page.locator('#focus-log')).toHaveText('focus');
  await page.locator('#focus-other').focus();
  await expect(page.locator('#focus-log')).toHaveText('focus,blur');
  await field.focus();
  await expect(page.locator('#focus-log')).toHaveText('focus,blur,focus');

  // The wrapper's own ts-on:focus did not fire for its child input...
  await expect(page.locator('#wrapper-focus')).toHaveText('0');
  // ...but does when the wrapper itself gets focus.
  await page.locator('#keys-wrapper').focus();
  await expect(page.locator('#focus-log')).toHaveText('focus,blur,focus,blur');
  await expect(page.locator('#wrapper-focus')).toHaveText('1');
});
