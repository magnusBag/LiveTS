/**
 * Session replay end to end: record a real browser session of the counter
 * (the dev server records every component by default), fetch its trace over
 * HTTP, replay it headlessly in Node with @magnusbag/livets-testing, and show
 * that a planted bug is reported at the step where it first matters.
 */

import { test, expect, type Page } from '@playwright/test';
import { replay, toRegressionTest, loadTrace } from '@magnusbag/livets-testing';
import { CounterComponent } from '../src/counter-component';
import { openLive } from './helpers';

const count = (page: Page) => page.locator('div.font-bold');
const plus = (page: Page) => page.locator('button[ts-on\\:click="increment"]');
const minus = (page: Page) => page.locator('button[ts-on\\:click="decrement"]');

/** Plays a short session and returns its trace (JSONL). */
async function recordSession(page: Page): Promise<string> {
  await openLive(page, '/');
  await plus(page).click();
  await expect(count(page)).toHaveText('1');
  await plus(page).click();
  await expect(count(page)).toHaveText('2');
  await page.locator('input[type="range"]').fill('5');
  await expect(page.locator('#step-label')).toContainText('Step size: 5');
  await minus(page).click();
  await expect(count(page)).toHaveText('-3');
  await page.getByRole('button', { name: 'Random' }).click();
  await expect(count(page)).not.toHaveText('-3');
  const shown = await count(page).textContent();

  const root = page.locator('[data-livets-id]').first();
  const id = await root.getAttribute('data-livets-id');
  const token = await root.getAttribute('data-livets-token');
  const res = await page.request.get(`/livets/trace/${id}`, {
    headers: { 'X-LiveTS-Token': token! }
  });
  expect(res.status()).toBe(200);
  const text = await res.text();
  // The random count the browser showed is in the trace as a ctx value
  expect(text).toContain(`"count":${shown}`);
  return text;
}

test('a recorded browser session replays in Node without divergence', async ({ page }) => {
  const trace = await recordSession(page);
  const events = loadTrace(trace).filter(r => r.t === 'event');
  expect(events.map(e => (e.t === 'event' ? e.name : ''))).toEqual([
    'increment',
    'increment',
    'setStep',
    'decrement',
    'random'
  ]);

  const result = await replay(trace, { components: [CounterComponent] });
  expect(result.divergence?.message).toBeUndefined();
  expect(result.ok).toBe(true);
  // The replayed component ends where the browser did
  expect(result.view!.html()).toContain('Step size: 5');
});

test('a planted bug is caught at the step where it first changes the state', async ({ page }) => {
  const trace = await recordSession(page);

  // Bug: decrement ignores the step size
  class BuggyCounter extends CounterComponent {
    decrement(): void {
      this.setState({ count: this.state.count - 1 });
    }
  }
  const result = await replay(trace, { components: [BuggyCounter] });
  expect(result.ok).toBe(false);
  const decrement = loadTrace(trace).find(r => r.t === 'event' && r.name === 'decrement')!;
  const d = result.divergence!;
  expect(d.seq).toBe((decrement as { seq: number }).seq);
  expect(d.kind).toBe('state');
  expect(d.message).toContain(`Step ${d.seq} (event 'decrement'): state differs`);
  expect(d.diff).toContain('count: recorded -3, replay 1');

  // The trace becomes a regression test for the real component
  const source = await toRegressionTest(trace, {
    importFrom: '../counter-component',
    components: [CounterComponent]
  });
  expect(source).toContain("import { CounterComponent } from '../counter-component';");
  expect(source).toContain('await assertReplays(trace, { components: [CounterComponent] });');
});
