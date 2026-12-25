import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { request } from '../../api/request';
import { ConfigActionButton, ConfigField } from './ConfigFields';

type AdminKey = { id: string; name: string; is_active: boolean };
const endpoint = '/api/config/admin-keys';

export function AdminKeysSection() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [keys, setKeys] = useState<AdminKey[]>();
  const [name, setName] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const createForm = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void request<AdminKey[]>(endpoint, { signal: controller.signal }).then(setKeys).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [open, revision]);

  async function save(input: { name: string } | { is_active: false }, id?: string) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      const { secret: returnedSecret, ...key } = await request<AdminKey & { secret?: string }>(id ? endpoint + '/' + id : endpoint, {
        method: id ? 'PATCH' : 'POST', body: JSON.stringify(input),
      });
      setKeys(current => id ? current?.map(item => item.id === id ? key : item) : [...(current ?? []), key]);
      if (returnedSecret) {
        setSecret(returnedSecret);
        setName('');
        createForm.current?.querySelector('input')?.focus();
      }
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return <details onToggle={event => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) setSecret('');
  }}>
    <summary className="cursor-pointer select-none text-sm font-semibold">{t('permissions.admin_keys')}</summary>
    <div className="mt-3 space-y-3">
      <p className="text-sm text-muted-foreground">{t('permissions.admin_keys_scope')}</p>
      {error && <div role="alert" className="space-y-2">
        <p>{t('permissions.admin_keys_error')}</p>
        <ConfigActionButton tone="secondary" onClick={() => {
          setError(false);
          setRevision(value => value + 1);
        }}>{t('permissions.retry')}</ConfigActionButton>
      </div>}
      <div className="min-w-0 space-y-3">
        <form ref={createForm} onSubmit={event => {
          event.preventDefault();
          if (keys && name.trim()) void save({ name: name.trim() });
        }}>
          <ConfigField label={t('permissions.admin_key_name')} value={name} onChange={setName} maxLength={200} />
          <ConfigActionButton submit disabled={!keys || !name.trim()}>{t('permissions.create_admin_key')}</ConfigActionButton>
        </form>
        {!keys && !error && <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>}
        {secret && <div role="status" className="space-y-2">
          <p>{t('permissions.admin_key_once')}</p>
          <code className="block break-all select-text">{secret}</code>
          <ConfigActionButton tone="secondary" onClick={() => {
            setSecret('');
            createForm.current?.querySelector('input')?.focus();
          }}>{t('permissions.hide_admin_secret')}</ConfigActionButton>
        </div>}
        <ul className="space-y-3">
          {keys?.map(key => <AdminKeyRow key={key.id} entry={key} save={input => save(input, key.id)} />)}
        </ul>
      </div>
    </div>
  </details>;
}

function AdminKeyRow({ entry, save }: {
  entry: AdminKey;
  save: (input: { name: string } | { is_active: false }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(entry.name);
  return <li className="border-b border-border pb-3">
    <form onSubmit={event => {
      event.preventDefault();
      if (name.trim() && name.trim() !== entry.name) void save({ name: name.trim() });
    }}>
      <ConfigField label={t('permissions.admin_key_name')} value={name} onChange={setName} maxLength={200} />
      <div className="flex flex-wrap items-center gap-2">
        <ConfigActionButton submit tone="secondary" disabled={!name.trim() || name.trim() === entry.name}>
          {t('permissions.rename_admin_key')}
        </ConfigActionButton>
        {entry.is_active
          ? <ConfigActionButton tone="danger" onClick={() => void save({ is_active: false })}>{t('permissions.disable_admin_key')}</ConfigActionButton>
          : <span className="text-sm text-muted-foreground">{t('permissions.disabled_admin_key')}</span>}
      </div>
    </form>
  </li>;
}
