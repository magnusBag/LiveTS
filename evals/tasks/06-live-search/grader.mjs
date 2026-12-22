// Live search: correct matches, capped at 10, and debounced network traffic.
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./start/src/countries.ts', import.meta.url), 'utf8');
const COUNTRIES = [...source.slice(source.indexOf('[')).matchAll(/'([^']+)'/g)].map(m => m[1]);
const matching = q => COUNTRIES.filter(c => c.toLowerCase().includes(q.toLowerCase()));

export default async function grade(t) {
  const { expect } = t;
  const page = await t.open('/');
  const search = page.getByTestId('search');
  const results = page.getByTestId('result');
  const count = page.getByTestId('result-count');
  const names = async () => (await results.allTextContents()).map(s => s.trim());

  await t.check('empty search shows nothing', async () => {
    await expect(count).toHaveText(/^\s*0\s*$/);
    await expect(results).toHaveCount(0);
  });

  let sentWhileTyping = 0;
  await t.check('typing shows matches', async () => {
    await page.waitForTimeout(500);
    const before = page.netSent();
    await search.pressSequentially('united', { delay: 60 });
    await expect(results).toHaveCount(3, { timeout: 1500 });
    sentWhileTyping = page.netSent() - before;
    expect(await names()).toEqual(matching('united'));
    await expect(count).toHaveText(/^\s*3\s*$/);
  });

  await t.check('searches are debounced, not sent per keystroke', async () => {
    // 6 keystrokes 60 ms apart: a debounced search sends 1 message.
    expect(sentWhileTyping).toBeGreaterThanOrEqual(1);
    expect(sentWhileTyping).toBeLessThanOrEqual(2);
  });

  await t.check('case-insensitive', async () => {
    await search.fill('KING');
    await expect(results).toHaveText(matching('king'), { timeout: 1500 });
  });

  await t.check('at most 10 results, with the total count', async () => {
    await search.fill('a');
    const expected = matching('a');
    expect(expected.length).toBeGreaterThan(10);
    await expect(count).toHaveText(new RegExp(`^\\s*${expected.length}\\s*$`), { timeout: 1500 });
    await expect(results).toHaveText(expected.slice(0, 10));
  });

  await t.check('no matches and clearing', async () => {
    await search.fill('zzz');
    await expect(count).toHaveText(/^\s*0\s*$/, { timeout: 1500 });
    await expect(results).toHaveCount(0);
    await search.fill('ger');
    await expect(results).toHaveText(['Germany', 'Nigeria'], { timeout: 1500 });
    await search.fill('');
    await expect(results).toHaveCount(0, { timeout: 1500 });
  });
}
