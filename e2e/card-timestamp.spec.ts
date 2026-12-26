import { expect, test } from '@playwright/test';
import { createTestCard } from './helpers';

test.use({ timezoneId: 'Asia/Seoul', locale: 'en-US' });

test('the Updated line shows the browser\'s local time for a card stored in SQLite', async ({ page }, info) => {
  const title = `Timed card ${Date.now()}`;
  await createTestCard({ card_type: 'knowledge', title });
  const now = Date.now();

  await page.goto('/');
  await page.getByText(title, { exact: true }).first().click();
  const shown = await page.getByText('Updated', { exact: true }).locator('xpath=following-sibling::*[1]').innerText();

  await page.screenshot({ path: process.env.ATOM_CARD_TIME_SHOT ?? info.outputPath('card-updated.png') });

  // The shown text has no zone; read it as Korean time.
  expect(Math.abs(Date.parse(`${shown} GMT+0900`) - now)).toBeLessThan(60_000);
});
