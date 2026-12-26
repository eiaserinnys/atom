import type { DeletionSummary } from "../../services/node-deletion.service.js";

export function deletionResultContent(summary: DeletionSummary, dryRun: boolean) {
  const body = {
    deleted: !dryRun,
    deleted_card_ids: summary.deletedCardIds,
    deleted_node_count: summary.deletedNodeCount,
    deleted_link_count: summary.deletedLinkCount,
    ...(summary.writeBlocked && { write_blocked: true }),
    ...(dryRun ? { dry_run: true } : {}),
  };
  return { content: [{ type: "text" as const, text: JSON.stringify(body) }] };
}

export const DRY_RUN_DESCRIPTION =
  "true = delete nothing and only report what would be deleted (deleted is false, dry_run is true). Default false.";

export const RESTORE_DESCRIPTION =
  "Deleted cards can be brought back for up to 30 days in the dashboard's Deleted cards view, by someone with access, unless an Admin permanently erased them. No MCP tool can do this. A card brought back alone returns without its symlinks and child cards. A symlink deleted without its card can't be brought back.";
