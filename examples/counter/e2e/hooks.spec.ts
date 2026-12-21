/**
 * Client hooks (JS interop), against /fixtures/hooks (src/fixtures/hooks-component.ts).
 *
 * The Sparkline hook builds its own DOM inside a ts-update="ignore" region and
 * logs every lifecycle callback to `window.__hookLog`.
 */

import { test, expect, type Page } from '@playwright/test';
import { dropConnection, openLive, waitForConnected } from './helpers';

const hookLog = (page: Page) =>
  page.evaluate(() => [...((window as unknown as { __hookLog?: string[] }).__hookLog ?? [])]);

const countOf = async (page: Page, entry: string) =>
  (await hookLog(page)).filter(e => e === entry).length;

test.describe('client hooks', () => {
  test.beforeEach(async ({ page }) => {
    await openLive(page, '/fixtures/hooks');
  });

  test('mounted is called on page load and the widget draws its DOM', async ({ page }) => {
    await expect(page.locator('#sparkline .widget-send')).toBeVisible();
    await expect(page.locator('#sparkline canvas')).toHaveCount(1);
    expect(await hookLog(page)).toEqual(['Sparkline:mounted']);
  });

  test('widget DOM survives re-renders; attribute patches call updated', async ({ page }) => {
    await page.locator('#feed').click();
    await expect(page.locator('#sparkline .points li')).toHaveCount(3);
    await page.evaluate(() => {
      (window as unknown as { __list: Element | null }).__list =
        document.querySelector('#sparkline .points');
    });

    for (let i = 1; i <= 3; i++) {
      await page.locator('#rerender').click();
      await expect(page.locator('.render-count')).toHaveText(String(i));
    }
    await expect(page.locator('#sparkline')).toHaveAttribute('data-renders', '3');

    const sameNode = await page.evaluate(
      () =>
        (window as unknown as { __list: Element | null }).__list ===
        document.querySelector('#sparkline .points')
    );
    expect(sameNode, 'the widget-created list is the same DOM node').toBe(true);
    await expect(page.locator('#sparkline .points li')).toHaveText(['11', '12', '13']);
    expect(await countOf(page, 'Sparkline:mounted')).toBe(1);
    expect(await countOf(page, 'Sparkline:destroyed')).toBe(0);
    await expect.poll(() => countOf(page, 'Sparkline:updated')).toBe(3);
  });

  test('server pushEvent reaches the hook after the patch', async ({ page }) => {
    await page.locator('#feed').click();
    await expect(page.locator('#sparkline .points li')).toHaveText(['11', '12', '13']);
    await page.locator('#feed').click();
    await expect(page.locator('#sparkline .points li')).toHaveText([
      '11',
      '12',
      '13',
      '21',
      '22',
      '23'
    ]);
  });

  test('hook pushEvent changes server state', async ({ page }) => {
    await page.locator('#sparkline .widget-send').click();
    await expect(page.locator('.hook-received')).toHaveText('0');
    await page.locator('#feed').click();
    await expect(page.locator('#sparkline .points li')).toHaveCount(3);
    await page.locator('#sparkline .widget-send').click();
    await expect(page.locator('.hook-received')).toHaveText('3');
  });

  test('destroyed is called when a state change removes the element', async ({ page }) => {
    await page.locator('#toggle').click();
    await expect(page.locator('#sparkline')).toHaveCount(0);
    await expect.poll(() => hookLog(page)).toEqual(['Sparkline:mounted', 'Sparkline:destroyed']);

    // Re-adding it mounts a fresh instance.
    await page.locator('#toggle').click();
    await expect(page.locator('#sparkline .widget-send')).toBeVisible();
    expect(await countOf(page, 'Sparkline:mounted')).toBe(2);
  });

  test('a hook registered after page load mounts on existing elements', async ({ page }) => {
    await page.evaluate(() => {
      const w = window as unknown as { LiveTS: { hooks: Record<string, unknown> } };
      w.LiveTS.hooks.Late = {
        mounted(this: { el: HTMLElement; componentId: string }) {
          this.el.textContent = `late:${this.componentId.length}`;
        }
      };
    });
    await expect(page.locator('#late')).toHaveText('late:36');
    // Still owned by the hook after a re-render (ignore region).
    await page.locator('#rerender').click();
    await expect(page.locator('.render-count')).toHaveText('1');
    await expect(page.locator('#late')).toHaveText('late:36');
  });

  test('disconnected and reconnected follow the socket', async ({ page }) => {
    await dropConnection(page);
    await expect.poll(() => countOf(page, 'Sparkline:disconnected')).toBe(1);
    await waitForConnected(page, 2);
    await expect.poll(() => countOf(page, 'Sparkline:reconnected')).toBe(1);
    // Events still work after the re-join.
    await page.locator('#feed').click();
    await expect(page.locator('#sparkline .points li')).toHaveCount(3);
  });
});

test('hooks defined before the connector loads are picked up', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { LiveTS: unknown };
    w.LiveTS = {
      hooks: {
        Late: {
          mounted(this: { el: HTMLElement }) {
            this.el.textContent = 'early';
          }
        }
      }
    };
  });
  await openLive(page, '/fixtures/hooks');
  await expect(page.locator('#late')).toHaveText('early');
  await expect(page.locator('#sparkline .widget-send')).toBeVisible();
});
