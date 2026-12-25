import { createHash } from "node:crypto";
import type { DatabaseAdapter, Queryable } from "../../db/adapter.js";
import { countAdmins, lockActiveAdminChanges } from "../../db/queries/users.js";
import { fail, type Description, validateDescription } from "./input.js";
import { planPermissions, type Plan } from "./plan.js";
import { describeChanges } from "./preview.js";
import { readState, type State } from "./state.js";

const applying = new WeakSet<DatabaseAdapter>();

async function prepare(tx: Queryable, backend: DatabaseAdapter["dbType"], input: Description, issuer: string) {
  const state = await readState(tx);
  const canonical = JSON.stringify({ input, state }, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value);
  const fingerprint = createHash("sha256").update(canonical).digest("hex");
  const plan = await planPermissions(tx, state, input, issuer);
  const preview = { ...await describeChanges(tx, backend, state, plan, issuer), fingerprint };
  return { state, plan, preview };
}

export async function previewPermissions(db: DatabaseAdapter, input: Description, issuer: string | undefined) {
  validateDescription(input, issuer);
  return db.transaction(async tx => {
    if (db.dbType === "postgres") await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    return (await prepare(tx, db.dbType, input, issuer!)).preview;
  }, { isolateConnection: true });
}

async function writePlan(tx: Queryable, state: State, plan: Plan) {
  const priorPeople = new Map(state.people.map(row => [row.id, row]));
  const priorKeys = new Map(state.keys.map(row => [row.id, row]));
  for (const row of plan.people.values()) {
    if (row === priorPeople.get(row.id)) continue;
    const values = [row.id, row.name, row.role, row.access_scope, row.is_active, row.api_managed];
    if (priorPeople.has(row.id)) {
      await tx.query(
        "UPDATE users SET display_name = $1, role = $2, access_scope = $3, is_active = $4, api_managed = $5 WHERE id = $6",
        [...values.slice(1), row.id],
      );
    } else {
      await tx.query(
        "INSERT INTO users (id, display_name, role, access_scope, is_active, api_managed, email) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [...values, row.email],
      );
    }
    const link = plan.links.get(row.id);
    if (link) {
      await tx.query("INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ($1, $2, $3, TRUE)",
        [link.issuer, link.subject, row.id]);
    }
  }
  for (const row of plan.keys.values()) {
    if (row === priorKeys.get(row.id)) continue;
    await tx.query("UPDATE agents SET display_name = $1, scope = $2, access_scope = $3, is_active = $4 WHERE id = $5",
      [row.name, row.scope, row.access_scope, row.is_active, row.id]);
  }
  await tx.query("DELETE FROM branch_grants WHERE source = 'api'");
  for (const id of plan.adopted) await tx.query("DELETE FROM branch_grants WHERE id = $1 AND source = 'manual'", [id]);
  for (const row of plan.api) {
    await tx.query(
      "INSERT INTO branch_grants (id, node_id, user_id, key_id, level, source) VALUES ($1, $2, $3, $4, $5, 'api')",
      [row.id, row.node_id, row.user_id, row.key_id, row.level],
    );
  }
}


export async function applyPermissions(
  db: DatabaseAdapter, input: Description, fingerprint: string, issuer: string | undefined,
  record: (tx: Queryable, detail: Record<string, unknown>) => Promise<void>,
) {
  validateDescription(input, issuer);
  if (applying.has(db)) fail(409, "Another permission apply is running");
  applying.add(db);
  try {
    return await db.transaction(async tx => {
      if (db.dbType === "postgres") {
        const { rows } = await tx.query<{ acquired: boolean }>("SELECT pg_try_advisory_xact_lock(725053) AS acquired");
        if (!rows[0]?.acquired) fail(409, "Another permission apply is running");
        await lockActiveAdminChanges(db, tx);
        await tx.query("LOCK TABLE users, agents, user_identities, tree_nodes, groups, group_members, branch_grants IN SHARE ROW EXCLUSIVE MODE");
      }
      const { state, plan, preview } = await prepare(tx, db.dbType, input, issuer!);
      if (preview.fingerprint !== fingerprint) return { stale: true as const, preview };
      if (![...plan.people.values()].some(row => row.is_active && row.role === "admin")) {
        fail(409, "Result must contain an active Admin");
      }
      await writePlan(tx, state, plan);
      if (await countAdmins(tx) === 0) fail(409, "Result must contain an active Admin");
      await record(tx, {
        people: plan.describedPeople.size, keys: plan.describedKeys.size, grants: plan.api.length,
        adopted: plan.adopted.size, skipped: plan.problems.length, access_changes: preview.changes.length,
      });
      return { stale: false as const, preview };
    }, { isolateConnection: true });
  } finally {
    applying.delete(db);
  }
}
