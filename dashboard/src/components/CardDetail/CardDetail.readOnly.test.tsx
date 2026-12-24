// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { expect, test, vi } from 'vitest';
import type { TreeNodeData } from '../../api/client';
import english from '../../locales/en/translation.json';
import { nodeQueryKey } from '../../query/queryKeys';
import { buildContextMenuActionDescriptors } from '../TreeView/treeViewActions';
import { CardDetail } from './CardDetail';

test('a read-only node retains its content with no edit or tree write actions', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const now = '2026-12-24T00:00:00.000Z';
  const node: TreeNodeData = {
    id: 'read-only-node', card_id: 'card', position: 100, parent_node_id: null,
    is_symlink: false, journal_limit: 3, created_at: now, access_level: 'read', placement_writable: false,
    card: {
      id: 'card', card_type: 'structure', title: 'Release notes', content: 'Read the approved plan.',
      version: 1, tags: [], references: [], card_timestamp: now, updated_at: now, content_timestamp: null,
      source_type: null, source_ref: null, created_by: null, updated_by: null,
    },
  };
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } });
  client.setQueryData(nodeQueryKey(node.id), node);
  const i18n = i18next.createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: english } }, initAsync: false });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <I18nextProvider i18n={i18n}><QueryClientProvider client={client}>
        <CardDetail nodeId={node.id} />
      </QueryClientProvider></I18nextProvider>,
    ));
    expect(host.textContent).toContain(node.card.title);
    expect(host.textContent).toContain(node.card.content);
    expect(host.querySelector('[role="button"], textarea, input')).toBeNull();
    expect(buildContextMenuActionDescriptors(node)).toEqual([]);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.clear();
    vi.unstubAllGlobals();
  }
});
