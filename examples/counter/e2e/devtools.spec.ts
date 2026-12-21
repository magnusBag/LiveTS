/**
 * Dev tools, end to end: the in-page DevTools panel (humans) and the MCP
 * endpoint (agents) read the same introspection core of the running server.
 */

import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { componentId, openLive } from './helpers';

const count = (page: Page) => page.locator('div.font-bold');
const plus = (page: Page) => page.locator('button[ts-on\\:click="increment"]');
const panel = (page: Page) => page.getByTestId('lv-dt-panel');

async function callTool(
  request: APIRequestContext,
  name: string,
  args: Record<string, unknown> = {}
): Promise<any> {
  const res = await request.post('/_livets/mcp', {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }
  });
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body.result.isError, body.result.content[0].text).toBeFalsy();
  return JSON.parse(body.result.content[0].text);
}

test('the badge and Alt+Shift+L toggle the panel', async ({ page }) => {
  await openLive(page, '/');
  const badge = page.locator('#livets-devtools-badge');
  await expect(badge).toBeVisible();
  await expect(panel(page)).toHaveCount(0); // not loaded until first use

  await page.keyboard.press('Alt+Shift+L');
  await expect(panel(page)).toBeVisible();
  await page.keyboard.press('Alt+Shift+L');
  await expect(panel(page)).toHaveCount(0);

  await badge.click();
  await expect(panel(page)).toBeVisible();
  await page.getByTestId('lv-dt-close').click();
  await expect(panel(page)).toHaveCount(0);
});

test('the panel shows the component tree, state, events with timings and patches', async ({
  page
}) => {
  await openLive(page, '/');
  const id = await componentId(page);
  await page.keyboard.press('Alt+Shift+L');

  // Tree: this page's component is listed and selected
  const item = page.locator(`[data-testid="lv-dt-component"][data-component-id="${id}"]`);
  await expect(item).toContainText('CounterComponent');
  await expect(item).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('lv-dt-tree')).toContainText('This page');

  // State
  const state = page.getByTestId('lv-dt-state');
  await expect(state).toContainText('"count": 0');
  await expect(state).toContainText('increment');

  // An event in the page shows up with timings, and the state follows
  await plus(page).click();
  await expect(count(page)).toHaveText('1');
  const row = page.locator('[data-testid="lv-dt-row"][data-kind="event"]').first();
  await expect(row).toContainText('increment');
  await expect(row.locator('td').nth(3)).toHaveText(/^\d+\.\d\d$/); // handler ms
  await expect(row.locator('td').nth(6)).toHaveText(/^[1-9]\d*$/); // patch count
  await expect(state).toContainText('"count": 1');

  // Selecting the row shows its payload and patches
  await row.click();
  const patches = page.getByTestId('lv-dt-patches');
  await expect(patches).toContainText('increment');
  await expect(patches).toContainText('Patches');
  await expect(patches).toContainText('"1"');
});

test('the panel stays open across a reload', async ({ page }) => {
  await openLive(page, '/');
  await page.keyboard.press('Alt+Shift+L');
  await expect(panel(page)).toBeVisible();
  await page.reload();
  await expect(panel(page)).toBeVisible();
  await page.getByTestId('lv-dt-close').click();
});

test('an agent reads and drives the same live component over MCP', async ({ page, request }) => {
  await openLive(page, '/');
  const id = await componentId(page);

  const routes = await callTool(request, 'list_routes');
  expect(routes.routes.map((r: { path: string }) => r.path)).toContain('/');

  const list = await callTool(request, 'list_components', { route: '/' });
  const mine = list.components.find((c: { componentId: string }) => c.componentId === id);
  expect(mine).toMatchObject({ className: 'CounterComponent', status: 'joined' });

  const before = await callTool(request, 'get_component_state', { componentId: id });
  expect(before.state.count).toBe(0);
  expect(before.eventHandlers).toContain('increment');

  // dispatch_event: the human watching the page sees the agent's change
  const result = await callTool(request, 'dispatch_event', { componentId: id, event: 'increment' });
  expect(result.ok).toBe(true);
  expect(result.state.count).toBe(1);
  await expect(count(page)).toHaveText('1');

  const html = await callTool(request, 'get_component_html', { componentId: id });
  expect(html.html).toContain(`data-livets-id="${id}"`);

  const activity = await callTool(request, 'get_recent_activity', {
    componentId: id,
    kinds: ['event']
  });
  expect(activity.activity.at(-1)).toMatchObject({ name: 'increment', source: 'devtools' });

  const errors = await callTool(request, 'get_errors', { componentId: id });
  expect(errors.errors).toEqual([]);
});
