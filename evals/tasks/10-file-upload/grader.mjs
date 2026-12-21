// File upload: result computed on the server, visible progress, limits.
const n = v => new RegExp(`^\\s*${v}\\s*$`);

async function readProgress(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="upload-progress"]');
    if (!el) return null;
    if (el instanceof HTMLProgressElement) {
      if (!el.hasAttribute('value')) return null;
      return (el.value / (el.max || 1)) * 100;
    }
    const m = /(\d+(?:\.\d+)?)\s*%/.exec(el.textContent ?? '');
    return m ? Number(m[1]) : null;
  });
}

export default async function grade(t) {
  const { expect } = t;
  const page = await t.open('/');
  const input = page.getByTestId('file-input');
  const error = page.getByTestId('upload-error');

  await t.check('uploads on pick and shows name, size and lines', async () => {
    await input.setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('alpha\nbeta\ngamma\n')
    });
    await expect(page.getByTestId('file-name')).toHaveText(n('notes\\.txt'), { timeout: 5000 });
    await expect(page.getByTestId('file-size')).toHaveText(n('17'));
    await expect(page.getByTestId('line-count')).toHaveText(n('3'));
    await expect(error).toBeHidden();
  });

  await t.check('csv without a trailing newline', async () => {
    const csv = 'id,name\n1,Ada\n2,Grace\n3,Linus';
    await input.setInputFiles({
      name: 'people.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(csv)
    });
    await expect(page.getByTestId('file-name')).toHaveText(n('people\\.csv'), { timeout: 5000 });
    await expect(page.getByTestId('file-size')).toHaveText(n(String(csv.length)));
    await expect(page.getByTestId('line-count')).toHaveText(n('4'));
  });

  await t.check('progress is shown while uploading', async () => {
    // Throttle the upload so progress is observable: ~600 KB at ~200 KB/s.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 20,
      downloadThroughput: -1,
      uploadThroughput: 200 * 1024
    });
    const lines = Array.from(
      { length: 20_000 },
      (_, i) => `line ${String(i).padStart(24, '0')}`
    ).join('\n');
    const seen = new Set();
    await input.setInputFiles({
      name: 'big.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(lines)
    });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const p = await readProgress(page);
      if (p !== null && p > 0 && p < 100) seen.add(Math.round(p));
      const name = await page
        .getByTestId('file-name')
        .textContent()
        .catch(() => '');
      if (name?.trim() === 'big.txt') break;
      await page.waitForTimeout(100);
    }
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1
    });
    await expect(page.getByTestId('line-count')).toHaveText(n('20000'), { timeout: 5000 });
    expect(
      [...seen].length,
      `distinct progress values between 0 and 100: ${[...seen]}`
    ).toBeGreaterThanOrEqual(2);
  });

  await t.check('files over 1 MB are rejected with a message', async () => {
    await input.setInputFiles({
      name: 'huge.txt',
      mimeType: 'text/plain',
      buffer: Buffer.alloc(1_048_577, 'a')
    });
    await expect(error).toBeVisible({ timeout: 8000 });
    await expect(error).toHaveText(/\S/);
    await expect(page.getByTestId('file-name')).not.toHaveText(n('huge\\.txt'));
  });

  await t.check('a successful upload clears the error', async () => {
    await input.setInputFiles({
      name: 'ok.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('one')
    });
    await expect(page.getByTestId('file-name')).toHaveText(n('ok\\.txt'), { timeout: 5000 });
    await expect(page.getByTestId('line-count')).toHaveText(n('1'));
    await expect(error).toBeHidden();
  });

  await t.check('other file types are rejected with a message', async () => {
    await input.setInputFiles({
      name: 'image.png',
      mimeType: 'image/png',
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47])
    });
    await expect(error).toBeVisible({ timeout: 5000 });
    await expect(page.getByTestId('file-name')).not.toHaveText(n('image\\.png'));
  });
}
