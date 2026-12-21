// Sign-up form: server validation, disabled "Saving…" button, no double submit.
export default async function grade(t) {
  const { expect } = t;
  const page = await t.open('/');
  const submit = page.getByTestId('submit');
  const nameError = page.getByTestId('name-error');
  const emailError = page.getByTestId('email-error');

  await t.check('empty form shows both errors', async () => {
    await submit.click();
    await expect(nameError).toBeVisible();
    await expect(emailError).toBeVisible();
    await expect(nameError).toHaveText(/\S/);
    await expect(emailError).toHaveText(/\S/);
  });

  await t.check('invalid email shows only the email error', async () => {
    await page.getByTestId('name').fill('Ada Lovelace');
    await page.getByTestId('email').fill('ada@example');
    await submit.click();
    await expect(nameError).toBeHidden();
    await expect(emailError).toBeVisible();
    await expect(page.getByTestId('signup')).toHaveCount(0);
  });

  await t.check('button is disabled and reads "Saving…" while saving', async () => {
    await page.getByTestId('email').fill('ada@example.com');
    await page.waitForTimeout(200);
    await submit.dblclick();
    await expect(submit).toBeDisabled({ timeout: 500 });
    await expect(submit).toHaveText(/Saving/, { timeout: 500 });
    await submit.click({ force: true }).catch(() => {});
  });

  await t.check('sign-up appears once, fields are cleared', async () => {
    await expect(page.getByTestId('signup')).toHaveCount(1, { timeout: 5000 });
    await expect(page.getByTestId('signup')).toContainText('Ada Lovelace');
    await expect(page.getByTestId('signup')).toContainText('ada@example.com');
    await expect(emailError).toBeHidden();
    await expect(page.getByTestId('name')).toHaveValue('');
    await expect(page.getByTestId('email')).toHaveValue('');
    await page.waitForTimeout(1500);
    await expect(page.getByTestId('signup')).toHaveCount(1);
  });

  await t.check('button is restored', async () => {
    await expect(submit).toBeEnabled();
    await expect(submit).toHaveText(/^\s*Create account\s*$/);
  });

  await t.check('a second sign-up works', async () => {
    await page.getByTestId('name').fill('Grace Hopper');
    await page.getByTestId('email').fill('grace@example.org');
    await page.waitForTimeout(200);
    await submit.click();
    await expect(page.getByTestId('signup')).toHaveCount(2, { timeout: 5000 });
    await expect(page.getByTestId('signup').nth(1)).toContainText('grace@example.org');
  });
}
