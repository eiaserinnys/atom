import { useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Folder } from 'lucide-react';
import { type TreeNodeData } from '../../api/client';
import { PanelState } from '../PanelState';
import { Spinner } from '../Spinner';
import { useDialogKeyboard } from '../../hooks/useDialogKeyboard';
import { fetchFullStructureTree } from '../../api/treeQueries';
import { structureTreeQueryKey } from '../../query/queryKeys';

interface MoveCardModalProps {
  nodeToMove?: TreeNodeData;
  onConfirm: (targetParentNodeId: string) => void;
  onClose: () => void;
  isLoading?: boolean;
  requestMove?: boolean;
  error?: string;
}

/** nodeToMove와 그 모든 하위 노드 ID를 재귀적으로 수집 */
function collectDescendantIds(node: TreeNodeData, ids: Set<string>): void {
  ids.add(node.id);
  node.children?.forEach(c => collectDescendantIds(c, ids));
}

interface StructureNodeItemProps {
  node: TreeNodeData;
  excludeIds: Set<string>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  depth?: number;
  requestMove?: boolean;
}

function StructureNodeItem({ node, excludeIds, selectedId, onSelect, requestMove, depth = 0 }: StructureNodeItemProps) {
  const isExcluded = excludeIds.has(node.id) || (!requestMove && node.access_level === 'read');
  const isSelected = selectedId === node.id;
  const structureChildren = node.children?.filter(c => c.card.card_type === 'structure') ?? [];

  return (
    <div>
      <button
        disabled={isExcluded}
        onClick={() => !isExcluded && onSelect(node.id)}
        className={`w-full text-left flex items-center gap-1.5 px-2 py-1 rounded-none text-sm transition-colors ${
          isExcluded
            ? 'opacity-40 cursor-not-allowed text-muted-foreground'
            : isSelected
            ? 'bg-brand/10 text-brand'
            : 'hover:bg-muted text-foreground'
        }`}
        style={{ paddingLeft: `${8 + depth * 16}px` }}
      >
        <Folder className="w-3.5 h-3.5 text-[var(--blue)] shrink-0" strokeWidth={1.75} />
        <span className="truncate">{node.card.title}</span>
      </button>
      {structureChildren.length > 0 && (
        <div>
          {structureChildren.map(child => (
            <StructureNodeItem
              key={child.id}
              node={child}
              excludeIds={excludeIds}
              selectedId={selectedId}
              onSelect={onSelect}
              depth={depth + 1}
              requestMove={requestMove}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function MoveCardModal({ nodeToMove, onConfirm, onClose, isLoading = false, requestMove = false, error }: MoveCardModalProps) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // fetchFullStructureTree: structure 노드만 재귀적으로 전체 트리 로드
  // 별도 structure tree query key로 TreeView의 root tree cache를 오염시키지 않음
  const { data: roots, isLoading: treeLoading } = useQuery({
    queryKey: structureTreeQueryKey(),
    queryFn: fetchFullStructureTree,
    staleTime: 30_000,
  });

  // nodeToMove와 모든 하위 노드는 이동 대상으로 선택 불가
  const excludeIds = new Set<string>();
  if (nodeToMove) collectDescendantIds(nodeToMove, excludeIds);

  const structureRoots = roots ?? [];

  const titleId = useId();
  const frameRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogKeyboard({ frameRef, initialFocusRef: cancelRef, onClose, isBusy: isLoading });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/70"
      onClick={(e) => { if (e.target === e.currentTarget && !isLoading) onClose(); }}
    >
      <div
        ref={frameRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-card border border-border rounded-none shadow-card w-full max-w-sm mx-4 p-6 flex flex-col gap-4 max-h-[70vh]"
      >
        <h2 id={titleId} className="text-base font-semibold text-foreground">{!nodeToMove ? t('deleted.choose') : requestMove ? t('move_requests.ask') : t('move_modal.title')}</h2>

        <p className="text-[13px] text-muted-foreground">{!nodeToMove ? t('deleted.missing') : requestMove ? t('move_requests.choose') : t('move_modal.select_hint')}</p>

        <div className="flex-1 overflow-y-auto border border-border rounded-none px-1 py-1 min-h-[120px] flex flex-col">
          {!nodeToMove && <button className={'text-left px-2 py-1 text-sm hover:bg-muted' + (selectedId === 'root' ? ' bg-brand/10 text-brand' : '')}
            onClick={() => setSelectedId('root')}>{t('deleted.root')}</button>}
          {treeLoading && (
            <PanelState><Spinner label={t('common.loading')} /></PanelState>
          )}
          {nodeToMove && !treeLoading && structureRoots.length === 0 && (
            <div className="p-3 text-sm text-muted-foreground">{t('move_modal.empty')}</div>
          )}
          {structureRoots.map(root => (
            <StructureNodeItem
              key={root.id}
              node={root}
              excludeIds={excludeIds}
              selectedId={selectedId}
              onSelect={setSelectedId}
              requestMove={requestMove}
            />
          ))}
        </div>

        {error && <p role="alert" className="text-sm">{error}</p>}
        <div className="flex justify-end gap-2">
          <button
            ref={cancelRef}
            onClick={onClose}
            disabled={isLoading}
            className="px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground rounded-none hover:bg-muted transition-colors"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={() => selectedId && onConfirm(selectedId)}
            disabled={!selectedId || isLoading}
            className="px-3 py-1.5 text-sm bg-primary hover:opacity-90 text-primary-foreground rounded-none transition-colors disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1.5"
          >
            {isLoading && <Spinner size="sm" />}{!nodeToMove ? t('deleted.bring') : requestMove ? t('move_requests.send') : t('move_modal.confirm_btn')}
          </button>
        </div>
      </div>
    </div>
  );
}
