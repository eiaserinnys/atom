import { createHash, randomUUID } from "node:crypto";
import type { DatabaseAdapter, Queryable } from "../../db/adapter.js";
import type { BranchCaller } from "../access/branch-access.js";

export interface HistoryEvent {
  kind: "change" | "permission" | "sign_in" | "refused" | "read";
  action: string;
  result: "ok" | "denied";
  caller?: Pick<BranchCaller, "subject" | "id" | "keyId"> | { subject: "admin_key"; id: string; name: string };
  nodeId?: string | null;
  cardId?: string;
  occurredAt?: string;
  detail?: Record<string, unknown>;
}

export function historyDays(value = process.env.HISTORY_DAYS): number | undefined {
  if (value === undefined) return undefined;
  const days = Number(value);
  if (!/^\d+$/.test(value) || days < 1 || days > 3650) {
    throw new Error("HISTORY_DAYS must be an integer from 1 to 3650");
  }
  return days;
}

export async function insertHistory(db: Queryable, entries: HistoryEvent[]): Promise<void> {
  if (!entries.length) return;
  const values: unknown[] = [];
  const rows = entries.map(({ occurredAt, kind, action, result, caller, nodeId, cardId, detail }) => {
    const keyId = caller?.subject === "user" ? caller.keyId ?? null : caller?.id ?? null;
    const row = [randomUUID(), occurredAt ?? new Date().toISOString(), kind, action, result,
      caller?.subject === "user" ? caller.id : null, keyId, nodeId ?? null];
    const placeholders = row.map(value => "$" + values.push(value));
    const card = "$" + values.push(cardId ?? null);
    const user = "$" + values.push(caller?.subject === "user" ? caller.id : null);
    const keyName = caller?.subject === "admin_key"
      ? "$" + values.push(caller.name)
      : `(SELECT COALESCE(display_name, agent_id) FROM agents WHERE id = $${values.push(keyId)})`;
    placeholders[7] = `COALESCE(${placeholders[7]}, (SELECT id FROM tree_nodes WHERE card_id = ${card} AND is_symlink = FALSE LIMIT 1))`;
    placeholders.push(`(SELECT COALESCE(display_name, email) FROM users WHERE id = ${user})`,
      keyName);
    placeholders.push("$" + values.push(detail ? JSON.stringify(detail) : null));
    return "(" + placeholders.join(", ") + ")";
  });
  await db.query(
    `INSERT INTO history_entries (id, occurred_at, kind, action, result, user_id, key_id, node_id, user_name, key_name, detail)
     VALUES ${rows.join(", ")}`, values,
  );
}

export async function recordChange(
  tx: Queryable, action: string, caller?: BranchCaller, nodeId?: string | null,
): Promise<void> {
  if (historyDays() === undefined) return;
  await insertHistory(tx, [{ kind: "change", action, caller, nodeId, result: "ok" }]);
}

const READ_WINDOW_MS = 60_000;
const DAY_MS = 86_400_000;
const BATCH_SIZE = 50;

export function createHistoryQueue(db: DatabaseAdapter, days: number, onError: (error: unknown) => void) {
  const pending: HistoryEvent[] = [];
  const reads = new Map<string, number>();
  let writing: Promise<void> | undefined;
  let nextExpiry = 0;

  async function flush(now = Date.now()) {
    if (writing) return writing;
    writing = (async () => {
      for (const [key, seen] of reads) {
        if (now - seen >= READ_WINDOW_MS) reads.delete(key);
      }
      if (pending.length) {
        const batch = pending.slice(0, BATCH_SIZE);
        await insertHistory(db, batch);
        pending.splice(0, batch.length);
      }
      if (now >= nextExpiry) {
        await db.query("DELETE FROM history_entries WHERE occurred_at < $1",
          [new Date(now - days * DAY_MS).toISOString()]);
        nextExpiry = now + DAY_MS;
      }
    })().finally(() => { writing = undefined; });
    return writing;
  }

  const timer = setInterval(() => { void flush().catch(onError); }, 1000);
  timer.unref();
  return {
    enqueue(event: HistoryEvent, inputs?: unknown, now = Date.now()) {
      if (event.kind === "read") {
        const normalized = JSON.stringify(inputs ?? null, (_key, value) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
            : value);
        const inputHash = createHash("sha256").update(normalized).digest("hex");
        const key = JSON.stringify([event.caller?.subject, event.caller?.id, event.caller?.subject === "user" && event.caller.keyId, event.action, event.nodeId, event.cardId, inputHash]);
        const seen = reads.get(key);
        if (seen !== undefined && now - seen < READ_WINDOW_MS) return;
        reads.set(key, now);
      }
      pending.push({ ...event, occurredAt: new Date(now).toISOString() });
    },
    flush,
    async close() {
      clearInterval(timer);
      await writing;
      while (pending.length) await flush();
    },
  };
}

export async function recordPermission(
  tx: Queryable, action: string, caller?: HistoryEvent["caller"], nodeId?: string,
  detail?: HistoryEvent["detail"],
): Promise<void> {
  if (historyDays() === undefined) return;
  await insertHistory(tx, [{ kind: "permission", action, caller, nodeId, detail, result: "ok" }]);
}

export async function permissionMutation<T>(
  db: DatabaseAdapter, action: string, caller: BranchCaller | undefined,
  mutate: (tx: Queryable) => Promise<T>,
  detail: (result: NonNullable<T>) => Record<string, unknown>,
): Promise<T> {
  if (historyDays() === undefined) return mutate(db);
  return db.transaction(async tx => {
    const result = await mutate(tx);
    if (result != null) await recordPermission(tx, action, caller, undefined, detail(result));
    return result;
  });
}
