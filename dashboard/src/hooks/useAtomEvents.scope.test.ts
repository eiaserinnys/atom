import { QueryClient } from '@tanstack/react-query';
import { expect, test } from 'vitest';
import { applyAtomEventToCache } from './useAtomEvents';
import type { CardData, TreeNodeData } from '../api/client';
import { childrenQueryKey, nodeQueryKey, rootTreeQueryKey } from '../query/queryKeys';

function makeCard(id: string, title: string, cardType: CardData['card_type'] = 'knowledge'): CardData {
  return {
    id,
    card_type: cardType,
    title,
    content: null,
    references: [],
    tags: [],
    card_timestamp: '2026-01-01T00:00:00Z',
    content_timestamp: null,
    source_type: null,
    source_ref: null,
    version: 1,
    updated_at: '2026-01-01T00:00:00Z',
    created_by: null,
    updated_by: null,
  };
}

function makeNode(
  id: string,
  cardId: string,
  parentNodeId: string | null = null,
  position = 100,
  children?: TreeNodeData[],
  cardType: CardData['card_type'] = 'knowledge'
): TreeNodeData {
  return {
    id,
    card_id: cardId,
    parent_node_id: parentNodeId,
    position,
    is_symlink: false,
    journal_limit: null,
    created_at: '2026-01-01T00:00:00Z',
    card: makeCard(cardId, `Card ${cardId}`, cardType),
    ...(children !== undefined ? { children } : {}),
  };
}

test('removes an out-of-scope node from cached children with only its ID', () => {
  const queryClient = new QueryClient();
  const child = makeNode('child', 'child-card', 'parent');
  const parent = { ...makeNode('parent', 'parent-card', null, 100, [child]), child_count: 1 };
  queryClient.setQueryData(rootTreeQueryKey(), [parent]);
  queryClient.setQueryData(childrenQueryKey(parent.id), [child]);
  queryClient.setQueryData(nodeQueryKey(child.id), child);

  applyAtomEventToCache(queryClient, { type: 'node:deleted', nodeId: child.id }, child.id);

  expect(queryClient.getQueryData(childrenQueryKey(parent.id))).toEqual([]);
  expect(queryClient.getQueryData(nodeQueryKey(child.id))).toBeUndefined();
  expect(queryClient.getQueryData<TreeNodeData[]>(rootTreeQueryKey())?.[0]).toMatchObject({
    child_count: 0,
    children: [],
  });
  queryClient.clear();
});
