// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { decideMove, getMoveRequests } from '../api/moveRequests';
import '../i18n';
import { ApiError } from '../api/apiError';
import { MoveRequestsPage } from './MoveRequestsPage';

vi.mock('../api/moveRequests', async importOriginal => ({
  ...await importOriginal<typeof import('../api/moveRequests')>(),
  decideMove: vi.fn(),
  getMoveRequests: vi.fn(),
}));

test('an approver sees the requested location and can approve', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const queryClient = new QueryClient();
  const move = {
    id: 'move-id', node_id: 'node-id', source_path: ['Personal', 'Research notes'], requester_label: 'editor@example.test', source_title: 'Research notes', source_parent_title: 'Personal',
    destination_title: 'Team library', status: 'pending', reason: null,
    can_cancel: false, can_decide: true,
  };
  const titleOnly = { ...move, id: 'title-only', node_id: null, source_title: 'Restricted source', source_path: [], source_parent_title: null };
  vi.mocked(getMoveRequests).mockResolvedValueOnce({ enabled: true, requests: [move, titleOnly] })
    .mockResolvedValue({ enabled: true, requests: [] });
  vi.mocked(decideMove).mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'The move request is already resolved'));
  vi.mocked(decideMove).mockResolvedValue({ ...move, status: 'approved' });
  const onOpenCard = vi.fn();
  try {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><MoveRequestsPage onOpenCard={onOpenCard} /></QueryClientProvider>));
    await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    expect(container.textContent).toContain('From Personal to Team library');
    expect(container.textContent).toContain('Access will follow the destination.');
    expect(container.textContent).toContain('Requested by editor@example.test');
    expect([...container.querySelectorAll('h2')].find(title => title.textContent === 'Restricted source')?.querySelector('a')).toBeNull();
    expect(container.querySelectorAll('a')).toHaveLength(1);
    const link = container.querySelector('a');
    expect(link?.textContent).toBe('Personal / Research notes');
    act(() => link?.click());
    expect(onOpenCard).toHaveBeenCalledWith('node-id');
    const approve = [...container.querySelectorAll('button')].find(button => button.textContent === 'Approve');
    expect(approve).toBeDefined();
    await act(async () => approve?.click());
    expect(decideMove).toHaveBeenCalledWith('move-id', 'approve');
    await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    expect(container.querySelector('[role=alert]')?.textContent).toBe('The move request is already resolved');
  } finally {
    act(() => root.unmount());
    queryClient.clear();
    vi.unstubAllGlobals();
  }
});
