// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { decideMove, getMoveRequests } from '../api/moveRequests';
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
    id: 'move-id', source_title: 'Research notes', source_parent_title: 'Personal',
    destination_title: 'Team library', status: 'pending', reason: null,
    can_cancel: false, can_decide: true,
  };
  vi.mocked(getMoveRequests).mockResolvedValueOnce({ enabled: true, requests: [move] })
    .mockResolvedValue({ enabled: true, requests: [] });
  vi.mocked(decideMove).mockResolvedValue({ ...move, status: 'approved' });
  try {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><MoveRequestsPage /></QueryClientProvider>));
    await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    expect(container.textContent).toContain('From Personal to Team library');
    expect(container.textContent).toContain('Access will follow the destination.');
    const approve = [...container.querySelectorAll('button')].find(button => button.textContent === 'Approve');
    expect(approve).toBeDefined();
    await act(async () => approve?.click());
    expect(decideMove).toHaveBeenCalledWith('move-id', 'approve');
  } finally {
    act(() => root.unmount());
    queryClient.clear();
    vi.unstubAllGlobals();
  }
});
