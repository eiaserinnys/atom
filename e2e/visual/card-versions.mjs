// Run against a local dashboard preview with a URL and output directory.
import { chromium, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';

const [url, output] = process.argv.slice(2);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const card = { id: 'card', title: 'Release checklist', content: 'Check the export before publishing.', version: 3,
  card_type: 'knowledge', tags: [], references: [], updated_at: '2026-12-22T09:00:00Z', card_timestamp: '2026-12-18T10:00:00Z' };
const node = { id: 'node', card_id: card.id, parent_node_id: null, child_count: 0, card, children: [], access_level: 'write' };
const editor = { person: 'Mina Lee', key_name: 'Notebook' };
const items = ['edit', 'move', 'edit', 'create'].map((kind, i) => ({
  id: String(i), kind, version: i < 2 ? 2 : 1, person: i ? 'Alex Kim' : editor.person,
  key_name: i ? null : editor.key_name, created_at: `2026-12-${22-i}T09:00:00Z`,
  from: 'Planning', to: 'Publishing', canMoveBack: kind === 'move',
}));
try {
  for (const theme of ['light', 'dark']) for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 1000 }, colorScheme: theme, locale: 'en-US' });
    page.setDefaultTimeout(4000);
    page.on('pageerror', error => console.error(error.message));
    let empty = false;
    let restored = false;
    const restoredCard = { ...card, version: 4, content: "Check the export." };
    const restoredEntry = { ...items[0], id: "restored", version: 3, restored: true, reverted_to_version: 2 };
    await page.route('**/*', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/cards/card/versions/2/restore") {
        expect(route.request().postDataJSON()).toEqual({ expected_version: 3 });
        restored = true;
        return route.fulfill({ json: { card: restoredCard, conflict: false } });
      }
      const fixtures = {
        '/api/auth/status': { authenticated: true, id: 'owner', email: 'owner@example.org', name: 'Owner', role: 'admin' },
        '/tree': [node], '/tree/node': restored ? { ...node, card: restoredCard } : node, '/tree/node/compile': { markdown: '# Release checklist\n\n' + card.content, contents: {} },
        '/cards/card/versions': { editor, items: empty ? [] : restored ? [restoredEntry, ...items] : items, hidden: !empty },
        '/cards/card/versions/2/compare/3': { changed: ['content'], before: { version: 2 }, after: card,
          lines: [{ removed: true, value: 'Check the export.\n' }, { added: true, value: card.content }] },
      };
      if (path in fixtures) return route.fulfill({ json: fixtures[path] });
      if (path.startsWith('/api/') || path.startsWith('/tree/') || path === '/events') return route.fulfill({ json: [] });
      return route.continue();
    });
    const capture = name => page.screenshot({ path: `${output}/${theme}-${width}-${name}.png` });
    for (empty of [false, true]) {
      await page.goto(url);
      await page.getByText(card.title, { exact: true }).first().click();
      if (width === 390) await page.getByRole('tab', { name: 'Detail' }).click();
      await page.getByRole('button', { name: 'Versions', exact: true }).press('Enter');
      if (empty) {
        await expect(page.getByText('No versions to show.')).toBeVisible();
        await capture('empty');
        continue;
      }
      await expect(page.getByText('Planning → Publishing')).toBeVisible();
      await capture('list-move');
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: 'Compare v2 with current' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('button', { name: 'Bring back version 2' })).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(page.getByRole('combobox').first()).toBeFocused();
      await capture('compare');
      await page.getByRole('button', { name: 'Bring back version 2' }).press('Enter');
      await expect(page.getByText('Brought back version 2')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Versions', exact: true })).toBeFocused();
      await capture('restored');
    }
    await page.close();
  }
} finally { await browser.close(); }
