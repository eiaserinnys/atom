import type { DatabaseAdapter, Queryable } from "../../db/adapter.js";
import { projectedAccess, type PlacementAccess } from "../access/projected-access.js";
import type { Description } from "./input.js";
import type { Plan } from "./plan.js";
import type { Grant, Key, Person, State } from "./state.js";

const levels = ["none", "read", "write"] as const;
type Identity = { subject: "user" | "key"; id?: string; agent_id?: string; email?: string; issuer?: string; identity_subject?: string };
type AccessChange = Identity & { node_id: string; before: typeof levels[number]; after: typeof levels[number] };
type AccountChange = Identity & { created: boolean; is_active?: boolean; role_before?: Person["role"]; role_after?: Person["role"]; admin_before?: boolean; admin_after?: boolean; takeover: boolean };

const publicCaller = "00000000-0000-0000-0000-000000000000";

function canWrite(row: Person | Key) {
  return "role" in row ? row.role !== "viewer" : row.scope === "write";
}

function appliesTo(row: Grant, subject: "user" | "key", id: string, groups: Set<string>) {
  return (subject === "user" ? row.user_id : row.key_id) === id ||
    (row.group_id !== null && groups.has(row.group_id));
}

function byNode(rows: PlacementAccess[]) {
  const result = new Map<string, { level: number; reasons: string[] }>();
  for (const row of rows) {
    const entry = result.get(row.id);
    if (entry) entry.reasons.push(row.reason);
    else result.set(row.id, { level: row.level, reasons: [row.reason] });
  }
  return result;
}

export async function describeChanges(
  tx: Queryable, backend: DatabaseAdapter["dbType"], state: State, plan: Plan, issuer: string,
) {
  async function access(subject: "user" | "key", row: Person | Key | undefined, grants: Grant[]) {
    if (!row?.is_active) return byNode([]);
    const writable = canWrite(row);
    const admin = "role" in row && row.role === "admin";
    if (admin || row.access_scope === "all") {
      return byNode(state.nodes.map(node => ({ id: node.id, level: writable ? 2 : 1, reason: admin && row.access_scope !== "all" ? "role" : "whole_tree" })));
    }
    return byNode(await projectedAccess(tx, backend, {
      subject, id: row.id, accessScope: row.access_scope, canWrite: writable,
    }, grants));
  }

  const publicAccess = async (grants: Grant[]) => byNode(await projectedAccess(tx, backend, {
    subject: "key", id: publicCaller, accessScope: "branches", canWrite: false,
  }, grants.filter(row => row.everyone)));
  const publicBefore = await publicAccess(state.grants);
  const publicAfter = await publicAccess(plan.grants);
  const everyone = state.nodes.flatMap(node => {
    const before = publicBefore.get(node.id)?.level ?? 0;
    const after = publicAfter.get(node.id)?.level ?? 0;
    return before || after ? [{ node_id: node.id, before: levels[before], after: levels[after] }] : [];
  });
  const changes: (AccessChange & { direction: "loss" | "gain" })[] = [];
  const retained: (AccessChange & { access: typeof levels[number]; api_access_ends: boolean; reasons: string[] })[] = [];
  const shortfalls: (AccessChange & { requested: typeof levels[number]; reason: string })[] = [];
  const accounts: AccountChange[] = [];
  const subjectGrantsBefore = state.grants.filter(row => !(row.source === "api" && row.everyone));
  const api = subjectGrantsBefore.filter(row => row.source === "api");
  const adopted = state.grants.filter(row => plan.adopted.has(row.id));
  const linked = new Set(state.identities.filter(row => row.issuer === issuer && row.confirmed).map(row => row.user_id));
  const beforeById = new Map<string, Person | Key>([...state.people, ...state.keys].map(row => [row.id, row]));

  async function compare(subject: "user" | "key", next: Person | Key, requested?: Description["people"][number] | Description["keys"][number]) {
    const prior = beforeById.get(next.id);
    const identity: Identity = "agent_id" in next ? { subject, id: next.id, agent_id: next.agent_id }
      : { subject, ...(prior && { id: next.id }), email: next.email,
        ...(requested && "subject" in requested && { issuer, identity_subject: requested.subject }) };
    const oldRole = prior && "role" in prior ? prior.role : undefined;
    const newRole = "role" in next ? next.role : undefined;
    const created = !prior;
    const activated = !!prior && prior.is_active !== next.is_active;
    const adminChanged = (oldRole === "admin") !== (newRole === "admin");
    const roleChanged = oldRole !== newRole;
    const takeover = !!prior && plan.links.has(next.id);
    if (created || activated || roleChanged || takeover) accounts.push({
      ...identity, created, ...(activated && { is_active: next.is_active }),
      ...(roleChanged && { role_before: oldRole, role_after: newRole }),
      ...(adminChanged && { admin_before: oldRole === "admin", admin_after: newRole === "admin" }), takeover,
    });
    const groups = new Set(subject === "user" ? state.members.filter(row => row.user_id === next.id).map(row => row.group_id) : []);
    const oldApi = api.filter(row => appliesTo(row, subject, next.id, groups));
    const adoptionAffectsPrincipal = prior?.is_active && adopted.some(row => appliesTo(row, subject, next.id, groups));
    const nextApi = new Map((requested?.grants ?? []).map(grant => [grant.node_id, grant.level]));
    const cutGrant = oldApi.some(grant => grant.level !== "none" && (grant.group_id ||
      levels.indexOf(nextApi.get(grant.node_id) ?? "none") < levels.indexOf(grant.level)));
    const cut = cutGrant || (!!prior?.is_active && !!prior.api_managed &&
      (!next.is_active || (oldRole === "admin" && newRole !== "admin") || (prior.access_scope === "all" && next.access_scope === "branches")));
    if (!requested && !oldApi.length && !activated && !adoptionAffectsPrincipal && !(subject === "user" && next.is_active && linked.has(next.id))) return;

    const ideal = !requested ? undefined : "admin" in requested
      ? { ...next as Person, role: requested.admin ? "admin" : "editor", access_scope: "branches" as const, is_active: true }
      : { ...next as Key, scope: requested.scope, access_scope: requested.access_scope, is_active: true };
    const before = await access(subject, prior, subjectGrantsBefore);
    const after = await access(subject, next, plan.grants);
    const intended = await access(subject, ideal, plan.api);
    for (const node of state.nodes) {
      const old = before.get(node.id)?.level ?? 0;
      const current = after.get(node.id);
      const actual = current?.level ?? 0;
      const desired = intended.get(node.id)?.level ?? 0;
      const publicNow = publicAfter.get(node.id)?.level ?? 0;
      const detail = { ...identity, node_id: node.id, before: levels[old], after: levels[actual] };
      if (old !== actual && !(old === (publicBefore.get(node.id)?.level ?? 0) && actual === publicNow &&
          prior?.is_active && next.is_active &&
          (before.get(node.id)?.reasons.every(reason => reason === "everyone") ?? true) &&
          (current?.reasons.every(reason => reason === "everyone") ?? true))) {
        changes.push({ ...detail, direction: old > actual ? "loss" as const : "gain" as const });
      }
      if (actual > Math.max(desired, publicNow) && current) {
        retained.push({ ...detail, api_access_ends: cut, access: levels[actual],
          reasons: current.reasons.filter(reason => reason !== "everyone").map(reason =>
            reason === "user" || reason === "key" ? "own_grant" : reason) });
      }
      if (actual < desired) {
        let reason = "manual_grant";
        if (!next.is_active) reason = "inactive";
        else if ((!canWrite(next) && desired === 2) ||
          (requested && "admin" in requested && requested.admin && newRole !== "admin")) reason = "role";
        shortfalls.push({ ...detail, requested: levels[desired], reason });
      }
    }
  }

  for (const row of plan.people.values()) await compare("user", row, plan.describedPeople.get(row.id));
  for (const row of plan.keys.values()) await compare("key", row, plan.describedKeys.get(row.id));
  changes.sort((a, b) => Number(b.direction === "loss") - Number(a.direction === "loss"));
  retained.sort((a, b) => Number(b.api_access_ends) - Number(a.api_access_ends));
  return { changes, retained, everyone, shortfalls, accounts, problems: plan.problems };
}
