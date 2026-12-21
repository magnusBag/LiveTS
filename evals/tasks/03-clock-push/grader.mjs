// Live clock: server-rendered time, pushed every second with no interaction.
const TIME = /^\s*([01]\d|2[0-3]):[0-5]\d:[0-5]\d\s*$/;

function secondsOfDay(text) {
  const [h, m, s] = text.trim().split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

export default async function grade(t) {
  const { expect } = t;

  await t.check('server-rendered time', async () => {
    const { text } = await t.html('/');
    expect(text).toMatch(/data-testid="clock"[^>]*>\s*([01]\d|2[0-3]):[0-5]\d:[0-5]\d\s*</);
  });

  const page = await t.open('/');
  await t.markWindow(page);
  const clock = page.getByTestId('clock');

  await t.check('shows the current time', async () => {
    await expect(clock).toHaveText(TIME);
    const d = new Date();
    const expected = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
    const diff = Math.abs(secondsOfDay(await clock.textContent()) - expected);
    expect(Math.min(diff, 86400 - diff)).toBeLessThanOrEqual(3);
  });

  await t.check('time ticks without interaction', async () => {
    const seen = new Set();
    const end = Date.now() + 3500;
    while (Date.now() < end) {
      seen.add((await clock.textContent()).trim());
      await page.waitForTimeout(200);
    }
    expect(seen.size).toBeGreaterThanOrEqual(3);
  });

  await t.check('seconds open counts up', async () => {
    const read = async () => Number((await page.getByTestId('seconds-open').textContent()).trim());
    const a = await read();
    expect(a).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(2100);
    const b = await read();
    expect(b - a).toBeGreaterThanOrEqual(1);
    expect(b - a).toBeLessThanOrEqual(3);
  });

  await t.check('a new page starts at 0', async () => {
    const other = await t.open('/');
    const n = Number((await other.getByTestId('seconds-open').textContent()).trim());
    expect(n).toBeLessThanOrEqual(1);
  });

  await t.check('no page reload', async () => {
    expect(await t.windowKept(page)).toBe(true);
  });
}
