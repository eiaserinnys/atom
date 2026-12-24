import { request } from './request';

interface MoveRequest {
  id: string;
  node_id: string | null;
  requester_label: string | null;
  source_path: string[];
  source_title: string | null;
  source_parent_title: string | null;
  destination_title: string | null;
  status: string;
  reason: string | null;
  can_cancel: boolean;
  can_decide: boolean;
}

export const moveRequestsKey = ['move-requests'] as const;

export function getMoveRequests() {
  return request<{ enabled: boolean; requests: MoveRequest[] }>('/move-requests');
}

export function askToMove(nodeId: string, destinationId: string) {
  return request('/move-requests', {
    method: 'POST',
    body: JSON.stringify({ node_id: nodeId, destination_node_id: destinationId }),
  });
}

export function decideMove(id: string, action: 'approve' | 'reject' | 'cancel') {
  return request<MoveRequest>(`/move-requests/${id}/${action}`, { method: 'POST' });
}
