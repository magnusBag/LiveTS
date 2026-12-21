// Two pages: in-app navigation without reloads, history, titles, deep links.
export default async function grade(t) {
  const { expect } = t;

  await t.check('/about is server-rendered', async () => {
    const { status, text } = await t.html('/about');
    expect(status).toBe(200);
    expect(text).toMatch(/data-testid="page-title"[^>]*>\s*About\s*</);
  });

  const page = await t.open('/');
  const title = page.getByTestId('page-title');

  await t.check('home page', async () => {
    await expect(title).toHaveText('Home');
    await expect(page).toHaveTitle(/^\s*Home\s*$/);
  });

  await t.markWindow(page);

  await t.check('navigate to /about without a reload', async () => {
    await page.getByTestId('nav-about').click();
    await expect(page).toHaveURL(t.url('/about'));
    await expect(title).toHaveText('About');
    await expect(page).toHaveTitle(/^\s*About\s*$/);
    expect(await t.windowKept(page)).toBe(true);
  });

  await t.check('the like button works after navigating', async () => {
    await expect(page.getByTestId('likes')).toHaveText(/^\s*0\s*$/);
    await page.getByTestId('like').click();
    await page.getByTestId('like').click();
    await expect(page.getByTestId('likes')).toHaveText(/^\s*2\s*$/);
  });

  await t.check('back and forward', async () => {
    await page.goBack();
    await expect(title).toHaveText('Home');
    await expect(page).toHaveURL(t.url('/'));
    await page.goForward();
    await expect(title).toHaveText('About');
    expect(await t.windowKept(page)).toBe(true);
  });

  await t.check('navigate home without a reload', async () => {
    await page.getByTestId('nav-home').click();
    await expect(page).toHaveURL(t.url('/'));
    await expect(title).toHaveText('Home');
    expect(await t.windowKept(page)).toBe(true);
  });

  await t.check('deep link to /about', async () => {
    const other = await t.open('/about');
    await expect(other.getByTestId('page-title')).toHaveText('About');
    await other.getByTestId('like').click();
    await expect(other.getByTestId('likes')).toHaveText(/^\s*1\s*$/);
  });
}
