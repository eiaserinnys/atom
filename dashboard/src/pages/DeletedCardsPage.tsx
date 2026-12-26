import { ChevronDown } from 'lucide-react';
import { ApiError } from '../api/apiError';
import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { deletedApi } from '../api/cardApi';
import { EraseVersions } from '../components/CardDetail/EraseVersions';
import { MoveCardModal } from '../components/MoveCardModal/MoveCardModal';
import { PanelState } from '../components/PanelState';
import { Spinner } from '../components/Spinner';

type Restore = { id: string; parent?: string | null; branch?: object };
const primary = 'px-3 py-1.5 bg-primary text-primary-foreground disabled:opacity-40';
const action = 'px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-40';

export function DeletedCardsPage({ admin, onClose }: { admin: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [title, setTitle] = useState('');
  const [page, setPage] = useState(1);
  const [choosing, setChoosing] = useState<Restore>();
  const [expanded, setExpanded] = useState<string>();
  const list = useQuery({
    queryKey: ['deleted', title, page], queryFn: () => deletedApi.list(title, page), staleTime: 0, gcTime: 0,
  });
  function adjustPage() {
    if (page > 1 && list.data?.items.length === 1) setPage(page - 1);
  }
  const restore = useMutation({
    mutationFn: ({ id, parent, branch }: Restore) => deletedApi.bringBack(id, parent, branch),
    onError: async error => {
      if (error instanceof ApiError && [404, 409].includes(error.status)) {
        setChoosing(undefined);
        await list.refetch();
      }
    },
    onSuccess: () => {
      setChoosing(undefined);
      adjustPage();
      return client.invalidateQueries();
    },
  });
  function start(id: string, missing: boolean, branch?: object) {
    restore.reset();
    if (missing) setChoosing({ id, branch });
    else restore.mutate({ id, branch });
  }
  const conflict = restore.error instanceof ApiError && restore.error.status === 409;
  return <section className="h-full overflow-auto mx-auto max-w-3xl p-6 text-sm space-y-4">
    <div className="flex items-center justify-between gap-2">
      <h1 className="text-base font-semibold">{t('deleted.title')}</h1>
      <button className={action} onClick={onClose}>{t('common.close')}</button>
    </div>
    <p className="text-muted-foreground">{t('deleted.hint')}</p>
    <input type="search" className="w-full bg-background border border-border px-3 py-2"
      placeholder={t('deleted.find')} aria-label={t('deleted.find')} value={title}
      onChange={event => { setTitle(event.target.value); setPage(1); restore.reset(); }} />
    {list.isPending && <PanelState><Spinner label={t('common.loading')} /></PanelState>}
    {(list.isError || (restore.isError && !choosing && !conflict)) && <p role="alert">{t('deleted.error')}{' '}
      <button className={action} onClick={() => { restore.reset(); void list.refetch(); }}>{t('card.refresh')}</button></p>}
    {conflict && <p role="alert" className="bg-[var(--amber-soft)] px-3 py-2">{t('deleted.changed')}</p>}
    {restore.isSuccess && <p role="status">
      {t(restore.variables.branch ? 'deleted.restored' : 'deleted.restore')}
      {restore.variables.branch && ' · ' + t('deleted.count', { total: restore.data.restored })}
      {restore.data.links_omitted && ' ' + t('deleted.links')}
    </p>}
    {list.data?.items.length === 0 && <p className="text-muted-foreground">{t('deleted.empty')}</p>}
    <ul className="divide-y divide-border">
      {list.data?.items.map(row => {
        const branch = row.branch;
        const opened = expanded === row.id;
        const summary = <div className="min-w-0 flex-1 basis-48 space-y-1 [overflow-wrap:anywhere]">
          <h2 className="font-medium">{row.title}</h2>
          <p>{row.place ?? t(row.missing ? 'deleted.missing' : 'deleted.root')}</p>
          <p className="text-muted-foreground">
            {[row.person, row.key_name && t('versions.key', { name: row.key_name })].filter(Boolean).join(' · ') || t('versions.unknown')}
            {' · '}<time dateTime={row.deleted_at}>{new Date(row.deleted_at).toLocaleString()}</time>
          </p>
          {!branch && row.warning && <p className="bg-[var(--amber-soft)] px-3 py-2">{t('deleted.warning')}</p>}
        </div>;
        if (!branch) return <li key={row.id} className="py-4 flex flex-wrap items-center justify-between gap-3">
          {summary}
          <div className="flex flex-wrap gap-2">
            <button disabled={restore.isPending} className={primary}
              onClick={() => start(row.id, row.missing)}>{t(row.missing ? 'deleted.choose' : 'deleted.bring')}</button>
            {admin && <EraseVersions id={row.id} title={row.title} deleted disabled={restore.isPending} onErased={adjustPage} />}
          </div>
        </li>;
        // A saved link has no preview row. Keep disconnected cards visible at the root.
        const ids = new Set(branch.cards.map(card => card.id));
        function subtree(parent: string | null): ReactNode {
          const children = branch!.cards.filter(card => card.parent === parent ||
            (parent === null && card.parent !== null && !ids.has(card.parent)));
          if (!children.length) return null;
          return <ul className={parent ? 'border-s border-border ps-3' : ''}>
            {children.map(card => <li key={card.id}>
              <div className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0 flex-1 basis-36 [overflow-wrap:anywhere]">
                  {card.title ?? t('deleted.erased')}
                  {!card.restore && <p className="text-muted-foreground">{t(card.live ? 'deleted.live' : 'deleted.out')}</p>}
                </div>
                {card.single && <div className="flex flex-wrap gap-2">
                  <button className={action} disabled={restore.isPending}
                    onClick={() => start(card.id, card.missing)}>{t('deleted.alone')}</button>
                  {admin && <EraseVersions id={card.id} title={card.title!} deleted disabled={restore.isPending} />}
                </div>}
              </div>
              {card.warning && <p className="bg-[var(--amber-soft)] px-3 py-2">{t('deleted.warning')}</p>}
              {subtree(card.id)}
            </li>)}
          </ul>;
        }
        return <li key={row.id} className="py-4 space-y-3">
          <div className="relative flex flex-wrap items-center gap-3 hover:bg-muted">
            {summary}
            <button aria-label={row.title + ' · ' + t('deleted.count', { total: branch.cards.length })} aria-expanded={opened} className="flex items-center gap-2 px-3 py-1.5 focus-visible:ring-2 focus-visible:ring-ring after:absolute after:inset-0"
              onClick={() => setExpanded(opened ? undefined : row.id)}>
              {t('deleted.count', { total: branch.cards.length })}
              <ChevronDown aria-hidden size={16} className={opened ? 'rotate-180' : ''} />
            </button>
          </div>
          {opened && <>
            {subtree(null)}
            <div className="flex justify-end">
              <button className={primary} disabled={restore.isPending || list.isFetching || list.isError}
                onClick={() => start(row.id, row.missing, branch.confirmation)}>{t('deleted.all')}</button>
            </div>
          </>}
        </li>;
      })}
    </ul>
    {(page > 1 || list.data?.more) && <div className="flex items-center justify-center gap-2">
      <button className={action} disabled={page === 1} onClick={() => setPage(page - 1)}>{t('deleted.prev')}</button>
      {page}
      <button className={action} disabled={!list.data?.more} onClick={() => setPage(page + 1)}>{t('deleted.next')}</button>
    </div>}
    {choosing && <MoveCardModal onClose={() => { setChoosing(undefined); restore.reset(); }}
      isLoading={restore.isPending} error={restore.isError ? t('deleted.error') : undefined}
      onConfirm={parent => restore.mutate({ ...choosing, parent: parent === 'root' ? null : parent })} />}
  </section>;
}
