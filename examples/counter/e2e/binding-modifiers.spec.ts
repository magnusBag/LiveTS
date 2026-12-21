/**
 * Binding modifiers: key filters (`ts-on:keydown.enter`, `.ctrl.enter`,
 * `.shift.s.exact`), `.capture` order and `.stop`, against the second half of
 * src/fixtures/keys-component.ts.
 */

import { test, expect, type Page } from '@playwright/test';
import { openLive, sentFrames } from './helpers';

test.beforeEach(async ({ page }) => {
  await openLive(page, '/fixtures/keys');
});

/** Handler names of the event frames the client sent, in order. */
async function sentHandlers(page: Page): Promise<string[]> {
  return (await sentFrames(page))
    .map(f => JSON.parse(f))
    .filter(f => f[0] === 'e')
    .map(f => f[2]);
}

test('key filters only send matching keys', async ({ page }) => {
  const input = page.locator('#filter-input');
  await input.focus();
  await page.keyboard.type('abc');
  await page.keyboard.press('Enter');
  await expect(page.locator('#mod-log')).toHaveText('enter');
  await page.keyboard.press('Escape');
  await expect(page.locator('#mod-log')).toHaveText('enter,escape');
  // Unfiltered keys never left the browser.
  expect(await sentHandlers(page)).toEqual(['enter', 'escape']);
});

test('a system-modifier combo requires the modifier', async ({ page }) => {
  await page.locator('#filter-input').focus();
  await page.keyboard.press('Control+Enter');
  // .enter has no .exact, so it matches with Ctrl held too.
  await expect(page.locator('#mod-log')).toHaveText('enter,ctrlEnter');

  // .shift.s.exact: Shift+S yes; s, Ctrl+Shift+S no.
  await page.keyboard.press('s');
  await page.keyboard.press('Control+Shift+S');
  await page.keyboard.press('Shift+S');
  await expect(page.locator('#mod-log')).toHaveText('enter,ctrlEnter,shiftS');
  expect(await sentHandlers(page)).toEqual(['enter', 'ctrlEnter', 'shiftS']);
});

test('.capture bindings fire outermost first, before the target binding', async ({ page }) => {
  await page.locator('#cap-button').click();
  await expect(page.locator('#mod-log')).toHaveText('outerCapture,innerCapture,buttonClick');
  expect(await sentHandlers(page)).toEqual(['outerCapture', 'innerCapture', 'buttonClick']);
});

test('.stop ends the dispatch: nothing inside a capture.stop binding fires', async ({ page }) => {
  await page.evaluate(() => {
    const w = window as unknown as { __buttonSaw: number };
    w.__buttonSaw = 0;
    document.getElementById('stop-button')!.addEventListener('click', () => w.__buttonSaw++);
  });
  await page.locator('#stop-button').click();
  await expect(page.locator('#mod-log')).toHaveText('stopOuter,stopPanel');
  expect(await sentHandlers(page)).toEqual(['stopOuter', 'stopPanel']);
  // Like stopPropagation() in a capture listener: the button never saw it.
  expect(
    await page.evaluate(() => (window as unknown as { __buttonSaw: number }).__buttonSaw)
  ).toBe(0);
});
