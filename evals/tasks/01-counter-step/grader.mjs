// Counter with a step input: in-place updates, SSR, per-visitor state.
export default async function grade(t) {
  const { expect } = t;

  await t.check('server-rendered count', async () => {
    const { status, text } = await t.html('/');
    expect(status).toBe(200);
    expect(text).toMatch(/data-testid="count"[^>]*>\s*0\s*</);
  });

  const page = await t.open('/');
  const count = page.getByTestId('count');
  await t.markWindow(page);

  await t.check('increment by the default step', async () => {
    await expect(count).toHaveText('0');
    for (let i = 0; i < 3; i++) await page.getByTestId('increment').click();
    await expect(count).toHaveText('3');
  });

  await t.check('step changes the increment and decrement', async () => {
    await page.getByTestId('step').fill('5');
    await page.getByTestId('step').dispatchEvent('change');
    await page.waitForTimeout(300);
    await page.getByTestId('increment').click();
    await expect(count).toHaveText('8');
    await page.getByTestId('decrement').click();
    await page.getByTestId('decrement').click();
    await expect(count).toHaveText(/^\s*[-−]2\s*$/);
  });

  await t.check('reset', async () => {
    await page.getByTestId('reset').click();
    await expect(count).toHaveText('0');
    await page.getByTestId('increment').click();
    await expect(count).toHaveText('5');
  });

  await t.check('no page reload', async () => {
    expect(await t.windowKept(page)).toBe(true);
  });

  await t.check('each visitor has their own count', async () => {
    const other = await t.open('/');
    await expect(other.getByTestId('count')).toHaveText('0');
    await expect(count).toHaveText('5');
  });
}
