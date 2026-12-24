import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { decideMove, getMoveRequests, moveRequestsKey } from '../api/moveRequests';
import { PanelState } from '../components/PanelState';
import { Spinner } from '../components/Spinner';

export function MoveRequestsPage() {
  const queryClient = useQueryClient();
  const moves = useQuery({ queryKey: moveRequestsKey, queryFn: getMoveRequests });
  const decision = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'approve' | 'reject' | 'cancel' }) => decideMove(id, action),
    onSuccess: () => queryClient.invalidateQueries(),
  });

  return (
    <section className="h-full overflow-auto mx-auto max-w-3xl p-6">
      <h1 className="text-base font-semibold">Move requests</h1>
      {moves.isPending && <PanelState><Spinner label="Loading move requests" /></PanelState>}
      {moves.isError && <button className="text-sm" onClick={() => void moves.refetch()}>Could not load requests. Retry</button>}
      {moves.data?.requests.length === 0 && <p className="text-sm text-muted-foreground mt-4">No move requests.</p>}
      {decision.isError && <p role="alert" className="text-sm mt-4">{decision.error.message}</p>}
      {decision.data?.reason && <p role="status" className="text-sm mt-4">{decision.data.reason}</p>}
      <ul className="divide-y divide-border">
        {moves.data?.requests.map(move => (
          <li key={move.id} className="py-4 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-1 break-words">
              <h2 className="text-sm font-medium">{move.source_title ?? 'Card unavailable'}</h2>
              <p className="text-sm">From {move.source_parent_title ?? 'Original location'} to {move.destination_title ?? 'Destination unavailable'}</p>
              <p className="text-sm text-muted-foreground">{move.reason ?? (move.status === 'pending' ? 'Access will follow the destination.' : move.status)}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              {move.can_decide && (
                <>
                  <button className="px-3 py-1.5 text-sm bg-primary text-primary-foreground disabled:opacity-40" disabled={decision.isPending} onClick={() => decision.mutate({ id: move.id, action: 'approve' })}>Approve</button>
                  <button className="px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-40" disabled={decision.isPending} onClick={() => decision.mutate({ id: move.id, action: 'reject' })}>Reject</button>
                </>
              )}
              {move.can_cancel && <button className="px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-40" disabled={decision.isPending} onClick={() => decision.mutate({ id: move.id, action: 'cancel' })}>Cancel request</button>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
