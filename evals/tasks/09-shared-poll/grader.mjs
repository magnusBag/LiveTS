// Shared poll: global totals pushed live to every page, one vote per page.
export default async function grade(t) {
  const { expect } = t;
  const n = v => new RegExp(`^\\s*${v}\\s*$`);
  const a = await t.open('/');
  const b = await t.open('/');
  const totals = async (page, tabs, spaces) => {
    await expect(page.getByTestId('count-tabs')).toHaveText(n(tabs), { timeout: 3000 });
    await expect(page.getByTestId('count-spaces')).toHaveText(n(spaces), { timeout: 3000 });
  };

  await t.check('starts empty', async () => {
    await totals(a, 0, 0);
    await expect(a.getByTestId('my-vote')).toHaveText(n('None'));
  });

  await t.check('a vote shows up live on other pages', async () => {
    await a.getByTestId('vote-tabs').click();
    await totals(a, 1, 0);
    await totals(b, 1, 0);
    await expect(a.getByTestId('my-vote')).toHaveText(n('Tabs'));
    await expect(b.getByTestId('my-vote')).toHaveText(n('None'));
  });

  await t.check('votes from several pages add up', async () => {
    await b.getByTestId('vote-spaces').click();
    await totals(a, 1, 1);
    await totals(b, 1, 1);
  });

  await t.check('voting for the other option moves the vote', async () => {
    await a.getByTestId('vote-spaces').click();
    await totals(a, 0, 2);
    await totals(b, 0, 2);
    await expect(a.getByTestId('my-vote')).toHaveText(n('Spaces'));
  });

  await t.check('voting twice for the same option changes nothing', async () => {
    await a.getByTestId('vote-spaces').click();
    await a.getByTestId('vote-spaces').click();
    await a.waitForTimeout(500);
    await totals(a, 0, 2);
    await totals(b, 0, 2);
  });

  await t.check('server-rendered totals for a new visitor', async () => {
    const { text } = await t.html('/');
    expect(text).toMatch(/data-testid="count-tabs"[^>]*>\s*0\s*</);
    expect(text).toMatch(/data-testid="count-spaces"[^>]*>\s*2\s*</);
  });

  await t.check('rapid votes from many pages are all counted', async () => {
    const pages = await Promise.all([1, 2, 3, 4].map(() => t.open('/')));
    await Promise.all(pages.map(p => p.getByTestId('vote-tabs').click()));
    await totals(a, 4, 2);
    await totals(pages[0], 4, 2);
  });
}
