/**
 * Development error overlay (`dev` defaults to NODE_ENV !== 'production', and
 * the example runs without NODE_ENV). A handler that throws, or a `ts-on:`
 * name with no allowlisted handler, shows a dismissible overlay with the
 * error code, component, event, message, fix and valid options, and the
 * event's loading state still clears.
 */

import { test, expect } from '@playwright/test';
import { openLive } from './helpers';

const overlay = '#livets-dev-errors';

test.describe('dev error overlay (/fixtures/faulty)', () => {
  test.beforeEach(async ({ page }) => {
    await openLive(page, '/fixtures/faulty');
  });

  test('a throwing handler shows the overlay with message and stack', async ({ page }) => {
    await expect(page.locator(overlay)).toHaveCount(0);
    const button = page.locator('#faulty-boom');
    await button.click();

    const box = page.locator(overlay);
    await expect(box).toBeVisible();
    await expect(box).toContainText('LTS0002 Error in event handler');
    await expect(box).toContainText("FaultyFixture · event 'boom'");
    await expect(box).toContainText('Faulty fixture handler failed on purpose');
    await expect(box.locator('pre')).toContainText('faulty-component');

    // The event was acknowledged: its loading state is gone
    await expect(button).not.toHaveClass(/\bts-loading\b/);
    await expect(button).not.toHaveAttribute('aria-busy', 'true');

    // The component keeps working
    await page.locator('#faulty-ok').click();
    await expect(page.locator('#faulty-count')).toHaveText('1');

    // Dismissible
    await box.locator('[data-livets-dev-close]').click();
    await expect(page.locator(overlay)).toHaveCount(0);
  });

  test('an event with no handler explains the fix', async ({ page }) => {
    await page.locator('#faulty-missing').click();
    const box = page.locator(overlay);
    await expect(box).toContainText('Event has no handler');
    await expect(box).toContainText("FaultyFixture has no event handler 'notDeclared'");
    await expect(box).toContainText('@Event()');
    await expect(box).toContainText('LTS0001 Event has no handler');
    await expect(box).toContainText('Valid handlers on FaultyFixture: boom, increment.');
    await expect(box.locator('a', { hasText: 'Docs' })).toHaveAttribute(
      'href',
      /errors\.md#lts0001$/
    );
    await expect(page.locator('#faulty-count')).toHaveText('0');
  });
});
