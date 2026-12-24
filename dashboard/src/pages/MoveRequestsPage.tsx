import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { decideMove, getMoveRequests, moveRequestsKey } from '../api/moveRequests';
import { describeApiError } from '../api/apiError';
import { useTranslation } from 'react-i18next';
import { PanelState } from '../components/PanelState';
import { Spinner } from '../components/Spinner';

const reasonKeys: Record<string, string> = {
  'The destination no longer exists': 'destination_deleted',
  'The card home no longer exists': 'source_deleted',
  'The requested branch changed': 'branch_changed',
  'The destination is now inside the requested branch': 'destination_inside_branch',
  'The branch creator rule no longer holds': 'creator_changed',
};

export function MoveRequestsPage({ onOpenCard }: { onOpenCard: (nodeId: string) => void }) {
  const { t } = useTranslation();
  const reasonLabel = (reason: string) => t(`move_requests.reasons.${reasonKeys[reason] ?? 'unknown'}`);
  const queryClient = useQueryClient();
  const moves = useQuery({ queryKey: moveRequestsKey, queryFn: getMoveRequests });
  const decision = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'approve' | 'reject' | 'cancel' }) => decideMove(id, action),
    onSuccess: () => queryClient.invalidateQueries(),
  });

  return (
    <section className="h-full overflow-auto mx-auto max-w-3xl p-6">
      <h1 className="text-base font-semibold">{t('move_requests.title')}</h1>
      {moves.isPending && <PanelState><Spinner label={t('move_requests.loading')} /></PanelState>}
      {moves.isError && <button className="text-sm" onClick={() => void moves.refetch()}>{t('move_requests.retry')}</button>}
      {moves.data?.requests.length === 0 && <p className="text-sm text-muted-foreground mt-4">{t('move_requests.empty')}</p>}
      {decision.isError && <p role="alert" className="text-sm mt-4">{describeApiError(decision.error, t)}</p>}
      {decision.data?.reason && <p role="status" className="text-sm mt-4">{reasonLabel(decision.data.reason)}</p>}
      <ul className="divide-y divide-border">
        {moves.data?.requests.map(move => (
          <li key={move.id} className="py-4 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-1 break-words">
              <h2 className="text-sm font-medium">{move.node_id ? (
                <a className="underline" href={`#${move.node_id}`} onClick={event => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  if (move.node_id) onOpenCard(move.node_id);
                }}>{move.source_path.join(' / ')}</a>
              ) : move.source_title ?? t('move_requests.source_unavailable')}</h2>
              <p className="text-sm">{t('move_requests.route', {
                from: move.source_parent_title ?? t('move_requests.original'),
                to: move.destination_title ?? t('move_requests.destination_unavailable'),
              })}</p>
              {move.requester_label && <p className="text-sm">{t('move_requests.requester', { name: move.requester_label })}</p>}
              <p className="text-sm text-muted-foreground">{t(`move_requests.status.${move.status}`)}</p>
              {move.reason && <p className="text-sm text-muted-foreground">{reasonLabel(move.reason)}</p>}
              {move.can_decide && <p className="text-sm text-muted-foreground">{t('move_requests.access_hint')}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              {move.can_decide && (
                <>
                  <button className="px-3 py-1.5 text-sm bg-primary text-primary-foreground disabled:opacity-40" disabled={decision.isPending} onClick={() => decision.mutate({ id: move.id, action: 'approve' })}>{t('move_requests.approve')}</button>
                  <button className="px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-40" disabled={decision.isPending} onClick={() => decision.mutate({ id: move.id, action: 'reject' })}>{t('move_requests.reject')}</button>
                </>
              )}
              {move.can_cancel && <button className="px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-40" disabled={decision.isPending} onClick={() => decision.mutate({ id: move.id, action: 'cancel' })}>{t('move_requests.cancel')}</button>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
