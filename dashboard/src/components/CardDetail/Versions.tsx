import { EraseVersions } from './EraseVersions';
import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { versionsApi, type Comparison, type Writer } from '../../api/cardApi';
import { ApiError, VersionConflictError } from '../../api/apiError';
import { Spinner } from '../Spinner';

const button = 'cursor-pointer text-brand underline underline-offset-4 disabled:opacity-50 py-1';
const box = 'bg-muted p-2 whitespace-pre-wrap break-words text-sm';

function Changes({ data }: { data: Comparison }) {
  const { t } = useTranslation();
  if (!data.changed.length) return <p>{t('versions.same')}</p>;
  return data.changed.map(field => (
    <div key={field} className="space-y-1">
      <strong>{t('versions.' + field)}</strong>
      {field === 'content' && data.tooLarge && <p>{t('versions.large')}</p>}
      {field === 'content' && data.lines?.length
        ? <pre className={box}>{data.lines.map((line, i) => line.added
          ? <ins key={i} className="bg-brand/15">{line.value}</ins>
          : line.removed ? <del key={i} className="bg-destructive/15">{line.value}</del> : line.value)}</pre>
        : [data.before, data.after].map(snapshot => (
          <div key={snapshot.version} className={box}>
            <b>v{snapshot.version} </b>{(Array.isArray(snapshot[field])
              ? snapshot[field].join(', ') : snapshot[field]) || '—'}
          </div>
        ))}
    </div>
  ));
}

export function Versions({ id, title, current, busy, refreshCurrent, onEraseRefresh }: {
  id: string; title?: string; current: number; busy: boolean; refreshCurrent: () => Promise<number>;
  onEraseRefresh?: () => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [left, setLeft] = useState<number>();
  const [right, setRight] = useState(current);
  const [expected, setExpected] = useState(current);
  const toggle = useRef<HTMLButtonElement>(null);
  const compareWith = useRef<HTMLSelectElement>(null);
  const [open, setOpen] = useState(false);
  const history = useQuery({ queryKey: ['versions', id, current], queryFn: () => versionsApi.list(id), retry: false });
  const comparison = useQuery({
    queryKey: ['comparison', id, left, right], queryFn: () => versionsApi.compare(id, left!, right),
    enabled: open && !!left && left !== right, retry: false, gcTime: 0,
  });
  const change = useMutation({
    mutationFn: (which: string | number) => typeof which === 'number'
      ? versionsApi.restore(id, which, expected) : versionsApi.moveBack(id, which),
    onSuccess: async (_, which) => {
      if (typeof which === 'number') {
        setLeft(undefined);
        toggle.current?.focus();
      }
      await client.invalidateQueries();
    },
  });
  const refresh = useMutation({
    mutationFn: async () => {
      if (change.error instanceof VersionConflictError) return refreshCurrent();
      await client.invalidateQueries();
    },
    onSuccess: version => {
      if (version !== undefined) {
        // The card can advance again between the conflict and the reload.
        setRight(version);
        setExpected(version);
      }
      change.reset();
      (compareWith.current ?? toggle.current)?.focus();
    },
  });
  if (history.error instanceof ApiError && history.error.status === 403) return null;
  const writer = (who: Writer) => [who.person, who.key_name && t('versions.key', { name: who.key_name })]
    .filter(Boolean).join(' · ') || t('versions.unknown');
  const data = history.data;
  const choices = [...new Set([current, ...(left ? [left, right] : []), ...(data?.items ?? []).filter(row => row.kind === 'edit').map(row => row.version)])];
  const disabled = busy || change.isPending || refresh.isPending;
  return <section className="space-y-2 text-sm break-words">
    {data?.checker && <p className="text-muted-foreground">{t('card.lastCheck')} · {writer(data.checker)}</p>}
    {data && <p className="text-muted-foreground">{t('versions.editor')} · {writer(data.editor)}</p>}
    <button ref={toggle} type="button" className={button} aria-expanded={open} onClick={() => setOpen(!open)}>
      {t('versions.titlePanel')}
    </button>
    {open && <div className="space-y-3">
      {history.isPending && <Spinner label={t('common.loading')} />}
      {(history.isError || comparison.isError || change.isError) && <p role="alert">
        {change.error instanceof VersionConflictError ? t('versions.conflict') : t('versions.error')}{' '}
        <button className={button} disabled={refresh.isPending} onClick={() => refresh.mutate()}>{t('card.refresh')}</button>
      </p>}
      {data?.hidden && <p>{t('versions.hidden')}</p>}
      {data && !data.items.length && <p>{t('versions.empty')}</p>}
      {left && <div className="space-y-2 border border-border p-3">
        <div className="flex flex-wrap items-center gap-2">
          {[left, right].map((value, i) => <label key={i}>
            {t(i ? 'versions.with' : 'versions.compare')}{' '}
            <select ref={i ? compareWith : undefined} className="bg-background border border-border p-1" value={value}
              onChange={event => {
                const version = Number(event.target.value);
                (i ? setRight : setLeft)(version);
                if (version === current) { setExpected(current); change.reset(); }
              }}>
              {choices.map(n => <option key={n} value={n}>v{n}{n === current ? ' · ' + t('versions.current') : ''}</option>)}
            </select>
          </label>)}
        </div>
        {left === right ? <p>{t('versions.same')}</p> : comparison.isLoading
          ? <Spinner label={t('common.loading')} /> : comparison.data && <Changes data={comparison.data} />}
        {left !== current && left !== right && comparison.isSuccess &&
          <button className={button} disabled={disabled} onClick={() => change.mutate(left)}>
            {t('versions.restore', { version: left })}
          </button>}
      </div>}
      <ol className="divide-y divide-border">
        {data?.items.map(row => <li key={row.id} className="py-2 space-y-1">
          <div className="font-medium">{row.restored
            ? t(row.reverted_to_version ? 'versions.restored' : 'versions.earlier', { version: row.reverted_to_version })
            : ['delete', 'restore', 'erase'].includes(row.kind) ? t('deleted.' + row.kind)
            : t('versions.' + row.kind, { version: row.kind === 'edit' ? row.version + 1 : row.version })}</div>
          {row.edit_reason && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{row.edit_reason}</p>}
          <div className="text-muted-foreground">{writer(row)} · <time dateTime={row.created_at}>
            {new Date(row.created_at).toLocaleString()}</time></div>
          {row.kind === 'edit' && <button className={button} onClick={() => {
            setLeft(row.version); setRight(current); setExpected(current); change.reset();
            toggle.current?.focus();
          }}>{t('versions.view', { version: row.version })}</button>}
          {row.kind === 'move' && <p>{row.from ?? '—'} → {row.to ?? '—'}</p>}
          {row.canMoveBack && <button className={button} disabled={disabled}
            onClick={() => change.mutate(row.id)}>{t('versions.back')}</button>}
        </li>)}
      </ol>
      {data?.canErase && title && <EraseVersions onRefresh={onEraseRefresh} id={id} title={title} disabled={disabled}
        onErased={() => { setLeft(undefined); toggle.current?.focus(); }} />}
    </div>}
  </section>;
}
