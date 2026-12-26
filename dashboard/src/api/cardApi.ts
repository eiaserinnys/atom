import { request } from './request';
import type { CardData } from './types';

interface UpdateCardResponse {
  card: CardData;
  conflict: false;
}

export const cardApi = {
  getCard(cardId: string): Promise<CardData> {
    return request(`/cards/${cardId}`);
  },

  checkCard(id: string, state: 'checked' | 'disputed', expected_version: number) {
    return request<CardData>('/cards/' + id + '/check', {
      method: 'POST', body: JSON.stringify({ state, expected_version }),
    });
  },

  async updateCard(cardId: string, data: { edit_reason?: string; title?: string; content?: string; expected_version?: number }): Promise<CardData> {
    const result = await request<UpdateCardResponse>(`/cards/${cardId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
    return result.card;
  },

  createCard(data: {
    card_type: 'structure' | 'knowledge';
    title: string;
    content?: string;
    parent_node_id?: string | null;
    position?: number;
  }): Promise<CardData & { node_id: string }> {
    return request('/cards', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },
};

export type Writer = { person: string | null; key_name: string | null };
export type VersionEntry = Writer & {
  id: string; version: number; kind: 'create' | 'edit' | 'move' | 'delete' | 'restore' | 'erase'; created_at: string;
  edit_reason?: string | null;
  restored: boolean; reverted_to_version: number | null;
  from?: string | null; to?: string | null; canMoveBack?: boolean;
};
type Snapshot = Pick<CardData, 'version' | 'title' | 'content' | 'tags' | 'references'>;
export interface Comparison {
  before: Snapshot; after: Snapshot;
  changed: ('title' | 'content' | 'tags' | 'references')[];
  lines: { value: string; added?: boolean; removed?: boolean }[] | null;
  tooLarge: boolean;
}
export const versionsApi = {
  list: (id: string) => request<{ items: VersionEntry[]; editor: Writer; checker?: Writer; hidden: boolean; canErase?: boolean }>(`/cards/${id}/versions`),
  compare: (id: string, left: number, right: number) =>
    request<Comparison>(`/cards/${id}/versions/${left}/compare/${right}`),
  restore: (id: string, version: number, expected_version: number) =>
    request(`/cards/${id}/versions/${version}/restore`, { method: 'POST', body: JSON.stringify({ expected_version }) }),
  moveBack: (id: string, entry: string) =>
    request(`/cards/${id}/versions/${entry}/move-back`, { method: 'POST' }),
};

export type DeletedCard = Writer & {
  branch?: {
    confirmation: object;
    cards: { id: string; parent: string | null; title: string | null; warning: boolean;
      missing: boolean; live: boolean; restore: boolean; single: boolean }[];
  };
  id: string; title: string; deleted_at: string; place: string | null; missing: boolean; warning: boolean;
};

export const deletedApi = {
  list: (title: string, page: number) => request<{ items: DeletedCard[]; more: boolean }>(
    `/cards/deleted?title=${encodeURIComponent(title)}&page=${page}`),
  bringBack: (id: string, parent_node_id?: string | null, branch?: object) =>
    request<{ restored: number; links_omitted: boolean }>(`/cards/${id}/restore`, { method: 'POST', body: JSON.stringify({ parent_node_id, branch }) }),
  erase: (id: string, deleted: boolean) =>
    request(`/cards/${id}/versions/erase`, { method: 'POST', body: JSON.stringify({ confirm: true, deleted }) }),
};
