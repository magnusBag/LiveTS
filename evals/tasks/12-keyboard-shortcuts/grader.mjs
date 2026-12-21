// Inbox shortcuts: keys handled anywhere except while typing, state on the server.
export default async function grade(t) {
  const { expect } = t;
  const page = await t.open('/');
  const rows = page.getByTestId('message');
  const selectedIndex = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="message"]')].findIndex(
        r => r.getAttribute('aria-selected') === 'true'
      )
    );
  const expectSelected = i => expect.poll(selectedIndex, { timeout: 3000 }).toBe(i);
  const key = async k => {
    await page.keyboard.press(k);
    await page.waitForTimeout(150);
  };

  await t.check('lists the messages with the first selected', async () => {
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(0)).toContainText('Engine notes');
    await expectSelected(0);
    await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'false');
  });

  await t.check('j and k move the selection and stop at the ends', async () => {
    await page.locator('body').click({ position: { x: 1, y: 1 } });
    await key('j');
    await expectSelected(1);
    await key('j');
    await key('j');
    await expectSelected(3);
    await key('j');
    await key('j');
    await key('j');
    await expectSelected(4);
    await key('k');
    await expectSelected(3);
    for (let i = 0; i < 5; i++) await key('k');
    await expectSelected(0);
  });

  await t.check('x toggles the star', async () => {
    await key('j');
    await expectSelected(1);
    await key('x');
    await expect(rows.nth(1)).toHaveAttribute('data-starred', 'true');
    await expect(rows.nth(0)).not.toHaveAttribute('data-starred', 'true');
    await key('j');
    await key('x');
    await expect(rows.nth(2)).toHaveAttribute('data-starred', 'true');
    await key('x');
    await expect(rows.nth(2)).not.toHaveAttribute('data-starred', 'true');
    await expect(rows.nth(1)).toHaveAttribute('data-starred', 'true');
  });

  await t.check('Enter opens and Escape closes the detail pane', async () => {
    await key('Enter');
    const detail = page.getByTestId('detail');
    await expect(detail).toBeVisible();
    await expect(detail).toContainText('Release plan');
    await expect(detail).toContainText('Merge window opens on Monday.');
    await key('Escape');
    await expect(detail).toBeHidden();
  });

  await t.check('typing in search does not trigger shortcuts', async () => {
    const search = page.getByTestId('search');
    await search.click();
    await search.pressSequentially('pl', { delay: 50 });
    await expect(search).toHaveValue('pl');
    await expect(rows).toHaveCount(1, { timeout: 3000 });
    await expect(rows.nth(0)).toContainText('Release plan');
    await expectSelected(0);
    await search.fill('');
    await search.pressSequentially('jkx', { delay: 50 });
    await expect(search).toHaveValue('jkx');
    await expect(rows).toHaveCount(0, { timeout: 3000 });
    await search.fill('');
    await search.press('Space');
    await search.press('Backspace');
    await expect(rows).toHaveCount(5, { timeout: 3000 });
    await expect(rows.nth(1)).toHaveAttribute('data-starred', 'true');
    await expect(page.locator('[data-testid="message"][data-starred="true"]')).toHaveCount(1);
  });

  await t.check('search selects the first match and shortcuts work within it', async () => {
    const search = page.getByTestId('search');
    await search.fill('e');
    await page.waitForTimeout(300);
    const n = await rows.count();
    expect(n).toBeGreaterThan(1);
    await expectSelected(0);
    await page.locator('body').click({ position: { x: 1, y: 1 } });
    await key('j');
    await expectSelected(1);
    await key('Enter');
    const subjects = [
      'Engine notes',
      'Found a bug',
      'Release plan',
      'Landing checklist',
      'Pointer question'
    ];
    const rowText = (await rows.nth(1).textContent()) ?? '';
    const subject = subjects.find(s => rowText.includes(s));
    expect(subject).toBeTruthy();
    await expect(page.getByTestId('detail')).toContainText(subject);
  });

  await t.check('per visitor, and the list is server-rendered', async () => {
    const other = await t.open('/');
    await expect(other.getByTestId('message')).toHaveCount(5);
    await expect(other.locator('[data-testid="message"][data-starred="true"]')).toHaveCount(0);
    const { text } = await t.html('/');
    expect(text).toContain('Engine notes');
  });
}
