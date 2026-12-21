// Countdown: live ticking from the server, completion, cancellation.
export default async function grade(t) {
  const { expect } = t;
  const page = await t.open('/');
  const remaining = page.getByTestId('remaining');
  const status = page.getByTestId('status');
  const num = re => new RegExp(`^\\s*${re}\\s*$`);

  await t.check('idle with the default', async () => {
    await expect(status).toHaveText(num('Idle'));
    await expect(remaining).toHaveText(num('10'));
  });

  await t.check('changing the number updates the remaining time', async () => {
    await page.getByTestId('seconds').fill('3');
    await page.getByTestId('seconds').dispatchEvent('change');
    await expect(remaining).toHaveText(num('3'));
  });

  await t.check('counts down live and finishes', async () => {
    const started = Date.now();
    await page.getByTestId('start').click();
    await expect(status).toHaveText(num('Running'));
    await expect(remaining).toHaveText(num('2'), { timeout: 2500 });
    await expect(remaining).toHaveText(num('1'), { timeout: 2500 });
    await expect(status).toHaveText(num('Done'), { timeout: 2500 });
    await expect(remaining).toHaveText(num('0'));
    const took = Date.now() - started;
    expect(took).toBeGreaterThan(2300);
    expect(took).toBeLessThan(5000);
  });

  await t.check('cancel stops the countdown', async () => {
    await page.getByTestId('seconds').fill('5');
    await page.getByTestId('seconds').dispatchEvent('change');
    await page.getByTestId('start').click();
    await expect(remaining).toHaveText(num('4'), { timeout: 2500 });
    await page.getByTestId('cancel').click();
    await expect(status).toHaveText(num('Idle'));
    await expect(remaining).toHaveText(num('5'));
    await page.waitForTimeout(2200);
    await expect(remaining).toHaveText(num('5'));
    await expect(status).toHaveText(num('Idle'));
  });

  await t.check('restart after cancel', async () => {
    await page.getByTestId('seconds').fill('2');
    await page.getByTestId('seconds').dispatchEvent('change');
    await page.getByTestId('start').click();
    await expect(status).toHaveText(num('Done'), { timeout: 4000 });
  });
}
