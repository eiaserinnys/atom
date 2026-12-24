// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { expect, test, vi } from 'vitest';
import english from '../../locales/en/translation.json';
import { rootTreeQueryKey } from '../../query/queryKeys';
import { TreeView } from './TreeView';

test.each([false, true])('top-level add buttons match canCreateRoot=%s', async (canCreateRoot) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(rootTreeQueryKey(), []);
  const i18n = i18next.createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: english } }, initAsync: false });
  try {
    await act(async () => root.render(
      <I18nextProvider i18n={i18n}><QueryClientProvider client={client}>
        <TreeView selectedNodeId={null} onSelect={vi.fn()} canCreateRoot={canCreateRoot} />
      </QueryClientProvider></I18nextProvider>,
    ));
    for (const title of [english.tree.create_root_structure, english.tree.create_root_knowledge]) {
      const button = container.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
      expect(button?.disabled).toBe(!canCreateRoot);
      if (!canCreateRoot) await act(async () => button?.click());
    }
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
