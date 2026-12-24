import { useState, useEffect, useCallback, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  DndContext,
  DragOverlay,
} from '@dnd-kit/core';
import { FileText, Folder, LogOut, Plus } from 'lucide-react';
import { api, type TreeNodeData } from '../../api/client';
import { fetchRootsWithChildren } from '../../api/treeQueries';
import { askToMove, moveRequestsKey } from '../../api/moveRequests';
import { PanelState } from '../PanelState';
import { Spinner } from '../Spinner';
import { ConfigActionButton } from '../Config/ConfigFields';
import { TreeNode } from './TreeNode';
import { TreeDndContext } from './TreeDndContext';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu/ContextMenu';
import { CardFormModal } from '../CardFormModal/CardFormModal';
import { DeleteConfirmModal } from '../DeleteConfirmModal/DeleteConfirmModal';
import { useDeletePreview } from './useDeletePreview';
import { MoveCardModal } from '../MoveCardModal/MoveCardModal';
import { buildAppendMovePayload } from '../../utils/treeMoveIntent';
import { useTreeDragAndDrop } from './useTreeDragAndDrop';
import { useTreeMutations } from './useTreeMutations';
import type { MotionNode } from '../SearchMotionView/types';
import { resolveNodePath } from './useInitialNodePathRestore';
import { focusMovedRow, focusParentRow, focusRowOrList } from './treeFocusReturn';
import { useInitialNodePathRestore } from './useInitialNodePathRestore';
import { rootTreeQueryKey } from '../../query/queryKeys';
import { VersionConflictError, describeApiError } from '../../api/apiError';
import {
  buildContextMenuActionDescriptors,
  buildModalConfirmAction,
  type TreeContextMenuAction,
  type TreeModalState,
} from './treeViewActions';

interface TreeViewProps {
  selectedNodeId: string | null;
  onSelect: (nodeId: string | null) => void;
  initialSelectedNodeId?: string;
  searchResults?: MotionNode[];
  showLogout?: boolean;
  revealRequest?: number;
  canCreateRoot?: boolean;
  moveRequestsEnabled?: boolean;
}

interface ContextMenuState {
  x: number;
  y: number;
  node: TreeNodeData;
}

export function TreeView({ selectedNodeId, onSelect, initialSelectedNodeId, searchResults = [], showLogout = true, revealRequest, canCreateRoot = true, moveRequestsEnabled = false }: TreeViewProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const askMutation = useMutation({
    mutationFn: ({ nodeId, destinationId }: { nodeId: string; destinationId: string }) => askToMove(nodeId, destinationId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: moveRequestsKey }),
  });
  const { data: roots, isLoading, error } = useQuery({
    queryKey: rootTreeQueryKey(),
    queryFn: fetchRootsWithChildren,
    refetchOnWindowFocus: false,
  });

  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(new Set());
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [modal, setModal] = useState<TreeModalState>({ type: 'none' });
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deletePreview = useDeletePreview(modal.type === 'delete' ? modal.node : null);
  const previousRootIds = useRef<Set<string>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const openerRowRef = useRef<HTMLElement | null>(null);
  const stopWaitingForMove = useRef<() => void>(() => {});
  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- Keep the callback identity stable for mutation hooks.
  const closeModal = useCallback(() => setModal({ type: 'none' }), []);

  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- Keep the tree node toggle handler stable across renders.
  const toggleExpand = useCallback((nodeId: string) => {
    setExpandedNodes(prev => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, []);

  useEffect(() => {
    if (roots === undefined) return;

    const previousIds = previousRootIds.current;
    const newRootIds = roots
      .filter(root => !previousIds.has(root.id))
      .map(root => root.id);
    previousRootIds.current = new Set(roots.map(root => root.id));

    if (newRootIds.length === 0) return;

    // Preserve legacy auto-expand for roots when they first appear.
    setExpandedNodes(prev => {
      const idsToExpand = newRootIds.filter(id => !prev.has(id));
      if (idsToExpand.length === 0) return prev;

      const next = new Set(prev);
      idsToExpand.forEach(id => next.add(id));
      return next;
    });
  }, [roots]);

  useInitialNodePathRestore({
    initialSelectedNodeId,
    roots,
    getNode: api.getNode,
    setExpandedNodes,
    onSelect,
  });

  useEffect(() => {
    if (!selectedNodeId) return;
    let cancelled = false;
    void resolveNodePath(api.getNode, selectedNodeId).then(path => {
      if (cancelled || !path.length) return;
      setExpandedNodes(previous => new Set([...previous, ...path.slice(0, -1)]));
      requestAnimationFrame(() => document.querySelector(`[data-testid="tree-node-${selectedNodeId}"]`)?.scrollIntoView?.({ block: 'nearest' }));
    });
    return () => { cancelled = true; };
  }, [selectedNodeId, revealRequest]);
  const searchRanks = Object.fromEntries(searchResults.filter(n => n.selected && n.nodeId).map(n => [n.nodeId!, n.rank]));

  const {
    editMutation,
    deleteMutation,
    moveMutation,
    createCard,
    editCard,
    deleteNode,
    moveNode,
    isFormMutating,
  } = useTreeMutations({
    selectedNodeId,
    onSelect,
    setExpandedNodes,
    closeModal,
    setDeleteError,
  });
  const { reset: resetEditMutation } = editMutation;

  const treeDrag = useTreeDragAndDrop({ roots, onMove: moveNode });

  // 컨텍스트 메뉴 핸들러
  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- Keep the tree node context-menu handler stable across renders.
  const handleContextMenu = useCallback((x: number, y: number, node: TreeNodeData, row: HTMLElement) => {
    openerRowRef.current = row;
    if ((moveRequestsEnabled && !node.is_symlink) || buildContextMenuActionDescriptors(node).length > 0) setContextMenu({ x, y, node });
  }, [moveRequestsEnabled]);

  useEffect(() => () => stopWaitingForMove.current(), []);

  function closeDialogToOpener() {
    closeModal();
    focusRowOrList(listRef.current!, openerRowRef.current);
  }

  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- Keep this action callback memoized with resetEditMutation.
  const handleContextMenuAction = useCallback((action: TreeContextMenuAction) => {
    if (action.type === 'create-child') {
      setModal({ type: 'create-child', cardType: action.cardType, parentNode: action.parentNode });
    } else if (action.type === 'move') {
      setModal({ type: 'move', node: action.node });
    } else if (action.type === 'edit') {
      resetEditMutation();
      setModal({ type: 'edit', node: action.node });
    } else if (action.type === 'delete') {
      setModal({ type: 'delete', node: action.node });
    }
  }, [resetEditMutation]);

  const buildContextMenuItems = useCallback((node: TreeNodeData): ContextMenuItem[] =>
    buildContextMenuActionDescriptors(node).map((descriptor) => ({
      label: t(descriptor.labelKey),
      onClick: () => handleContextMenuAction(descriptor.action),
      danger: descriptor.danger,
    })), [handleContextMenuAction, t]);

  // 모달 확인 핸들러
  function handleModalConfirm(title: string, content: string) {
    const action = buildModalConfirmAction(modal, title, content);
    if (action.type === 'create-card') {
      createCard(action.vars);
    } else if (action.type === 'edit-card') {
      editCard(action.vars);
    }
  }

  return (
    <DndContext
      sensors={treeDrag.sensors}
      onDragStart={treeDrag.handleDragStart}
      onDragMove={treeDrag.handleDragMove}
      onDragOver={treeDrag.handleDragOver}
      onDragEnd={treeDrag.handleDragEnd}
      onDragCancel={treeDrag.handleDragCancel}
    >
      <TreeDndContext.Provider value={treeDrag.dndState}>
        <div className="h-full flex flex-col bg-background">
          {/* 헤더 */}
          <div className="h-10 max-md:h-12 px-4 flex items-center border-b border-border bg-card shrink-0">
            <div className="flex items-center gap-1 -ml-1.5 max-md:-ml-2.5 min-w-0 overflow-hidden whitespace-nowrap">
              <button
                disabled={!canCreateRoot}
                onClick={() => setModal({ type: 'create-root', cardType: 'structure' })}
                className="flex items-center gap-0.5 max-md:gap-1 px-1.5 py-1 max-md:px-2.5 max-md:py-1.5 min-h-[26px] max-md:min-h-[34px] text-[13px] text-muted-foreground enabled:hover:text-foreground enabled:hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed rounded-none transition-colors"
                title={t('tree.create_root_structure')}
              >
                <Plus className="w-3 h-3" />
                <span>{t('tree.add_structure')}</span>
              </button>
              <button
                disabled={!canCreateRoot}
                onClick={() => setModal({ type: 'create-root', cardType: 'knowledge' })}
                className="flex items-center gap-0.5 max-md:gap-1 px-1.5 py-1 max-md:px-2.5 max-md:py-1.5 min-h-[26px] max-md:min-h-[34px] text-[13px] text-muted-foreground enabled:hover:text-foreground enabled:hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed rounded-none transition-colors"
                title={t('tree.create_root_knowledge')}
              >
                <Plus className="w-3 h-3" />
                <span>{t('tree.add_knowledge')}</span>
              </button>
            </div>
          </div>

          {/* 트리 본문 */}
          <div ref={listRef} tabIndex={-1} data-testid="tree-list" className="flex-1 overflow-y-auto py-1">
            {isLoading ? (
              <PanelState><Spinner label={t('common.loading')} /></PanelState>
            ) : error ? (
              <PanelState><p className="text-sm text-node-error">{t('common.error')}: {describeApiError(error, t)}</p></PanelState>
            ) : !roots || roots.length === 0 ? (
              <PanelState>
                {canCreateRoot && <ConfigActionButton onClick={() => setModal({ type: 'create-root', cardType: 'knowledge' })}>
                  <span className="inline-flex items-center gap-1.5"><Plus className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />{t('cardform.new_knowledge')}</span>
                </ConfigActionButton>}
              </PanelState>
            ) : (
              roots.map((root) => (
                <TreeNode
                  key={root.id}
                  node={root}
                  searchRanks={searchRanks}
              selectedNodeId={selectedNodeId}
                  onSelect={onSelect}
                  isExpanded={expandedNodes.has(root.id)}
                  expandedNodes={expandedNodes}
                  onToggle={toggleExpand}
                  onContextMenu={handleContextMenu}
                />
              ))
            )}
          </div>

          {showLogout && (
            <div className="shrink-0 border-t border-border px-2 py-2">
              <button
                onClick={() => api.logout().then(() => { window.location.href = '/'; })}
                className="flex items-center gap-2 w-full px-3 py-2 max-md:py-2.5 min-h-[36px] max-md:min-h-[42px] text-[13px] text-muted-foreground rounded-none hover:bg-muted hover:text-foreground transition-colors cursor-pointer"
                title={t('app.logout')}
              >
                <LogOut className="w-3.5 h-3.5" />
                {t('app.logout')}
              </button>
            </div>
          )}

          {/* 컨텍스트 메뉴 */}
          {contextMenu && (
            <ContextMenu
              x={contextMenu.x}
              y={contextMenu.y}
              items={[
                ...buildContextMenuItems(contextMenu.node),
                ...(moveRequestsEnabled && !contextMenu.node.is_symlink ? [{ label: t('move_requests.ask'), onClick: () => {
                  askMutation.reset();
                  setModal({ type: 'move', node: contextMenu.node, requestMove: true });
                } }] : []),
              ]}
              onClose={() => setContextMenu(null)}
            />
          )}

          {/* 카드 생성/수정 모달 */}
          {(modal.type === 'create-root' || modal.type === 'create-child' || modal.type === 'edit') && (
            <CardFormModal
              mode={modal.type === 'edit' ? 'edit' : 'create'}
              cardType={modal.type !== 'edit' ? modal.cardType : undefined}
              initialTitle={modal.type === 'edit' ? modal.node.card.title : ''}
              initialContent={modal.type === 'edit' ? (modal.node.card.content ?? '') : ''}
              onConfirm={handleModalConfirm}
              onClose={closeModal}
              isLoading={isFormMutating}
              errorMessage={modal.type === 'edit' && editMutation.isError
                ? editMutation.error instanceof VersionConflictError
                  ? t('card.unsaved_changes')
                  : `${t('card.save_failed')}: ${describeApiError(editMutation.error, t)}`
                : undefined}
            />
          )}

          {/* 카드 이동 모달 */}
          {modal.type === 'move' && (
            <MoveCardModal
              nodeToMove={modal.node}
              requestMove={modal.requestMove}
              error={modal.requestMove && askMutation.isError ? describeApiError(askMutation.error, t) : undefined}
              onConfirm={(targetParentNodeId) => {
                if (modal.requestMove) {
                  askMutation.mutate({ nodeId: modal.node.id, destinationId: targetParentNodeId }, { onSuccess: closeDialogToOpener });
                  return;
                }
                moveNode(
                  buildAppendMovePayload(modal.node.id, targetParentNodeId),
                  {
                    onSuccess: () => {
                      closeModal();
                      stopWaitingForMove.current();
                      stopWaitingForMove.current = focusMovedRow(listRef.current!, modal.node.id, openerRowRef.current);
                    },
                  }
                );
              }}
              onClose={closeDialogToOpener}
              isLoading={modal.requestMove ? askMutation.isPending : moveMutation.isPending}
            />
          )}

          {/* 삭제 확인 모달 */}
          {modal.type === 'delete' && (
            <DeleteConfirmModal
              title={modal.node.card.title}
              isSymlink={modal.node.is_symlink}
              preview={deletePreview}
              onConfirm={() => deleteNode(modal.node.id, {
                onSuccess: () => focusParentRow(listRef.current!, modal.node.parent_node_id),
              })}
              onClose={() => { closeDialogToOpener(); setDeleteError(null); }}
              isLoading={deleteMutation.isPending}
              errorMessage={deleteError ?? undefined}
            />
          )}
        </div>
      </TreeDndContext.Provider>

      {/* 드래그 오버레이 (드래그 중 유령 표시) */}
      <DragOverlay>
        {treeDrag.activeDragNode ? (
          <div className="flex items-center gap-1 px-3 py-0.5 bg-card border border-border rounded-none shadow-card text-sm text-foreground opacity-90 pointer-events-none">
            {treeDrag.activeDragNode.card.card_type === 'structure'
              ? <Folder className="w-3.5 h-3.5 text-[var(--blue)] shrink-0" strokeWidth={1.75} />
              : <FileText className="w-3.5 h-3.5 text-brand shrink-0" strokeWidth={1.75} />}
            <span className="overflow-hidden text-ellipsis whitespace-nowrap max-w-[200px]">
              {treeDrag.activeDragNode.card.title}
            </span>
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
