import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { deletedApi, type DeletedCard } from '../api/cardApi';
import { EraseVersions } from '../components/CardDetail/EraseVersions';
import { MoveCardModal } from '../components/MoveCardModal/MoveCardModal';
import { PanelState } from '../components/PanelState';
import { Spinner } from '../components/Spinner';

const action = 'px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-40';

export function DeletedCardsPage({ admin, onClose }: { admin: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [title, setTitle] = useState('');
  const [page, setPage] = useState(1);
  const [choosing, setChoosing] = useState<DeletedCard>();
  const list = useQuery({
    queryKey: ['deleted', title, page], queryFn: () => deletedApi.list(title, page), staleTime: 0, gcTime: 0,
  });
  function adjustPage() {
    if (page > 1 && list.data?.items.length === 1) setPage(page - 1);
  }
  const restore = useMutation({
    mutationFn: ({ id, parent }: { id: string; parent?: string | null }) => deletedApi.bringBack(id, parent),
    onSuccess: () => {
      setChoosing(undefined);
      adjustPage();
      return client.invalidateQueries();
    },
  });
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
    {(list.isError || (restore.isError && !choosing)) && <p role="alert">{t('deleted.error')}{' '}
      <button className={action} onClick={() => { restore.reset(); void list.refetch(); }}>{t('card.refresh')}</button></p>}
    {restore.isSuccess && <p role="status">{t('deleted.restore')}</p>}
    {list.data?.items.length === 0 && <p className="text-muted-foreground">{t('deleted.empty')}</p>}
    <ul className="divide-y divide-border">
      {list.data?.items.map(row => <li key={row.id} className="py-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64 space-y-1 [overflow-wrap:anywhere]">
          <h2 className="font-medium">{row.title}</h2>
          <p>{row.place ?? t(row.missing ? 'deleted.missing' : 'deleted.root')}</p>
          <p className="text-muted-foreground">
            {[row.person, row.key_name && t('versions.key', { name: row.key_name })].filter(Boolean).join(' · ') || t('versions.unknown')}
            {' · '}<time dateTime={row.deleted_at}>{new Date(row.deleted_at).toLocaleString()}</time>
          </p>
          {row.warning && <p className="bg-[var(--amber-soft)] px-3 py-2">{t('deleted.warning')}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <button disabled={restore.isPending} className="px-3 py-1.5 bg-primary text-primary-foreground disabled:opacity-40"
            onClick={() => {
              if (row.missing) { restore.reset(); setChoosing(row); }
              else restore.mutate({ id: row.id });
            }}>{t(row.missing ? 'deleted.choose' : 'deleted.bring')}</button>
          {admin && <EraseVersions id={row.id} title={row.title} deleted disabled={restore.isPending} onErased={adjustPage} />}
        </div>
      </li>)}
    </ul>
    {(page > 1 || list.data?.more) && <div className="flex items-center justify-center gap-2">
      <button className={action} disabled={page === 1} onClick={() => setPage(page - 1)}>{t('deleted.prev')}</button>
      {page}
      <button className={action} disabled={!list.data?.more} onClick={() => setPage(page + 1)}>{t('deleted.next')}</button>
    </div>}
    {choosing && <MoveCardModal onClose={() => { setChoosing(undefined); restore.reset(); }}
      isLoading={restore.isPending} error={restore.isError ? t('deleted.error') : undefined}
      onConfirm={parent => restore.mutate({ id: choosing.id, parent: parent === 'root' ? null : parent })} />}
  </section>;
}
