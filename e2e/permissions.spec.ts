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
  const createdChild = await request.post(apiOrigin + '/cards', {
    data: { title: 'Nested instructions', card_type: 'structure', parent_node_id: branch.node_id },
  });
  expect(createdChild.ok()).toBeTruthy();
  const child = await createdChild.json();
  const childRequests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    const parent = url.searchParams.get('parent');
    if (url.pathname.endsWith('/permissions/branches') && parent) childRequests.push(parent);
  });
  const keyName = "Review agent " + randomUUID().slice(0, 6);
  const agentId = 'review-agent-' + randomUUID();
  const key = await request.post(api + '/agents', {
    data: { agent_id: agentId, display_name: keyName, scope: 'read', access_scope: 'branches' },
  });
  expect(key.ok()).toBeTruthy();
  const { id } = await key.json();
  expect((await request.post(api + '/permissions', {
    data: { action: 'grant', subject: 'key', id, nodeId: child.node_id, level: 'none' },
  })).status()).toBe(204);
  const email = randomUUID() + '@example.test';
  const member = await request.post(api + "/users", { data: { email, display_name: "Documentation editor", role: "editor" } });
  expect(member.ok()).toBeTruthy();
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Permissions', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Permissions', exact: true });
  const subject = panel.getByLabel('Manage permissions for');
  await subject.selectOption('key:' + id);
  await expect(panel.getByLabel('Tree access', { exact: true })).toHaveValue('branches');
  await expect(panel.getByText('No branch access.', { exact: false })).toBeVisible();
  await expect(panel.getByText('Agent instructions / Nested instructions · No access · Manual', { exact: true })).toBeVisible();
  await shot('saved-grant-before-expansion.png');

  await expect(panel.getByRole('radio', { name: 'Agent instructions', exact: true })).toBeVisible();
  await expect(panel.getByRole('radio', { name: 'Nested instructions' })).toHaveCount(0);
  expect(childRequests).toEqual([]);
  await panel.getByRole('button', { name: 'Expand Agent instructions' }).click();
  await expect(panel.getByRole('button', { name: 'Collapse Agent instructions' })).toBeFocused();
  await panel.getByRole('radio', { name: 'Nested instructions' }).check();
  expect([...new Set(childRequests)]).toEqual([branch.node_id]);
  await panel.getByRole('button', { name: 'Save grant' }).click();
  await expect(panel.getByText('Agent instructions / Nested instructions · Read · Manual', { exact: true })).toBeVisible();
  await expect(panel.getByText(keyName + ' (' + agentId + ') · Key · Read', { exact: true })).toBeVisible();
  await shot('limited-key-and-branch-access.png');
  await panel.getByRole("region", { name: "Who can reach this branch" }).scrollIntoViewIfNeeded();
  await shot("branch-access.png");

  await panel.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(panel.getByText(keyName + ' (' + agentId + ') · Key · No access', { exact: true })).toBeVisible();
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
  const memberControl = panel.getByRole("checkbox", { name: "Documentation editor (" + email + ")", exact: true }).last();
  await memberControl.click();
  await expect(memberControl).toBeChecked();
  await shot('group.png');

  await page.getByRole('button', { name: 'API Keys', exact: true }).click();
  const keysPanel = page.getByRole('region', { name: 'API Keys', exact: true });
  await expect(keysPanel.getByText(agentId, { exact: true })).toBeVisible();
  await shot('api-keys.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Permissions', exact: true }).click();
  await expect(page.getByLabel('Manage permissions for')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await shot('permissions-narrow.png');
});
