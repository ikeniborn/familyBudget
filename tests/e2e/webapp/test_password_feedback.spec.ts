import { expect, test } from '@playwright/test';

test('password settings display the rejected password requirement', async ({ page }) => {
  const reason = 'Пароль должен содержать хотя бы один спецсимвол';
  await page.route('**/api/v1/auth/set-password', route => route.fulfill({
    status: 400,
    json: { detail: { message: reason, status_code: 400 } },
  }));
  await page.goto('/security');
  await page.locator('#set-password-input').fill('MissingSymbol123');
  await page.locator('#set-password-confirm').fill('MissingSymbol123');
  await page.locator('#set-password-confirm').press('Enter');
  await expect(page.locator('#set-password-error')).toBeVisible();
  await expect(page.locator('#set-password-error-text')).toHaveText(reason);
});
