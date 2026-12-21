// Chart: a third-party widget created once, kept in sync with server state.
export default async function grade(t) {
  const { expect } = t;
  const page = await t.open('/');

  const shown = async () => {
    const text = (await page.getByTestId('values').textContent()) ?? '';
    return text
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(Number);
  };
  const bars = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="chart"] svg rect')].map(r =>
        Number(r.getAttribute('data-value'))
      )
    );
  const instances = () => page.evaluate(() => window.TinyChart?.instances ?? 0);
  const inSync = async expectedLength => {
    await expect.poll(async () => (await shown()).length, { timeout: 4000 }).toBe(expectedLength);
    await expect.poll(bars, { timeout: 4000 }).toEqual(await shown());
  };

  await t.check('initial numbers and chart', async () => {
    expect(await shown()).toEqual([5, 3, 8]);
    await expect.poll(bars, { timeout: 4000 }).toEqual([5, 3, 8]);
  });

  await t.check('TinyChart draws the chart', async () => {
    await expect.poll(instances).toBeGreaterThanOrEqual(1);
    await expect(page.locator('[data-testid="chart"] svg[data-chart-id]')).toHaveCount(1);
  });

  await t.check('Add appends a server-chosen number and updates the chart', async () => {
    for (let i = 0; i < 3; i++) await page.getByTestId('add').click();
    await inSync(6);
    const values = await shown();
    expect(values.slice(0, 3)).toEqual([5, 3, 8]);
    for (const v of values.slice(3)) {
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(1);
      expect(v).toBeLessThanOrEqual(100);
    }
  });

  await t.check('Clear empties both', async () => {
    await page.getByTestId('clear').click();
    await inSync(0);
    await page.getByTestId('add').click();
    await inSync(1);
  });

  await t.check('the chart was created once', async () => {
    expect(await instances()).toBe(1);
  });

  await t.check('each visitor has their own numbers', async () => {
    const other = await t.open('/');
    await expect.poll(bars, { timeout: 1000 }).toHaveLength(1);
    await expect
      .poll(
        () =>
          other.evaluate(() =>
            [...document.querySelectorAll('[data-testid="chart"] svg rect')].map(r =>
              Number(r.getAttribute('data-value'))
            )
          ),
        { timeout: 4000 }
      )
      .toEqual([5, 3, 8]);
  });
}
