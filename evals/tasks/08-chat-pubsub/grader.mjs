// Chat: live delivery across users, history for late joiners, plain-text messages.
export default async function grade(t) {
  const { expect } = t;
  const alice = await t.open('/');
  const bob = await t.open('/');
  const msgs = p => p.getByTestId('chat-message');

  const send = async (page, text, { enter = false } = {}) => {
    await page.getByTestId('message').fill(text);
    await page.waitForTimeout(150);
    if (enter) await page.getByTestId('message').press('Enter');
    else await page.getByTestId('send').click();
  };

  await t.check('a message reaches the sender and others live', async () => {
    await alice.getByTestId('name').fill('Alice');
    await send(alice, 'hello everyone');
    await expect(msgs(alice)).toHaveCount(1);
    await expect(msgs(bob)).toHaveCount(1, { timeout: 3000 });
    await expect(msgs(bob).first()).toContainText('Alice');
    await expect(msgs(bob).first()).toContainText('hello everyone');
  });

  await t.check('message input is cleared, name kept', async () => {
    await expect(alice.getByTestId('message')).toHaveValue('');
    await expect(alice.getByTestId('name')).toHaveValue('Alice');
  });

  await t.check('replies arrive in order (Enter sends)', async () => {
    await bob.getByTestId('name').fill('Bob');
    await send(bob, 'hi alice', { enter: true });
    await expect(msgs(alice)).toHaveCount(2, { timeout: 3000 });
    await expect(msgs(alice).nth(1)).toContainText('Bob');
    await expect(msgs(alice).nth(1)).toContainText('hi alice');
    await expect(msgs(alice).nth(0)).toContainText('hello everyone');
  });

  await t.check('blank messages are ignored', async () => {
    await send(alice, '   ');
    await alice.waitForTimeout(700);
    await expect(msgs(alice)).toHaveCount(2);
    await expect(msgs(bob)).toHaveCount(2);
  });

  await t.check('anonymous sender', async () => {
    const anon = await t.open('/');
    await send(anon, 'who am i');
    await expect(msgs(alice)).toHaveCount(3, { timeout: 3000 });
    await expect(msgs(alice).nth(2)).toContainText('Anonymous');
  });

  await t.check('messages are plain text', async () => {
    await send(alice, '<b>bold</b><img src=x onerror="window.__xss=1">');
    await expect(msgs(bob)).toHaveCount(4, { timeout: 3000 });
    await expect(msgs(bob).nth(3)).toContainText('<b>bold</b>');
    await expect(msgs(bob).nth(3).locator('b, img')).toHaveCount(0);
    expect(await bob.evaluate(() => window.__xss)).toBeUndefined();
  });

  await t.check('late joiners see the history', async () => {
    const carol = await t.open('/');
    await expect(msgs(carol)).toHaveCount(4);
    await expect(msgs(carol).nth(0)).toContainText('hello everyone');
    await expect(msgs(carol).nth(1)).toContainText('hi alice');
  });
}
