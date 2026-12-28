// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { AuthTab, type AuthFooterState } from './AuthTab';
import { ApiError } from '../../api/apiError';

const putEnv = vi.hoisted(() => vi.fn());
vi.mock('../../api/client', () => ({
  configApi: { getEnv: async () => ({}), putEnv },
  api: { getAuthProviders: async () => ({}) },
}));
vi.mock('../../contexts/systemContext', () => ({ useSystem: () => ({ pendingRestart: false, refreshStatus: vi.fn() }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

test('the Admin field submits days, displays a refused save and accepts a correction', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  let footer!: AuthFooterState;
  try {
    await act(async () => root.render(<AuthTab onFooterChange={state => { footer = state; }} />));
    const field = host.querySelector<HTMLInputElement>('input[placeholder="180"]')!;
    expect(field.labels?.[0]?.textContent).toBe('auth.card_check_days');
    const save = async (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { await footer.onSave(); });
      expect(putEnv).toHaveBeenLastCalledWith([{ key: 'CARD_CHECK_DAYS', value }]);
    };
    for (const value of ['0', '3651', 'abc']) {
      putEnv.mockRejectedValueOnce(new ApiError(400, 'STARTUP_WOULD_FAIL', '', {
        reason: 'invalid_card_check_days', keys: ['CARD_CHECK_DAYS'],
      }));
      await save(value);
      expect(footer.message?.text).toContain('errors.startup_reason.invalid_card_check_days');
    }
    await save('30');
    expect(footer.message?.ok).toBe(true);
    await save('');
    expect(footer.message?.ok).toBe(true);
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('180');
  } finally {
    act(() => root.unmount());
  }
});
