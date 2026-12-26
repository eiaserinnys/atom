import type { Queryable } from "../../db/adapter.js";
import { deserializeBoolean } from "../../db/utils.js";
import type { AccessLevel } from "../access/branch-access.js";

export type Person = {
  id: string; email: string; name: string | null; role: string;
  access_scope: "all" | "branches"; is_active: boolean; api_managed: boolean;
};
export type Key = {
  owner_user_id: string | null;
  id: string; agent_id: string; name: string | null; scope: "read" | "write";
  access_scope: "all" | "branches"; is_active: boolean; api_managed: boolean;
};
export type Grant = {
  id: string; node_id: string; user_id: string | null; key_id: string | null;
  group_id: string | null; everyone: boolean; source: "manual" | "api"; level: AccessLevel;
};

export async function readState(tx: Queryable) {
  const people = await tx.query<Person>("SELECT id, email, display_name AS name, role, access_scope, is_active, api_managed FROM users ORDER BY id");
  const keys = await tx.query<Key>("SELECT id, owner_user_id, agent_id, display_name AS name, scope, access_scope, is_active, api_managed FROM agents ORDER BY id");
  const identities = await tx.query<{ issuer: string; subject: string; user_id: string; confirmed: boolean }>(
      "SELECT issuer, subject, user_id, confirmed FROM user_identities ORDER BY issuer, subject");
  const nodes = await tx.query<{ id: string; parent_node_id: string | null; card_id: string; is_symlink: boolean }>(
      "SELECT id, parent_node_id, card_id, is_symlink FROM tree_nodes ORDER BY id");
  const grants = await tx.query<Grant>("SELECT id, node_id, user_id, key_id, group_id, everyone, source, level FROM branch_grants ORDER BY id");
  const groups = await tx.query("SELECT id, name FROM groups ORDER BY id");
  const members = await tx.query<{ group_id: string; user_id: string }>("SELECT group_id, user_id FROM group_members ORDER BY group_id, user_id");
  const flags = <T extends Person | Key>(row: T) => ({
    ...row, is_active: deserializeBoolean(row.is_active), api_managed: deserializeBoolean(row.api_managed),
  });
  return {
    people: people.rows.map(flags),
    keys: keys.rows.map(flags),
    identities: identities.rows.map(row => ({ ...row, confirmed: deserializeBoolean(row.confirmed) })),
    nodes: nodes.rows.map(row => ({ ...row, is_symlink: deserializeBoolean(row.is_symlink) })),
    grants: grants.rows.map(row => ({ ...row, everyone: deserializeBoolean(row.everyone) })),
    groups: groups.rows,
    members: members.rows,
  };
}
export type State = Awaited<ReturnType<typeof readState>>;
