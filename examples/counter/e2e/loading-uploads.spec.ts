/**
 * Loading states for slow handlers (`ts-loading`, `aria-busy`,
 * `ts-disable-with`, event refs / acks, `ts-debounce`) and file uploads
 * (`ts-upload`), against the /fixtures/slow and /fixtures/upload fixtures.
 */

import { test, expect } from '@playwright/test';
import { openLive, sentFrames } from './helpers';

// 1x1 transparent PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

test.describe('loading states (/fixtures/slow)', () => {
  test.beforeEach(async ({ page }) => {
    await openLive(page, '/fixtures/slow');
  });

  test('ts-loading and aria-busy appear while in flight, then disappear', async ({ page }) => {
    const button = page.locator('#slow-plain');
    const root = page.locator('[data-livets-id]');
    await button.click();
    await expect(button).toHaveClass(/\bts-loading\b/);
    await expect(button).toHaveAttribute('aria-busy', 'true');
    await expect(root).toHaveClass(/\bts-loading\b/);
    await expect(root).toHaveAttribute('aria-busy', 'true');
    await expect(button).toBeEnabled(); // no ts-disable-with: not disabled

    await expect(page.locator('#save-count')).toHaveText('1');
    await expect(button).not.toHaveClass(/\bts-loading\b/);
    await expect(button).not.toHaveAttribute('aria-busy', /.*/);
    await expect(root).not.toHaveClass(/\bts-loading\b/);
    await expect(root).not.toHaveAttribute('aria-busy', /.*/);
  });

  test('event frames carry an incrementing ref', async ({ page }) => {
    await page.locator('#slow-plain').click();
    await page.locator('#slow-plain').click();
    await expect(page.locator('#save-count')).toHaveText('2');
    const events = (await sentFrames(page)).map(f => JSON.parse(f)).filter(f => f[0] === 'e');
    expect(events).toHaveLength(2);
    expect(events.map(f => f.length)).toEqual([7, 7]);
    expect(events[1][6]).toBeGreaterThan(events[0][6]);
  });

  test('ts-disable-with: double click runs the handler once, then restores', async ({ page }) => {
    const button = page.locator('#slow-save');
    await button.dblclick();
    await expect(button).toBeDisabled();
    await expect(button).toHaveText('Saving…');
    // A further real click while disabled must not send anything either
    const box = (await button.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);

    await expect(page.locator('#save-count')).toHaveText('1');
    await expect(button).toBeEnabled();
    await expect(button).toHaveText('Save');
    await expect(button).not.toHaveClass(/\bts-loading\b/);
    // Stays at one: no queued second event
    await page.waitForTimeout(700);
    await expect(page.locator('#save-count')).toHaveText('1');
    const saves = (await sentFrames(page)).filter(f => f.includes('"save"'));
    expect(saves).toHaveLength(1);
  });

  test('a handler that patches nothing is acked and restored', async ({ page }) => {
    const button = page.locator('#slow-noop');
    await button.click();
    await expect(button).toBeDisabled();
    await expect(button).toHaveText('Wait'); // empty ts-disable-with: no text swap
    await expect(button).toBeEnabled();
    await expect(button).not.toHaveClass(/\bts-loading\b/);
  });

  test('form submit disables the submit button with ts-disable-with', async ({ page }) => {
    const form = page.locator('#slow-form');
    const submit = page.locator('#slow-submit');
    await page.locator('#slow-form-field').fill('hello');
    await page.locator('#slow-form-field').press('Enter');
    await expect(form).toHaveClass(/\bts-loading\b/);
    await expect(submit).toBeDisabled();
    await expect(submit).toHaveText('Submitting…');
    // Implicit submission is blocked while the submit button is disabled
    await page.locator('#slow-form-field').press('Enter');

    await expect(page.locator('#submit-count')).toHaveText('1');
    await expect(submit).toBeEnabled();
    await expect(submit).toHaveText('Submit');
    await expect(form).not.toHaveClass(/\bts-loading\b/);
    await page.waitForTimeout(700);
    await expect(page.locator('#submit-count')).toHaveText('1');
  });

  test('ts-debounce sends one event for a burst of input', async ({ page }) => {
    await page.locator('#debounce-input').pressSequentially('hello', { delay: 20 });
    await expect(page.locator('#debounce-output')).toHaveText('hello');
    await expect(page.locator('#echo-count')).toHaveText('1');
    const echoes = (await sentFrames(page)).filter(f => f.includes('"echo"'));
    expect(echoes).toHaveLength(1);
  });

  test('loading state is cleared when the connection drops', async ({ page }) => {
    const button = page.locator('#slow-save');
    await button.click();
    await expect(button).toBeDisabled();
    await page.evaluate(() => {
      const sockets = (window as unknown as { __lvSockets: WebSocket[] }).__lvSockets;
      sockets[sockets.length - 1]!.close();
    });
    await expect(button).toBeEnabled();
    await expect(button).toHaveText('Save');
    await expect(button).not.toHaveClass(/\bts-loading\b/);
  });
});

test.describe('file uploads (/fixtures/upload)', () => {
  test.beforeEach(async ({ page }) => {
    await openLive(page, '/fixtures/upload');
  });

  test('uploading a file renders its name, size and a preview', async ({ page }) => {
    const input = page.locator('#avatar-input');
    await input.setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: PNG });
    await expect(page.locator('#upload-name')).toHaveText('me.png');
    await expect(page.locator('#upload-size')).toHaveText(String(PNG.length));
    await expect(input).toHaveAttribute('data-upload-status', 'done');
    await expect(input).toHaveAttribute('data-progress', '100');
    await expect(input).not.toHaveClass(/ts-upload-error|ts-loading|ts-uploading/);
    await expect(page.locator('#upload-error')).toBeHidden();
    const preview = page.locator('#upload-preview');
    await expect(preview).toBeVisible();
    await expect
      .poll(() => preview.evaluate(img => (img as HTMLImageElement).naturalWidth))
      .toBe(1);
  });

  test('an oversized file is rejected with a visible error state', async ({ page }) => {
    const input = page.locator('#avatar-input');
    await input.setInputFiles({
      name: 'huge.png',
      mimeType: 'image/png',
      buffer: Buffer.alloc(150_000, 1)
    });
    await expect(input).toHaveClass(/\bts-upload-error\b/);
    await expect(input).toHaveAttribute('data-upload-status', 'error');
    await expect(input).toHaveAttribute('data-upload-error', /too large/i);
    await expect(page.locator('#upload-error')).toBeVisible();
    await expect(page.locator('#upload-name')).toHaveText('');
    await expect(input).not.toHaveClass(/\bts-loading\b/);

    // A valid upload afterwards clears the error
    await input.setInputFiles({ name: 'ok.png', mimeType: 'image/png', buffer: PNG });
    await expect(page.locator('#upload-name')).toHaveText('ok.png');
    await expect(input).not.toHaveClass(/\bts-upload-error\b/);
    await expect(page.locator('#upload-error')).toBeHidden();
  });

  test('a disallowed file type is rejected', async ({ page }) => {
    const input = page.locator('#avatar-input');
    await input.setInputFiles({
      name: 'evil.html',
      mimeType: 'text/html',
      buffer: Buffer.from('<script>alert(1)</script>')
    });
    await expect(input).toHaveAttribute('data-upload-error', /not accepted/i);
    await expect(page.locator('#upload-error')).toBeVisible();
    await expect(page.locator('#upload-name')).toHaveText('');
  });

  test('the upload endpoint rejects requests without the component token', async ({ page }) => {
    const id = await page.locator('[data-livets-id]').getAttribute('data-livets-id');
    const status = await page.evaluate(async componentId => {
      const body = new FormData();
      body.append('files', new Blob(['x'], { type: 'image/png' }), 'x.png');
      const res = await fetch(`/livets/upload/${componentId}/avatar`, { method: 'POST', body });
      return res.status;
    }, id);
    expect(status).toBe(403);
  });
});
