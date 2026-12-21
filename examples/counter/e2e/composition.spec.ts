/**
 * Composition (route /todo-app, src/todo-app.ts): stateful TodoItem children in
 * a Layout with named slots. Covers child state kept across parent
 * re-renders, events flowing up through callbacks, slot handlers staying
 * with the parent, and removal unmounting the child on the server.
 */

import { test, expect, type Page } from '@playwright/test';
import { openLive } from './helpers';

const rows = (page: Page) => page.locator('ul.todos > li.todo');
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });

async function addTodo(page: Page, text: string): Promise<void> {
  await page.locator('.new-text').fill(text);
  // the draft is sent on input; wait for the server's render to echo it
  await expect(page.locator('.new-text')).toHaveValue(text);
  await page.locator('button.add').click();
  await expect(row(page, text)).toHaveCount(1);
}

async function mountedTexts(page: Page): Promise<string[]> {
  const res = await page.request.get('/todo-app/status');
  return ((await res.json()) as { items: string[] }).items;
}

test.describe('composition: todo list with stateful children', () => {
  test.beforeEach(async ({ page }) => {
    await openLive(page, '/todo-app');
  });

  test('renders children and named slots inside one component root', async ({ page }) => {
    await expect(page.locator('[data-livets-id]')).toHaveCount(1);
    await expect(rows(page)).toHaveCount(2);
    await expect(page.locator('.layout-header h1')).toHaveText('Todos');
    await expect(page.locator('.layout-header .badge')).toHaveText('1 open');
    await expect(page.locator('.layout-footer .total')).toHaveText('2 total');
  });

  test('child state survives parent re-renders', async ({ page }) => {
    const first = page.locator('li.todo[data-id="t1"]');
    await first.locator('.text').click();
    await expect(first.locator('input.draft')).toBeVisible();
    await first.locator('input.draft').fill('Draft kept');
    await expect(first.locator('input.draft')).toHaveValue('Draft kept');

    // Parent re-renders: a new todo, then another row toggled
    await addTodo(page, 'Another todo');
    await row(page, 'Ship composition').locator('.toggle').check();
    await expect(page.locator('.layout-header .badge')).toHaveText('1 open');

    // The first row is still editing, with its own draft
    const editing = first;
    await expect(editing).toHaveClass(/editing/);
    await expect(editing.locator('input.draft')).toHaveValue('Draft kept');

    // ...and saving sends the draft up to the parent
    await editing.locator('.save').click();
    await expect(first.locator('.text')).toHaveText('Draft kept');
    await expect(first).not.toHaveClass(/editing/);
  });

  test('events flow up to the parent through callbacks', async ({ page }) => {
    await row(page, 'Ship composition').locator('.toggle').check();
    await expect(row(page, 'Ship composition')).toHaveClass(/done/);
    await expect(page.locator('.layout-header .badge')).toHaveText('0 open');

    // A slot handler (footer) runs on the parent
    await page.locator('.clear-done').click();
    await expect(rows(page)).toHaveCount(0);
    await expect(page.locator('.layout-footer .total')).toHaveText('0 total');
  });

  test("the layout's own state is separate from the slot content", async ({ page }) => {
    await page.locator('.new-text').fill('typed');
    await expect(page.locator('.new-text')).toHaveValue('typed');
    await page.locator('.help-toggle').click();
    await expect(page.locator('aside.help')).toBeVisible();
    await expect(page.locator('.help-toggle')).toHaveText('Hide help');
    await expect(page.locator('.new-text')).toHaveValue('typed');
    await expect(rows(page)).toHaveCount(2);
  });

  test('removing a todo unmounts its child on the server', async ({ page }) => {
    const text = `Remove me ${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await addTodo(page, text);
    expect(await mountedTexts(page)).toContain(text);

    await row(page, text).locator('.remove').click();
    await expect(row(page, text)).toHaveCount(0);
    await expect.poll(() => mountedTexts(page)).not.toContain(text);
    await expect(rows(page)).toHaveCount(2);
  });
});
