import { randomUUID } from "node:crypto";
import type { Queryable } from "../../db/adapter.js";
import { findUserByConfirmedIdentity } from "../../db/queries/users.js";
import { fail, localOwnerEmail, type Description } from "./input.js";
import type { Grant, Key, Person, State } from "./state.js";

export async function planPermissions(tx: Queryable, state: State, input: Description, issuer: string) {
  const people = new Map(state.people.map(row => [row.id, row]));
  const keys = new Map(state.keys.map(row => [row.id, row]));
  const describedPeople = new Map<string, Description["people"][number]>();
  const describedKeys = new Map<string, Description["keys"][number]>();
  const links = new Map<string, Description["people"][number]>();
  const problems: Record<string, unknown>[] = [];
  const nodes = new Set(state.nodes.filter(node => !node.is_symlink).map(node => node.id));
  const originalGrants = new Map(state.grants.map(row => [row.id, row]));
  const adopted = new Set<string>();

  for (const row of input.adopt) {
    const grant = originalGrants.get(row.id);
    const subjectId = grant && (grant.user_id ?? grant.key_id ?? grant.group_id);
    const subject = grant?.everyone ? "everyone" : grant?.user_id ? "user" : grant?.key_id ? "key" : "group";
    if (grant?.source === "manual" && grant.node_id === row.node_id && grant.level === row.level &&
        subject === row.subject && subjectId === (row.subject_id ?? null)) {
      adopted.add(row.id);
    } else {
      problems.push({ problem: "adopted_grant_changed", ...row });
    }
  }

  const api: Grant[] = [];
  function addGrants(subject: "user" | "key", id: string, label: string, grants: Description["keys"][number]["grants"]) {
    for (const grant of grants) {
      if (!nodes.has(grant.node_id)) {
        problems.push({ problem: "node_not_found", subject, principal: label, ...grant });
        continue;
      }
      api.push({ ...grant, id: randomUUID(), source: "api", everyone: false,
        user_id: subject === "user" ? id : null, key_id: subject === "key" ? id : null, group_id: null });
    }
  }

  for (const row of input.people) {
    const linked = await findUserByConfirmedIdentity(tx, issuer, row.subject);
    if (row.email === localOwnerEmail || linked?.email.toLowerCase() === localOwnerEmail) {
      problems.push({ problem: "reserved_owner_email", email: row.email, subject: row.subject });
      continue;
    }
    const pending = state.identities.find(link => link.issuer === issuer && link.subject === row.subject);
    if (!linked && pending) {
      problems.push({ problem: "pending_identity", subject: row.subject, account_id: pending.user_id });
      continue;
    }

    const matches = linked ? [] : state.people.filter(person => person.email.toLowerCase() === row.email.toLowerCase());
    const current = linked ? people.get(linked.id) : matches[0];
    if (!linked && current) {
      const canTakeOver = matches.length === 1 && current.email.toLowerCase() !== localOwnerEmail &&
        !state.identities.some(link => link.user_id === current.id);
      if (!row.take_over || !canTakeOver) {
        problems.push({ problem: "email_in_use", email: row.email, subject: row.subject, account_id: current.id,
          ...(canTakeOver && { can_take_over: true }) });
        continue;
      }
    }

    const id = current?.id ?? randomUUID();
    if (describedPeople.has(id)) fail(400, "Multiple entries refer to the same person");
    const role = row.admin ? "admin" : "editor";
    const desired: Person = { id, email: current?.email ?? row.email, name: row.name, role,
      is_active: true, api_managed: true, access_scope: "branches" };
    const next = !linked || current?.api_managed ? desired : current!;
    people.set(id, next);
    describedPeople.set(id, row);
    if (!linked) links.set(id, row);
    addGrants("user", id, row.subject, row.grants);
  }

  for (const row of input.keys) {
    const current = state.keys.find(key => key.agent_id === row.agent_id);
    if (current?.owner_user_id) fail(400, "Owner-bound keys inherit access and cannot appear in keys[]");
    if (!current?.api_managed) {
      problems.push({ problem: current ? "key_managed_manually" : "key_not_found", agent_id: row.agent_id });
      continue;
    }
    keys.set(current.id, { ...current, name: row.name, scope: row.scope, access_scope: row.access_scope, is_active: true });
    describedKeys.set(current.id, row);
    addGrants("key", current.id, row.agent_id, row.grants);
  }

  for (const [id, row] of people) {
    if (row.api_managed && !describedPeople.has(id)) people.set(id, { ...row, is_active: false });
  }
  for (const [id, row] of keys) {
    if (!row.owner_user_id && row.api_managed && !describedKeys.has(id)) keys.set(id, { ...row, is_active: false, access_scope: "branches" });
  }

  return { people, keys, describedPeople, describedKeys, links, adopted, api, problems,
    grants: [...state.grants.filter(row => row.source === "manual" && !adopted.has(row.id)), ...api] };
}

export type Plan = Awaited<ReturnType<typeof planPermissions>>;
