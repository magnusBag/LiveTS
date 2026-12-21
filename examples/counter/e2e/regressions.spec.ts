/**
 * Regression tests for known bugs.
 *
 * Tests wrapped in `test.fail()` document a bug that exists on main today:
 * they PASS the suite while the bug is present, and Playwright reports them as
 * failing ("expected to fail, but passed") as soon as the fix lands. When that
 * happens, delete the `test.fail()` line so the test guards the fix.
 */

import { test, expect } from '@playwright/test';
import { componentId, openLive, sendRaw, sentFrames } from './helpers';

test.describe('security', () => {
  test('?id= query prop cannot inject markup (XSS)', async ({ page }) => {
    // BUG(security): `?id=` becomes the component id and is interpolated
    // unescaped into `data-livets-id="..."`, so `">` breaks out of the
    // attribute. Fixed by the security branch (ids are server-generated).
    test.fail();

    const dialogs: string[] = [];
    page.on('dialog', d => {
      dialogs.push(d.message());
      void d.dismiss();
    });

    await page.goto('/?id=%22%3E%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E', {
      waitUntil: 'domcontentloaded'
    });

    await expect(page.locator('h1')).toHaveText('LiveTS Counter');
    await expect(page.locator('img')).toHaveCount(0);
    expect(dialogs).toEqual([]);
  });

  test('a client cannot drive a component it did not render', async ({ browser }) => {
    // BUG(security): the server resolves events by an 8-char id prefix with no
    // check that the sending connection rendered/joined that component, so any
    // WS client that learns an id can drive another user's component. Fixed by
    // the security branch (per-render join tokens bound to the connection).
    test.fail();

    const victimCtx = await browser.newContext();
    const attackerCtx = await browser.newContext();
    const victim = await victimCtx.newPage();
    const attacker = await attackerCtx.newPage();

    try {
      await openLive(victim, '/');
      await openLive(attacker, '/');
      const victimId = await componentId(victim);
      const attackerId = await componentId(attacker);
      expect(victimId).not.toBe(attackerId);

      // Let the attacker's own client produce a legitimate "increment" frame,
      // whatever the wire format is, then retarget it at the victim's id.
      await attacker.locator('button[ts-on\\:click="increment"]').click();
      await expect(attacker.locator('div.font-bold')).toHaveText('1');
      const frames = await sentFrames(attacker);
      const own = frames.find(f => f.includes(attackerId.slice(0, 8)));
      expect(own, 'attacker client should have sent an event frame').toBeTruthy();

      const forged = own!
        .split(attackerId)
        .join(victimId)
        .split(attackerId.slice(0, 8))
        .join(victimId.slice(0, 8));
      for (let i = 0; i < 3; i++) await sendRaw(attacker, forged);
      // Give the server time to (wrongly) process the forged events.
      await attacker.waitForTimeout(500);

      // The victim's next own click must take the count from 0 to 1.
      // If the forged events were applied it jumps to 4.
      await victim.locator('button[ts-on\\:click="increment"]').click();
      await expect(victim.locator('div.font-bold')).toHaveText('1');
    } finally {
      await victimCtx.close();
      await attackerCtx.close();
    }
  });
});
