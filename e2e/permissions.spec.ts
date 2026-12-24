import { test, expect } from '@playwright/test';
import path from "node:path";
import { randomUUID } from "node:crypto";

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
  const keyName = "Review agent " + randomUUID().slice(0, 6);
  const key = await request.post(api + '/agents', {
    data: { agent_id: 'review-agent-' + randomUUID(), display_name: keyName, scope: 'read', access_scope: 'branches' },
  });
  expect(key.ok()).toBeTruthy();
  const { id } = await key.json();
  const member = await request.post(api + "/users", { data: { email: randomUUID() + "@example.test", display_name: "Documentation editor", role: "editor" } });
  expect(member.ok()).toBeTruthy();
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Permissions', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Permissions', exact: true });
  const subject = panel.getByLabel('Manage permissions for');
  await subject.selectOption('key:' + id);
  await expect(panel.getByLabel('Tree access', { exact: true })).toHaveValue('branches');
  await expect(panel.getByText('No branch access.', { exact: false })).toBeVisible();
  await shot('key-with-no-grants.png');

  await panel.getByLabel('Branch', { exact: true }).selectOption(branch.node_id);
  await panel.getByRole('button', { name: 'Save grant' }).click();
  await expect(panel.getByText('Agent instructions · Read', { exact: true })).toBeVisible();
  await expect(panel.getByText(keyName + ' · Key · Read', { exact: true })).toBeVisible();
  await shot('limited-key-and-branch-access.png');
  await panel.getByRole("region", { name: "Who can reach this branch" }).scrollIntoViewIfNeeded();
  await shot("branch-access.png");

  await panel.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(panel.getByText(keyName + ' · Key · No access', { exact: true })).toBeVisible();
  await expect(panel.getByLabel('Tree access', { exact: true })).toHaveValue('branches');
  page.once('dialog', dialog => dialog.dismiss());
  await panel.getByLabel('Tree access', { exact: true }).selectOption('all');
  await expect(panel.getByLabel('Tree access', { exact: true })).toHaveValue('branches');

  const groupName = 'Documentation editors ' + randomUUID().slice(0, 8);
  await panel.getByText("New group", { exact: true }).click();
  await panel.getByLabel('New group name').fill(groupName);
  await panel.getByRole('button', { name: 'Create group' }).click();
  await subject.selectOption({ label: groupName });
  await expect(panel.getByLabel('Group name', { exact: true })).toHaveValue(groupName);
  const memberControl = panel.getByRole("checkbox", { name: "Documentation editor", exact: true }).last();
  await memberControl.click();
  await expect(memberControl).toBeChecked();
  await shot('group.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Permissions', exact: true }).click();
  await expect(page.getByLabel('Manage permissions for')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
