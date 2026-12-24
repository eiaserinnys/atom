// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import App from './App';
import { useInitialNodePathRestore } from './components/TreeView/useInitialNodePathRestore';
import type { MotionNode } from './components/SearchMotionView/types';
const sample: MotionNode = { nodeId: 'virtual-rose', title: '이전 표본 카드', type: 'knowledge', path: ['식물'], summary: '이전 표본 본문', score: .9, selected: true, rank: 1, hop: 2, reason: '선정 1', sentText: '', sample: true };
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./hooks/useAuth', async (importOriginal) => ({ ...await importOriginal<typeof import('./hooks/useAuth')>(), useAuth: () => ({ authenticated: true, role: 'admin' }) }));
vi.mock('./hooks/useMobile', () => ({ useMobile: () => false }));
vi.mock('./hooks/useTheme', () => ({ useTheme: () => ({ theme: 'dark', toggle: vi.fn() }) }));
vi.mock('./hooks/useAtomEvents', () => ({ useAtomEvents() {} }));
vi.mock('./contexts/SystemProvider', () => ({ SystemProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('./components/RestartBanner', () => ({ RestartBanner: () => null }));
vi.mock('./components/ReconnectOverlay', () => ({ ReconnectOverlay: () => null }));
vi.mock('./components/Config/ConfigModal', () => ({ ConfigModal: () => null }));
vi.mock('./components/Layout/MobileLayout', () => ({ MobileLayout: () => null }));
vi.mock('./pages/LoginPage', () => ({ LoginPage: () => null }));
const getNode = vi.fn(async () => ({ parent_node_id: null }));
const roots = [{}];
vi.mock('./api/moveRequests', () => ({ moveRequestsKey: ['move-requests'], getMoveRequests: async () => ({ enabled: true, requests: [] }) }));
vi.mock('./pages/MoveRequestsPage', () => ({ MoveRequestsPage: ({ onOpenCard }: { onOpenCard: (id: string) => void }) =>
  <button onClick={() => onOpenCard('B')}>Open requested card</button>
}));
vi.mock('./components/TreeView/TreeView', () => ({ TreeView: ({ initialSelectedNodeId, onSelect }: { initialSelectedNodeId?: string; onSelect: (id: string | null) => void }) => {
  const [, setExpandedNodes] = useState(new Set<string>());
  useInitialNodePathRestore({ initialSelectedNodeId, onSelect, roots, getNode, setExpandedNodes });
  return null;
} }));
vi.mock('./components/Layout/ThreePanelLayout', () => ({ ThreePanelLayout: ({ left, center, right }: { left: ReactNode; center: ReactNode; right: ReactNode }) => <>{left}{center}{right}</> }));
vi.mock('./components/SearchBar/SearchBar', () => ({ SearchBar: ({ onSubmitJevSearch, onSelectNode }: { onSubmitJevSearch: (query: string, options: object) => void; onSelectNode: (id: string) => void }) => <>
  <button onClick={() => onSubmitJevSearch('새 검색', {})}>새 검색</button>
  <button onClick={() => onSelectNode('B')}>Open search result</button>
</> }));
vi.mock('./components/Layout/CenterWorkspace', () => ({ CenterWorkspace: ({ onResults, onSelectNode }: { onResults: (nodes: MotionNode[]) => void; onSelectNode: (id: string, node: MotionNode) => void }) => <>
  <button onClick={() => { onResults([sample]); onSelectNode(sample.nodeId!, sample); }}>표본 선택</button>
  <button onClick={() => onResults([])}>표본 전환</button>
</> }));
vi.mock('./components/CardDetail/CardDetail', () => ({ CardDetail: ({ nodeId, verdict }: { nodeId: string | null; verdict: MotionNode | null }) => <output>{verdict?.title ?? nodeId ?? '선택 없음'}</output> }));
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); window.history.replaceState(null, '', '#A'); getNode.mockClear(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); await act(async () => root.render(<App />)); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function click(label: string) { await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === label)!.click()); }
test('header actions use monochrome settings and theme icons without a mode switch', () => {
  const actions = host.querySelector('.index-actions')!;
  expect(actions.querySelectorAll('button')).toHaveLength(3);
  expect([...actions.querySelectorAll('button')].some(button => ['컴파일', '검색 모션'].includes(button.textContent?.trim() ?? ''))).toBe(false);

  const settings = actions.querySelector('button[aria-label="app.settings"]')!;
  const theme = actions.querySelector('button[title="app.theme_to_light"]')!;
  expect(settings.className).toBe('index-action w-8 h-8 !p-0 text-muted-foreground hover:text-foreground transition-colors shrink-0');
  expect(theme.className).toBe(settings.className);
  expect(settings.querySelector('svg')?.getAttribute('stroke-width')).toBe('1.75');
  expect(theme.querySelector('svg')?.getAttribute('stroke-width')).toBe('1.75');
});

for (const action of ['새 검색', '표본 전환']) test(`${action} clears the previous virtual sample detail and verdict`, async () => {
  await click('표본 선택'); expect(host.querySelector('output')!.textContent).toBe('이전 표본 카드');
  await click(action); expect(host.querySelector('output')!.textContent).toBe('선택 없음');
});

for (const action of ['Open requested card', 'Open search result', 'move_requests.title']) {
  test(`does not restore the initial hash again after ${action}`, async () => {
    expect(host.querySelector('output')?.textContent).toBe('A');
    await click('move_requests.title');
    expect(host.querySelector('output')).toBeNull();

    await click(action);

    const expected = action === 'move_requests.title' ? 'A' : 'B';
    expect(host.querySelector('output')?.textContent).toBe(expected);
    expect(window.location.hash).toBe(`#${expected}`);
    expect(getNode).toHaveBeenCalledTimes(1);
  });
}
