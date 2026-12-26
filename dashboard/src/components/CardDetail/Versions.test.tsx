// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';
import { versionsApi } from '../../api/cardApi';
import { VersionConflictError } from '../../api/apiError';
import { Versions } from './Versions';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

test('an external edit keeps the comparison and requires a deliberate retry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const client = new QueryClient();
  const writer = { person: 'A', key_name: null };
  const snapshot = { title: '', content: '', references: [], tags: [], version: 1 };
  vi.spyOn(versionsApi, 'list').mockResolvedValue({ editor: writer, hidden: false, items: [{
    ...writer, id: 'edit', kind: 'edit', version: 1, created_at: '', restored: false, reverted_to_version: null,
  }] });
  vi.spyOn(versionsApi, 'compare').mockImplementation(async (_, left, right) => ({
    before: { ...snapshot, version: left }, after: { ...snapshot, version: right },
    changed: [], lines: null, tooLarge: false,
  }));
  const restore = vi.spyOn(versionsApi, 'restore').mockRejectedValueOnce(new VersionConflictError(3))
    .mockResolvedValueOnce({});
  const render = (current: number) => act(() => root.render(<QueryClientProvider client={client}>
    <Versions id="card" current={current} busy={false} refreshCurrent={async () => current} />
  </QueryClientProvider>));
  const wait = async (label: string) => vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    const element = [...host.querySelectorAll('button')].find(b => b.textContent === label);
    expect(element).toBeTruthy();
    return element!;
  });
  try {
    render(2);
    for (const label of ['versions.titlePanel', 'versions.view']) {
      const button = await wait(label);
      act(() => button.click());
    }
    const button = await wait('versions.restore');
    button.focus();
    render(3);
    expect(document.activeElement).toBe(button);
    act(() => button.click());
    await wait('card.refresh');
    expect(restore).toHaveBeenCalledWith('card', 1, 2);
    expect(host.querySelector('[role=alert]')?.textContent).toContain('versions.conflict');
    const select = host.querySelectorAll('select')[1];
    act(() => {
      select.value = '3';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const retry = await wait('versions.restore');
    act(() => retry.click());
    await vi.waitFor(() => expect(restore).toHaveBeenLastCalledWith('card', 1, 3));
  } finally {
    act(() => root.unmount());
    host.remove();
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

test.each(['live', 'delayed', 'other error'])('Refresh preserves the panel and uses the loaded version: %s', async scenario => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const client = new QueryClient();
  const writer = { person: 'A', key_name: null };
  const snapshot = { title: '', content: '', references: [], tags: [] };
  vi.spyOn(versionsApi, 'list').mockResolvedValue({ editor: writer, hidden: false, items: [{
    ...writer, id: 'edit', kind: 'edit', version: 1, created_at: '', restored: false, reverted_to_version: null,
  }] });
  const compare = vi.spyOn(versionsApi, 'compare').mockImplementation(async (_, left, right) => ({
    before: { ...snapshot, version: left }, after: { ...snapshot, version: right },
    changed: [], lines: null, tooLarge: false,
  }));
  const conflict = scenario !== 'other error';
  const restore = vi.spyOn(versionsApi, 'restore')
    .mockRejectedValueOnce(conflict ? new VersionConflictError(3) : new Error('offline'))
    .mockResolvedValueOnce({});
  const reload = vi.fn(async () => 4);
  const render = (current: number) => act(() => root.render(<QueryClientProvider client={client}>
    <Versions id="card" current={current} busy={false} refreshCurrent={reload} />
  </QueryClientProvider>));
  const click = async (label: string) => {
    const button = await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      const match = [...host.querySelectorAll('button')].find(b => b.textContent === label && !b.disabled);
      expect(match).toBeDefined();
      return match!;
    });
    button.focus();
    act(() => button.click());
  };
  try {
    render(2);
    await click('versions.titlePanel');
    await click('versions.view');
    if (scenario !== 'delayed') render(3);
    await click('versions.restore');
    expect(restore).toHaveBeenCalledWith('card', 1, 2);
    await click('card.refresh');
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      expect(host.querySelector('[role=alert]')).toBeNull();
    });
    const target = conflict ? 4 : 2;
    expect(reload).toHaveBeenCalledTimes(conflict ? 1 : 0);
    expect(host.querySelectorAll('select')[1].value).toBe(String(target));
    expect(compare).toHaveBeenLastCalledWith('card', 1, target);
    expect(document.activeElement).toBe(host.querySelectorAll('select')[1]);
    expect(restore).toHaveBeenCalledTimes(1);
    if (conflict) render(4);
    await click('versions.restore');
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      expect(host.querySelector('select')).toBeNull();
    });
    expect(restore).toHaveBeenLastCalledWith('card', 1, target);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
