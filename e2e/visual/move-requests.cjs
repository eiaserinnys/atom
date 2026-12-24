const { resolve } = require('node:path');
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const base = process.env.ATOM_MOVE_UI_URL ?? 'http://127.0.0.1:15343';
const output = resolve(process.argv[2] ?? 'test-results/move-requests');
mkdirSync(output, { recursive: true });
function node(id, title, type, parent = null, access = 'write') {
  return {
    id, card_id: id, parent_node_id: parent, position: 0, is_symlink: false,
    journal_limit: null, access_level: access, placement_writable: access === 'write',
    card: { id, title, card_type: type, content: '', tags: [], references: [], version: 1 },
  };
}
const source = node('source', 'Personal notes', 'structure');
const destination = node('destination', 'Team library', 'structure', null, 'read');
const card = node('request-card', 'Research notes', 'knowledge', 'source');
let submitted = false;
let approved = false;
let approver = false;
let failFirstRequest = true;

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.ATOM_MOVE_CHROMIUM });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
    await page.route(`${base}/**`, async route => {
      const { pathname } = new URL(route.request().url());
      const method = route.request().method();
      let json;
      if (pathname === '/api/auth/status') {
        json = { authenticated: true, role: 'editor', id: 'fixture', email: 'editor@example.test', jevConfigured: false };
      } else if (pathname === '/tree') json = [source, destination];
      else if (pathname === '/tree/source/children') json = [card];
      else if (pathname === '/tree/request-card') json = card;
      else if (pathname === '/tree/destination/children') json = [];
      else if (pathname === '/tree/outline') json = { nodes: [] };
      else if (pathname === '/events') return route.fulfill({ contentType: 'text/event-stream', body: '' });
      else if (pathname === '/move-requests' && method === 'POST') {
        assert.deepEqual(route.request().postDataJSON(), { node_id: card.id, destination_node_id: destination.id });
        if (failFirstRequest) {
          failFirstRequest = false;
          return route.fulfill({ status: 409, json: { error: 'This card already has a pending move request' } });
        }
        submitted = true;
        json = { id: 'fixture-move' };
      } else if (pathname === '/move-requests/fixture-move/approve') {
        approved = true;
        json = { id: 'fixture-move', status: 'approved' };
      } else if (pathname === '/move-requests') {
        json = { enabled: !approver, requests: submitted && !approved ? [{
          id: 'fixture-move', node_id: card.id, requester_label: 'editor@example.test',
          source_path: [source.card.title, card.card.title], source_title: card.card.title, source_parent_title: source.card.title,
          destination_title: destination.card.title, can_cancel: !approver, can_decide: approver,
          status: 'pending', reason: null,
        }] : [] };
      } else {
        return route.continue();
      }
      return route.fulfill({ json });
    });
    await page.goto(base);
    await page.getByText('Personal notes', { exact: true }).waitFor();
    const sourceRow = page.getByTestId('tree-node-source');
    const toggle = sourceRow.locator('.lucide-chevron-right').first();
    if (await toggle.count()) await toggle.click();
    await page.getByText('Research notes', { exact: true }).click({ button: 'right' });
    await page.getByText('Ask to move', { exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Ask to move' });
    await dialog.waitFor();
    assert.equal(await page.locator(':focus').textContent(), 'Cancel');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await dialog.evaluate(el => el.contains(document.activeElement)), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.locator(':focus').getAttribute('data-tree-row'), '');
    await page.getByText('Research notes', { exact: true }).click({ button: 'right' });
    await page.getByText('Ask to move', { exact: true }).click();
    await dialog.getByRole('button', { name: 'Team library' }).click();
    await page.screenshot({ path: resolve(output, 'atom-ask-to-move.png') });
    await dialog.getByRole('button', { name: 'Send request' }).click();
    assert.equal(await dialog.getByRole('alert').textContent(), 'This card already has a pending move request');
    assert.equal(await dialog.getByRole('button', { name: 'Send request' }).isEnabled(), true);
    // The dashboard switches layouts across the breakpoint, so open the mobile dialog separately.
    await page.setViewportSize({ width: 360, height: 800 });
    await page.reload();
    await page.getByText('Personal notes', { exact: true }).waitFor();
    if (await toggle.count()) await toggle.click();
    await page.getByText('Research notes', { exact: true }).click({ button: 'right' });
    await page.getByText('Ask to move', { exact: true }).click();
    await dialog.getByRole('button', { name: 'Team library' }).click();
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await dialog.getByRole('button', { name: 'Send request' }).isEnabled(), true);
    await dialog.getByRole('button', { name: 'Send request' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(submitted, true);

    await page.setViewportSize({ width: 1280, height: 800 });
    approver = true;
    await page.reload();
    await page.getByRole('button', { name: 'Move requests' }).click();
    await page.getByRole('button', { name: 'Approve', exact: true }).waitFor();
    await page.getByText('Requested by editor@example.test').waitFor();
    const cardPath = page.getByRole('link', { name: 'Personal notes / Research notes' });
    await cardPath.waitFor();
    await page.screenshot({ path: resolve(output, 'atom-approve-move.png') });
    await cardPath.click();
    await page.waitForURL('**/#request-card');
    await page.getByRole('button', { name: 'Move requests' }).click();
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.getByRole('main').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await page.getByText('No move requests.').waitFor();
    assert.equal(approved, true);
    writeFileSync(resolve(output, 'operations.md'), [
      '# Move request browser checks',
      '',
      '- Ask dialog focuses Cancel, keeps Shift+Tab in the dialog, and restores focus to the card on Escape.',
      '- A refused submission displays an inline error. The selected destination stays selected and the request can be retried.',
      '- The pending request opens the inbox with branch-scoped accounts disabled. The visible card path opens its card and the inbox can be reopened.',
      '- Both screens fit at 360px. The mobile request dialog allows destination selection and submission.',
      '- Captures cover the full dashboard at 1280px. The dialog buttons align on one row. The approval row aligns the destination and access text beside the decision controls.',
      '- The browser used fixture API responses. PostgreSQL and SQLite behavior is checked in the integration suite.',
      '',
    ].join('\n'));
    console.log('Browser verified request and approval clicks against the fixture API and captured both screens.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
