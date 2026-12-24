import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

test.use({ baseURL: 'http://127.0.0.1:14201', locale: 'en-US', viewport: { width: 1280, height: 900 } });

test('manages admin keys and shows both grant sources in Permissions', async ({ page }, info) => {
  const screenshot = (name: string) => page.screenshot({
    path: process.env.ATOM_ADMIN_API_SHOTS
      ? path.join(process.env.ATOM_ADMIN_API_SHOTS, name) : info.outputPath(name),
  });
  await page.goto('/');
  await page.getByTestId('password-login-input').fill(process.env.ATOM_E2E_FRESH_PASSWORD!);
  await page.getByTestId('password-login-button').click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Permissions', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Permissions', exact: true });
  const keySummary = panel.getByText('Admin API keys', { exact: true });
  const keyUrl = '**/api/config/admin-keys';
  let releaseFailure!: () => void;
  const failLoad = new Promise<void>(resolve => { releaseFailure = resolve; });
  await page.route(keyUrl, async route => {
    await failLoad;
    await route.fulfill({ status: 503, body: '{}' });
  }, { times: 1 });
  await keySummary.focus();
  await page.keyboard.press('Enter');
  await expect(keySummary).toBeFocused();
  await expect(panel.locator('details').filter({ hasText: 'These keys only open the admin API.' }).getByRole('status')).toHaveText('Loading...');
  await screenshot('admin-api-keys-loading.png');
  releaseFailure();
  await expect(panel.getByRole('alert')).toContainText('Unable to load or save admin API keys.');
  await panel.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(panel.getByRole('alert')).toHaveCount(0);

  const name = 'Directory provisioning';
  const input = panel.getByLabel('Admin key name', { exact: true }).first();
  await input.fill(name);
  await expect(panel.getByRole('button', { name: 'Create admin key', exact: true })).toBeEnabled();
  await input.press('Enter');
  const oneTime = panel.getByText('Copy this secret now. Atom only shows it once.');
  await expect(oneTime).toBeVisible();
  const secret = await panel.locator('code').textContent();
  const headers = { authorization: 'Bearer ' + secret };
  expect((await page.request.get('/api/admin/v1/status', { headers })).status()).toBe(200);
  await panel.getByRole('button', { name: 'Hide secret' }).click();
  await expect(oneTime).toBeHidden();
  await expect(input).toBeFocused();

  const row = panel.getByLabel('Admin key name', { exact: true }).last();
  await row.fill('Directory provisioning service');
  await row.press('Enter');
  await expect(panel.getByRole('button', { name: 'Rename', exact: true })).toBeDisabled();
  await screenshot('admin-api-keys.png');
  await panel.getByText('Admin API keys', { exact: true }).click();

  const cookies = await page.context().cookies();
  const session = cookies.find(entry => entry.name === 'atom_auth')!;
  const branchResponse = await page.request.post('/api/cards', {
    headers: { authorization: 'Bearer ' + session.value },
    data: { title: 'Engineering handbook', card_type: 'knowledge', content: '' },
  });
  expect(branchResponse.status()).toBe(201);
  const branch = await branchResponse.json();
  const personResponse = await page.request.post('/api/admin/v1/people', {
    headers, data: { issuer: 'https://accounts.example.test', subject: randomUUID(), email: 'mira@example.test',
      name: 'Mira Han', role: 'editor', access_scope: 'branches' },
  });
  expect(personResponse.status()).toBe(201);
  const person = await personResponse.json();
  expect((await page.request.put('/api/admin/v1/grants', {
    headers, data: { subject: 'user', subject_id: person.id, node_id: branch.node_id, level: 'write' },
  })).status()).toBe(204);
  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Permissions', exact: true }).click();
  await panel.getByLabel('Manage permissions for').selectOption('user:' + person.id);
  await expect(panel.getByText('Engineering handbook · Write · API · read-only')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0);
  await expect(panel.getByText('Changing this account’s settings by hand', { exact: false })).toBeVisible();
  await panel.getByRole('radio', { name: 'Engineering handbook' }).check();
  await panel.getByRole('button', { name: 'Save grant' }).click();
  await expect(panel.getByText('Engineering handbook · Read · Manual')).toBeVisible();
  await expect(panel.getByText('Engineering handbook · Write · API · read-only')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(1);
  await screenshot('person-manual-and-api-grants.png');

  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await page.setViewportSize({ width: 360, height: 844 });
  await page.getByTitle('Switch to dark mode').click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Permissions', exact: true }).click();
  await panel.getByLabel('Manage permissions for').selectOption('user:' + person.id);
  await expect(panel.getByText('Engineering handbook · Read · Manual')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await screenshot('person-manual-and-api-grants-narrow.png');

  await panel.getByText('Admin API keys', { exact: true }).click();
  await panel.getByRole('button', { name: 'Turn off', exact: true }).click();
  await expect(panel.getByText('Turned off', { exact: true })).toBeVisible();
  expect((await page.request.get('/api/admin/v1/status', { headers })).status()).toBe(401);
  await screenshot('admin-api-keys-narrow.png');
});
