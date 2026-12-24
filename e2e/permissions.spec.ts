import { test, expect } from '@playwright/test';
import path from "node:path";

const apiOrigin = process.env.ATOM_PERMISSIONS_API ?? 'http://127.0.0.1:14200';
const api = apiOrigin + '/api/config';

test('manages branch permissions in Settings', async ({ page, request }, info) => {
  expect((await request.delete(apiOrigin + '/test/reset')).status()).toBe(204);
  const shot = (file: string) => page.screenshot({
    path: process.env.ATOM_PERMISSIONS_SHOTS ? path.join(process.env.ATOM_PERMISSIONS_SHOTS, file) : info.outputPath(file),
  });
  const createdBranch = await request.post(apiOrigin + '/cards', { data: { title: 'Agent instructions', card_type: 'structure' } });
  expect(createdBranch.ok()).toBeTruthy();
  const branch = await createdBranch.json();
  const key = await request.post(api + '/agents', {
    data: { agent_id: 'review-agent', display_name: 'Review agent', scope: 'read', access_scope: 'branches' },
  });
  expect(key.ok()).toBeTruthy();
  const { id } = await key.json();
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Permissions', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Permissions', exact: true });
  const subject = panel.getByLabel('Manage permissions for');
  await subject.selectOption('key:' + id);
  await expect(panel.getByLabel('Tree access')).toHaveValue('branches');
  await expect(panel.getByText('No branch access.', { exact: false })).toBeVisible();
  await shot('key-with-no-grants.png');

  await panel.getByLabel('Branch', { exact: true }).selectOption(branch.node_id);
  await panel.getByRole('button', { name: 'Save grant' }).click();
  await expect(panel.getByText('Agent instructions · Read', { exact: true })).toBeVisible();
  await expect(panel.getByText('Review agent · Key · Read')).toBeVisible();
  await shot('limited-key-and-branch-access.png');

  await panel.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(panel.getByText('Review agent · Key · No access')).toBeVisible();
  await expect(panel.getByLabel('Tree access')).toHaveValue('branches');
  page.once('dialog', dialog => dialog.dismiss());
  await panel.getByLabel('Tree access').selectOption('all');
  await expect(panel.getByLabel('Tree access')).toHaveValue('branches');

  await panel.getByLabel('New group name').fill('Documentation editors');
  await panel.getByRole('button', { name: 'Create group' }).click();
  await subject.selectOption({ label: 'Documentation editors' });
  await expect(panel.getByLabel('Group name', { exact: true })).toHaveValue('Documentation editors');
  await shot('group.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Permissions', exact: true }).click();
  await expect(page.getByLabel('Manage permissions for')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
