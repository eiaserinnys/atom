import type { DatabaseAdapter } from "../../db/adapter.js";

const day = 86_400_000;

export function revisionCutoff(now: Date): string {
  return new Date(now.getTime() - 30 * day).toISOString();
}

export async function expireRevisions(db: DatabaseAdapter, now: Date) {
  const cutoff = revisionCutoff(now);
  await db.transaction(async tx => {
    await tx.query("DELETE FROM card_revisions WHERE created_at < $1", [cutoff]);
    await tx.query("DELETE FROM deleted_nodes WHERE deleted_at < $1", [cutoff]);
  });
}

export function startRevisionExpiry(db: DatabaseAdapter) {
  let active: Promise<void> | undefined;
  const run = () => {
    active ??= expireRevisions(db, new Date())
      .catch(error => console.error("Card revision expiry failed", error))
      .finally(() => { active = undefined; });
  };
  run();
  const timer = setInterval(run, day);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await active;
  };
}
