import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const api = 'http://127.0.0.1:' + (process.env.ATOM_E2E_API_PORT ?? '14200');
const historyUrl = '**/api/config/history**';

test('filters and exports Atom history in Settings', async ({ page, request }, info) => {
  test.skip(!process.env.HISTORY_DAYS, 'Run with HISTORY_DAYS set to enable recording.');
  const screenshot = (name: string) => page.screenshot({
    path: process.env.ATOM_HISTORY_SHOTS ? path.join(process.env.ATOM_HISTORY_SHOTS, name) : info.outputPath(name),
  });
  const keyName = "Documentation agent " + randomUUID().slice(0, 8);
  const keyResponse = await request.post(api + '/api/config/agents', {
    data: { agent_id: 'history-' + randomUUID(), display_name: keyName, scope: 'write' },
  });
  expect(keyResponse.status()).toBe(201);
  const key = await keyResponse.json();
  const created = await request.post(api + '/api/cards', {
    headers: { 'x-api-key': key.secret },
    data: { title: 'Documentation', card_type: 'structure' },
  });
  expect(created.status()).toBe(201);
  const { node_id } = await created.json();

  const other = await request.post(api + "/api/cards", {
    headers: { "x-api-key": key.secret },
    data: { title: "Pagination fixture", card_type: "knowledge" },
  });
  expect(other.status()).toBe(201);
  const { id } = await other.json();
  for (let i = 0; i < 50; i++) {
    const change = await request.patch(api + "/api/cards/" + id, {
      headers: { "x-api-key": key.secret }, data: { title: "Pagination fixture " + i },
    });
    expect(change.status()).toBe(200);
  }

  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  const panel = page.getByRole('region', { name: 'History', exact: true });
  await expect(panel.getByText('Documentation · ' + node_id, { exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "Load more" }).click();
  await expect(panel.getByText('Documentation · ' + node_id, { exact: true }).first()).toBeVisible();
  await panel.getByLabel('Person or key').selectOption('key:' + key.id);
  await panel.getByLabel('Kind').selectOption('change');
  await panel.getByLabel('Branch node ID').fill(node_id);
  const applied = page.waitForResponse(response => response.url().includes('kind=change'));
  await panel.getByRole('button', { name: 'Apply filters' }).click();
  await applied;
  await expect(panel.getByRole('button', { name: 'Apply filters' })).toBeFocused();
  await expect(panel.getByRole("paragraph").filter({ hasText: keyName })).toBeVisible();
  const csvHref = await panel.getByRole('link', { name: 'Export CSV' }).getAttribute('href');
  const csv = await request.get(csvHref!);
  expect(csv.status()).toBe(200);
  expect((await csv.text()).trim().split('\r\n')).toHaveLength(2);
  await screenshot('history.png');
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("link", { name: "Export CSV" })).toBeFocused();

  await page.route(historyUrl, async route => {
    await new Promise(resolve => setTimeout(resolve, 400));
    await route.fulfill({ status: 500, body: '{}' });
  });
  await panel.getByRole('button', { name: 'Apply filters' }).click();
  await expect(panel.getByRole('status')).toHaveText('Loading history…');
  await expect(panel.getByRole('alert')).toContainText('Could not load history');
  await page.unroute(historyUrl);
  await panel.getByRole('button', { name: 'Apply filters' }).click();
  await expect(panel.getByRole("paragraph").filter({ hasText: keyName })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole("paragraph").filter({ hasText: keyName }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await screenshot('history-narrow.png');
});
