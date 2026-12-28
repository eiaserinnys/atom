import { branchAccessSql } from "../../services/access/branch-access.js";
import { writableHomeJoin } from "../../db/queries/cards-to-check.js";
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb } from "../../db/client.js";
import type { Queryable } from "../../db/adapter.js";
import { deserializeBoolean } from "../../db/utils.js";
import { countAdmins, findUserByConfirmedIdentity, lockActiveAdminChanges } from "../../db/queries/users.js";
import { listPermissionBranches, permissionBranchExists, permissionSubjectExists, writeBranchGrant } from "../../db/queries/permissions.js";
import { recordPermission } from "../../services/history/writer.js";
import { applySchema, descriptionSchema } from "../../services/permission-apply/input.js";
import { applyPermissions, previewPermissions } from "../../services/permission-apply/service.js";
import { oidcEnabled } from "../auth-mode.js";
import { requireAdminKey } from "../admin-key-auth.js";
import { closePermissionEventConnections } from "./events.js";

const id = z.string().uuid();
const name = z.string().trim().min(1).max(200);
const scope = z.enum(["all", "branches"]);
const role = z.enum(["admin", "editor", "viewer"]);
const keyScope = z.enum(["read", "write"]);
const active = z.boolean();
const personPatch = z.object({ role: role.optional(), access_scope: scope.optional(), is_active: active.optional() }).strict();
const keyPatch = z.object({ name: name.optional(), scope: keyScope.optional(), access_scope: scope.optional(), is_active: active.optional() }).strict();
const grantSchema = z.object({
  node_id: id,
  subject: z.enum(["user", "key", "group", "everyone"]),
  subject_id: id.optional(),
  level: z.enum(["none", "read", "write"]),
}).strict().refine(grant => grant.subject === "everyone"
  ? grant.subject_id === undefined && grant.level !== "write"
  : grant.subject_id !== undefined);

function fail(statusCode: number, message: string, account?: { id: string; email: string }): never {
  throw Object.assign(new Error(message), { statusCode, account });
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) fail(400, "Invalid request");
  return parsed.data;
}

function routeId(req: FastifyRequest) {
  return parse(z.object({ id }), req.params).id;
}

function groupBy<T>(rows: T[], keyOf: (row: T) => unknown) {
  const groups = new Map<unknown, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function flags(row: Record<string, unknown>) {
  return { ...row, is_active: deserializeBoolean(row.is_active), api_managed: deserializeBoolean(row.api_managed) };
}

const peopleColumns = "id, email, display_name AS name, role, access_scope, is_active, api_managed";
const agentColumns = "id, owner_user_id, agent_id, display_name AS name, scope, access_scope, is_active, api_managed";

async function mutate<T>(req: FastifyRequest, work: (tx: Queryable) => Promise<{
  value: T; detail: Record<string, unknown>; nodeId?: string; disconnect?: Array<string | undefined>;
}>) {
  const db = getDb();
  const result = await db.transaction(async tx => {
    await lockActiveAdminChanges(db, tx);
    const result = await work(tx);
    await recordPermission(tx, req.method + " " + req.routeOptions.url,
      { subject: "admin_key", ...req.adminKey! }, result.nodeId, result.detail);
    return result;
  });
  for (const userId of result.disconnect ?? []) closePermissionEventConnections(userId);
  return result.value;
}

async function groupMembers(db: Queryable, group: string) {
  const { rows } = await db.query<{ user_id: string }>("SELECT user_id FROM group_members WHERE group_id = $1 ORDER BY user_id", [group]);
  return rows.map(row => row.user_id);
}

async function agentSecret() {
  const secret = randomBytes(32).toString("base64url");
  return { secret, hash: await bcrypt.hash(secret, 12) };
}

export const adminRoutes: FastifyPluginAsync = async app => {
  app.addHook("preHandler", requireAdminKey);
  app.setErrorHandler((error: Error & { statusCode?: number; account?: { id: string; email: string } }, req, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      req.log.error(error);
      return reply.code(500).send({ error: "Internal server error" });
    }
    return reply.code(status).send({ error: error.message, ...(error.account && { account: error.account }) });
  });

  const issuer = () => oidcEnabled() ? process.env.OIDC_ISSUER!.trim() : undefined;
  app.post("/permissions/preview", async req =>
    previewPermissions(getDb(), parse(descriptionSchema, req.body), issuer()));
  app.post("/permissions/apply", async (req, reply) => {
    const { fingerprint, ...input } = parse(applySchema, req.body);
    const result = await applyPermissions(getDb(), input, fingerprint, issuer(), (tx, detail) =>
      recordPermission(tx, req.method + " " + req.routeOptions.url, { subject: "admin_key", ...req.adminKey! }, undefined, detail));
    if (result.stale) return reply.code(409).send({ error: "Permission preview is stale", preview: result.preview });
    const narrowedUsers = new Set(result.preview.changes.flatMap(change =>
      change.subject === "user" && change.direction === "loss" && change.id ? [change.id] : []));
    for (const account of result.preview.accounts) {
      if (account.subject === "user" && account.id && (account.is_active === false || account.admin_before)) narrowedUsers.add(account.id);
    }
    if (result.preview.everyone.some(entry => entry.before !== "none" && entry.after === "none")) {
      closePermissionEventConnections();
    } else {
      for (const id of narrowedUsers) closePermissionEventConnections(id);
    }
    return result.preview;
  });

  app.get("/status", async () => ({ version: 1, oidc_issuer: oidcEnabled() ? process.env.OIDC_ISSUER!.trim() : null }));
  app.get("/nodes", async req => {
    const { parent } = parse(z.object({ parent: id.optional() }), req.query);
    return listPermissionBranches(getDb(), parent ?? null);
  });

  app.post("/card-access", async req => {
    const { card_ids } = parse(z.object({ card_ids: z.array(id.toLowerCase()).min(1).max(20) }).strict(), req.body);
    const db = getDb();
    const placeholders = (offset: number) => card_ids.map((_, i) => "$" + (i + offset + 1)).join(",");
    const found = await db.query("SELECT id FROM cards WHERE id IN (" + placeholders(0) + ")", card_ids);
    const existing = new Set(found.rows.map(row => row.id));
    const people = await db.query("SELECT id, role, access_scope FROM users WHERE is_active = TRUE ORDER BY id");
    const identities = await db.query("SELECT user_id, issuer, subject FROM user_identities WHERE confirmed = TRUE ORDER BY issuer, subject");
    const links = groupBy(identities.rows, row => row.user_id);
    type Person = { id: string; identities: { issuer: string; subject: string }[] };
    const cards = card_ids.map(card_id => ({
      card_id, found: existing.has(card_id), readers: [] as Person[], writers: [] as Person[],
    }));
    for (const user of people.rows) {
      const person = {
        id: user.id,
        identities: (links.get(user.id) ?? []).map(({ issuer, subject }) => ({ issuer, subject })),
      };
      const canWrite = user.role !== "viewer";
      if (user.role === "admin" || user.access_scope === "all") {
        for (const card of cards) {
          if (!card.found) continue;
          card.readers.push(person);
          if (canWrite) card.writers.push(person);
        }
        continue;
      }
      const { ctes, values } = branchAccessSql({ subject: "user", id: user.id, accessScope: "branches", canWrite });
      const grants = await db.query(`WITH RECURSIVE ${ctes}
        SELECT c.id, writable.id AS writable_home FROM cards c
        JOIN readable_card_grants readable ON readable.card_id = c.id
        LEFT ${writableHomeJoin}
        WHERE c.id IN (${placeholders(values.length)})`, [...values, ...card_ids]);
      for (const card of cards) {
        const grant = grants.rows.find(row => row.id === card.card_id);
        if (!grant || !card.found) continue;
        card.readers.push(person);
        if (grant.writable_home) card.writers.push(person);
      }
    }
    const common = (field: "readers" | "writers") =>
      cards[0]![field].filter(person => cards.every(card => card[field].includes(person)));
    return { cards, readers: common("readers"), writers: common("writers") };
  });

  app.get("/people", async () => {
    const db = getDb();
    const [people, identities] = await Promise.all([
      db.query(`SELECT ${peopleColumns} FROM users ORDER BY id`),
      db.query("SELECT user_id, issuer, subject, confirmed FROM user_identities ORDER BY issuer, subject"),
    ]);
    const links = groupBy(identities.rows, row => row.user_id);
    return people.rows.map(row => ({
      ...flags(row),
      identities: (links.get(row.id) ?? []).map(({ issuer, subject, confirmed }) => ({
        issuer, subject, confirmed: deserializeBoolean(confirmed),
      })),
    }));
  });

  app.post("/people", async (req, reply) => {
    const input = parse(z.object({
      issuer: z.string().url(), subject: z.string().min(1), email: z.string().trim().email(),
      name, role: role.default("viewer"), access_scope: scope, take_over: z.boolean().optional(),
    }).strict(), req.body);
    const person = await mutate(req, async tx => {
      const linked = await findUserByConfirmedIdentity(tx, input.issuer, input.subject);
      if (linked) fail(409, "Identity already linked", { id: linked.id, email: linked.email });
      const pending = await tx.query<{ id: string; email: string }>(
        `SELECT users.id, email FROM user_identities JOIN users ON users.id = user_id
         WHERE issuer = $1 AND subject = $2`, [input.issuer, input.subject],
      );
      if (pending.rows[0]) fail(409, "Identity has a pending link", pending.rows[0]);
      const matches = await tx.query<{ id: string; email: string }>(
        "SELECT id, email FROM users WHERE LOWER(email) = LOWER($1) ORDER BY id", [input.email],
      );
      const match = matches.rows[0];
      if (match) {
        const identity = await tx.query("SELECT 1 FROM user_identities WHERE user_id = $1", [match.id]);
        if (match.email.toLowerCase() === "owner@local" || identity.rows.length || matches.rows.length > 1 || !input.take_over) {
          fail(409, "Email already belongs to an account", match);
        }
        const { rows } = await tx.query(
          `UPDATE users SET api_managed = TRUE WHERE id = $1 RETURNING ${peopleColumns}`, [match.id],
        );
        await tx.query("INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ($1, $2, $3, TRUE)",
          [input.issuer, input.subject, match.id]);
        return { value: flags(rows[0]!), detail: { id: match.id, take_over: true } };
      }
      const personId = randomUUID();
      const { rows } = await tx.query(
        `INSERT INTO users (id, email, display_name, role, access_scope, api_managed)
         VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING ${peopleColumns}`,
        [personId, input.email, input.name, input.role, input.access_scope],
      );
      await tx.query("INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ($1, $2, $3, TRUE)",
        [input.issuer, input.subject, personId]);
      return { value: flags(rows[0]!), detail: { id: personId, email: input.email, role: input.role, access_scope: input.access_scope } };
    });
    return reply.code(201).send(person);
  });

  app.patch("/people/:id", async req => {
    const personId = routeId(req);
    const input = parse(personPatch, req.body);
    if (!Object.keys(input).length) fail(400, "No changes supplied");
    return mutate(req, async tx => {
      const { rows: [current] } = await tx.query(`SELECT ${peopleColumns} FROM users WHERE id = $1`, [personId]);
      if (!current) fail(404, "Person not found");
      if (String(current.email).toLowerCase() === "owner@local" || !deserializeBoolean(current.api_managed)) fail(403, "Person is managed manually");
      if (current.role === "admin" && deserializeBoolean(current.is_active) &&
          ((input.role && input.role !== "admin") || input.is_active === false) && await countAdmins(tx) <= 1) {
        fail(409, "Cannot remove the last active Admin");
      }
      const { rows } = await tx.query(
        `UPDATE users SET role = COALESCE($1, role), access_scope = COALESCE($2, access_scope),
           is_active = COALESCE($3, is_active) WHERE id = $4 AND api_managed = TRUE RETURNING ${peopleColumns}`,
        [input.role ?? null, input.access_scope ?? null, input.is_active ?? null, personId],
      );
      if (!rows[0]) fail(403, "Person is managed manually");
      return { value: flags(rows[0]), detail: { id: personId, ...input }, disconnect: [personId] };
    });
  });

  app.get("/groups", async () => {
    const db = getDb();
    const [groups, members] = await Promise.all([
      db.query<{ id: string; name: string }>("SELECT id, name FROM groups ORDER BY id"),
      db.query<{ group_id: string; user_id: string }>("SELECT group_id, user_id FROM group_members ORDER BY user_id"),
    ]);
    const byGroup = groupBy(members.rows, row => row.group_id);
    return groups.rows.map(group => ({ ...group, members: (byGroup.get(group.id) ?? []).map(row => row.user_id) }));
  });
  app.post("/groups", async (req, reply) => {
    const input = parse(z.object({ name }).strict(), req.body);
    const value = await mutate(req, async tx => {
      const group = { id: randomUUID(), name: input.name };
      await tx.query("INSERT INTO groups (id, name) VALUES ($1, $2)", [group.id, group.name]);
      return { value: { ...group, members: [] }, detail: group };
    });
    return reply.code(201).send(value);
  });
  app.patch("/groups/:id", async req => {
    const group = routeId(req);
    const input = parse(z.object({ name }).strict(), req.body);
    return mutate(req, async tx => {
      const { rows } = await tx.query("UPDATE groups SET name = $1 WHERE id = $2 RETURNING id, name", [input.name, group]);
      if (!rows[0]) fail(404, "Group not found");
      return { value: { ...rows[0], members: await groupMembers(tx, group) }, detail: { id: group, ...input } };
    });
  });
  app.delete("/groups/:id", async (req, reply) => {
    const group = routeId(req);
    await mutate(req, async tx => {
      const disconnect = await groupMembers(tx, group);
      const manual = await tx.query("SELECT 1 FROM branch_grants WHERE group_id = $1 AND source = 'manual'", [group]);
      if (manual.rows.length) fail(409, "Group has a manual grant");
      const { rows } = await tx.query("DELETE FROM groups WHERE id = $1 RETURNING id", [group]);
      if (!rows.length) fail(404, "Group not found");
      return { value: null, detail: { id: group }, disconnect };
    });
    return reply.code(204).send();
  });
  app.put("/groups/:id/members/:userId", async (req, reply) => {
    const { id: group, userId } = parse(z.object({ id, userId: id }), req.params);
    const { member } = parse(z.object({ member: z.boolean() }).strict(), req.body);
    await mutate(req, async tx => {
      const groupExists = await permissionSubjectExists(tx, "group", group);
      const person = await tx.query("SELECT id FROM users WHERE id = $1", [userId]);
      if (!groupExists || !person.rows.length) fail(404, "Group or person not found");
      if (member) {
        await tx.query("INSERT INTO group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [group, userId]);
      } else {
        await tx.query("DELETE FROM group_members WHERE group_id = $1 AND user_id = $2", [group, userId]);
      }
      return { value: null, detail: { id: group, user_id: userId, member }, disconnect: member ? [] : [userId] };
    });
    return reply.code(204).send();
  });

  app.get("/keys", async () => {
    const { rows } = await getDb().query(`SELECT ${agentColumns} FROM agents ORDER BY id`);
    return rows.map(flags);
  });
  app.post("/keys", async (req, reply) => {
    const input = parse(z.object({ agent_id: name, name, scope: keyScope,
      owner_user_id: id.optional(), access_scope: scope.optional() }).strict(), req.body);
    if (!!input.owner_user_id === !!input.access_scope) fail(400, "Specify exactly one of owner_user_id and access_scope");
    const { secret, hash } = await agentSecret();
    const value = await mutate(req, async tx => {
      if (input.owner_user_id) {
        const owner = await tx.query("SELECT is_active FROM users WHERE id = $1", [input.owner_user_id]);
        if (!owner.rows[0]) fail(404, "Owner not found");
        if (!deserializeBoolean(owner.rows[0].is_active)) fail(409, "Owner is inactive");
      }
      const { rows } = await tx.query(
        `INSERT INTO agents (id, agent_id, display_name, secret_hash, scope, access_scope, api_managed, owner_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7) ON CONFLICT (agent_id) DO NOTHING RETURNING ${agentColumns}`,
        [randomUUID(), input.agent_id, input.name, hash, input.scope, input.access_scope ?? "branches", input.owner_user_id ?? null],
      );
      if (!rows[0]) fail(409, "Agent identifier already in use");
      return { value: { ...flags(rows[0]), secret }, detail: { id: rows[0].id, ...input } };
    });
    return reply.header("Cache-Control", "no-store").code(201).send(value);
  });
  app.patch("/keys/:id", async req => {
    const key = routeId(req);
    const input = parse(keyPatch, req.body);
    if (!Object.keys(input).length) fail(400, "No changes supplied");
    return mutate(req, async tx => {
      if (input.access_scope && (await tx.query("SELECT id FROM agents WHERE id = $1 AND owner_user_id IS NOT NULL", [key])).rows.length) {
        fail(400, "This key inherits its owner's access");
      }
      const { rows } = await tx.query(
        `UPDATE agents SET display_name = COALESCE($1, display_name), scope = COALESCE($2, scope),
           access_scope = COALESCE($3, access_scope), is_active = COALESCE($4, is_active)
         WHERE id = $5 AND api_managed = TRUE RETURNING ${agentColumns}`,
        [input.name ?? null, input.scope ?? null, input.access_scope ?? null, input.is_active ?? null, key],
      );
      if (!rows[0]) fail(403, "Key is unavailable or managed manually");
      return { value: flags(rows[0]), detail: { id: key, ...input } };
    });
  });
  app.post("/keys/:id/reissue", async (req, reply) => {
    const key = routeId(req);
    const { secret, hash } = await agentSecret();
    const value = await mutate(req, async tx => {
      const { rows } = await tx.query(
        `UPDATE agents SET secret_hash = $1 WHERE id = $2 AND api_managed = TRUE RETURNING ${agentColumns}`, [hash, key],
      );
      if (!rows[0]) fail(403, "Key is unavailable or managed manually");
      return { value: { ...flags(rows[0]), secret }, detail: { id: key, credential_rotated: true } };
    });
    return reply.header("Cache-Control", "no-store").send(value);
  });

  app.get("/grants", async () => {
    const { rows } = await getDb().query("SELECT * FROM branch_grants ORDER BY id");
    return rows.map(row => ({ ...row, everyone: deserializeBoolean(row.everyone) }));
  });
  app.put("/grants", async (req, reply) => {
    const grant = parse(grantSchema, req.body);
    await mutate(req, async tx => {
      if (!await permissionBranchExists(tx, grant.node_id) ||
          (grant.subject !== "everyone" && !await permissionSubjectExists(tx, grant.subject, grant.subject_id!))) {
        fail(404, "Branch or subject not found");
      }
      await writeBranchGrant(tx, grant.node_id, grant.subject, grant.subject_id, grant.level, "api");
      return { value: null, detail: grant, nodeId: grant.node_id,
        disconnect: await grantDisconnect(tx, grant.subject, grant.subject_id) };
    });
    return reply.code(204).send();
  });
  app.delete("/grants/:id", async (req, reply) => {
    const grant = routeId(req);
    await mutate(req, async tx => {
      const { rows: [removed] } = await tx.query<{ node_id: string; user_id: string | null; group_id: string | null; everyone: unknown }>(
        "DELETE FROM branch_grants WHERE id = $1 AND source = 'api' RETURNING node_id, user_id, group_id, everyone", [grant],
      );
      if (!removed) fail(404, "API grant not found");
      const disconnect = removed.user_id ? [removed.user_id]
        : removed.group_id ? await groupMembers(tx, removed.group_id) : deserializeBoolean(removed.everyone) ? [undefined] : [];
      return { value: null, detail: { id: grant }, nodeId: removed.node_id, disconnect };
    });
    return reply.code(204).send();
  });
};

async function grantDisconnect(tx: Queryable, subject: string, id: string | undefined) {
  if (subject === "user" || subject === "everyone") return [id];
  if (subject === "group") return groupMembers(tx, id!);
  return [];
}
