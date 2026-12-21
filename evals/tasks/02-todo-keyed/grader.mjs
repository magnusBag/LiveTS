// Todo list: add/toggle/delete, cleared input, and row identity across changes.
export default async function grade(t) {
  const { expect } = t;
  const page = await t.open('/');
  const items = page.getByTestId('todo-item');
  const input = page.getByTestId('new-todo');
  const titles = () => page.getByTestId('todo-title').allTextContents();

  await t.check('add with the button and with Enter', async () => {
    await input.fill('Alpha');
    await page.getByTestId('add').click();
    await expect(items).toHaveCount(1);
    await input.fill('Bravo');
    await page.getByTestId('add').click();
    await expect(items).toHaveCount(2);
    await input.fill('Charlie');
    await input.press('Enter');
    await expect(items).toHaveCount(3);
    expect((await titles()).map(s => s.trim())).toEqual(['Alpha', 'Bravo', 'Charlie']);
  });

  await t.check('input is cleared after adding', async () => {
    await expect(input).toHaveValue('');
  });

  await t.check('blank titles are ignored', async () => {
    await input.fill('   ');
    await page.getByTestId('add').click();
    await page.waitForTimeout(500);
    await expect(items).toHaveCount(3);
  });

  await t.check('toggle done and count items left', async () => {
    await expect(page.getByTestId('items-left')).toHaveText(/^\s*3\s*$/);
    await items.nth(1).getByTestId('todo-toggle').click();
    await expect(page.getByTestId('items-left')).toHaveText(/^\s*2\s*$/);
    await expect(items.nth(1).getByTestId('todo-toggle')).toBeChecked();
    await expect(items.nth(0).getByTestId('todo-toggle')).not.toBeChecked();
  });

  // Tag each row element, then check the surviving rows are the same elements.
  const tagRows = () =>
    page.evaluate(() =>
      document.querySelectorAll('[data-testid="todo-item"]').forEach(el => {
        el.__evalTitle = el.querySelector('[data-testid="todo-title"]')?.textContent?.trim();
      })
    );
  const rowTags = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="todo-item"]')].map(el => ({
        tag: el.__evalTitle ?? null,
        title: el.querySelector('[data-testid="todo-title"]')?.textContent?.trim()
      }))
    );

  await t.check('deleting a row keeps the other rows', async () => {
    await tagRows();
    await items.nth(0).getByTestId('todo-delete').click();
    await expect(items).toHaveCount(2);
    expect(await rowTags()).toEqual([
      { tag: 'Bravo', title: 'Bravo' },
      { tag: 'Charlie', title: 'Charlie' }
    ]);
    await expect(items.nth(0).getByTestId('todo-toggle')).toBeChecked();
    await expect(page.getByTestId('items-left')).toHaveText(/^\s*1\s*$/);
  });

  await t.check('adding a row keeps the other rows', async () => {
    await input.fill('Delta');
    await input.press('Enter');
    await expect(items).toHaveCount(3);
    const tags = await rowTags();
    expect(tags.slice(0, 2)).toEqual([
      { tag: 'Bravo', title: 'Bravo' },
      { tag: 'Charlie', title: 'Charlie' }
    ]);
    expect(tags[2].title).toBe('Delta');
  });

  await t.check('each visitor has their own list', async () => {
    const other = await t.open('/');
    await expect(other.getByTestId('todo-item')).toHaveCount(0);
  });
}
