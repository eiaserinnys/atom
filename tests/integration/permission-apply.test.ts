import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { agentCaller, agentKeyVerifier } from "../../src/api/agent-key-auth.js";
import { registerHistory } from "../../src/api/history.js";
import { adminRoutes } from "../../src/api/routes/admin.js";
import { assertRouteAccessRule } from "../../src/api/route-access.js";
import { setDb } from "../../src/db/client.js";
import { createAdminKey } from "../../src/db/queries/admin-keys.js";
import { writeBranchGrant } from "../../src/db/queries/permissions.js";
import { ensurePasswordAdminUser, insertUser } from "../../src/db/queries/users.js";
import { nodeAccessLevel } from "../../src/services/access/branch-access.js";
import { createCard } from "../../src/services/card.service.js";
import { applyPermissions } from "../../src/services/permission-apply/service.js";
import { readState } from "../../src/services/permission-apply/state.js";
import { withMigration017 } from "./migration-018-fixture.js";

const issuer = "https://directory.example";
const prefix = "/api/admin/v1";
const admin = { issuer, subject: "admin", email: "admin@example.test", name: "Directory Admin", admin: true, take_over: false, grants: [] };
const keyDescription = { agent_id: "managed-key", name: "Managed key", scope: "write", access_scope: "branches", grants: [] } as const;

describe.each(["postgres", "sqlite"] as const)("permission apply on %s", backend => {
  async function fixture(test: (context: {
    db: Parameters<typeof readState>[0];
    database: Parameters<typeof applyPermissions>[0];
    post: (route: string, payload: object, status?: number, authenticated?: boolean) => Promise<any>;
    adminKey: Awaited<ReturnType<typeof createAdminKey>>;
    branch: (title: string, parent?: string) => Promise<string>;
    flush: () => Promise<void>;
  }) => Promise<void>) {
    const previousEnv = process.env;
    process.env = { ...previousEnv, HISTORY_DAYS: "7", OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "test",
      OIDC_CLIENT_SECRET: "test", OIDC_CALLBACK_URL: "https://atom.example/callback" };
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        const app = Fastify();
        app.addHook("onRoute", assertRouteAccessRule);
        const history = registerHistory(app, db)!;
        await app.register(adminRoutes, { prefix });
        const adminKey = await createAdminKey(db, "Directory", null);
        const post = async (route: string, payload: object, status = 200, authenticated = true) => {
          const response = await app.inject({ method: "POST", url: prefix + route, payload,
            headers: authenticated ? { authorization: "Bearer " + adminKey.secret } : {} });
          expect({ status: response.statusCode, error: response.statusCode === status ? undefined : response.body })
            .toEqual({ status, error: undefined });
          return response.json();
        };
        const branch = async (title: string, parent?: string) => (await createCard({
          title, content: "", card_type: "knowledge", parent_node_id: parent,
        })).node_id;
        try {
          await test({ db, database: db, post, adminKey, branch, flush: () => history.flush() });
        } finally {
          await app.close();
        }
      });
    } finally {
      process.env = previousEnv;
    }
  }

  test("compares effective access and preserves manual state across applies", () => fixture(async ({ db, post, adminKey, branch, flush }) => {
    const owner = await ensurePasswordAdminUser(db);
    const parent = await branch("Parent");
    const child = await branch("Child", parent);
    const groupBranch = await branch("Group");
    const direct = await branch("Direct");
    const adoptedBranch = await branch("Adopted");
    const publicBranch = await branch("Public");
    const manualPerson = await insertUser(db, { email: "manual@example.test", role: "editor" });
    await db.query("UPDATE users SET access_scope = 'branches' WHERE id = $1", [manualPerson.id]);
    const takeover = await insertUser(db, { email: "takeover@example.test", role: "editor" });
    const account = await insertUser(db, { email: "left-out@example.test", role: "viewer" });
    const manualKey = await post("/keys", { ...keyDescription, agent_id: "manual-key", grants: undefined }, 201);
    const key = await post("/keys", { ...keyDescription, grants: undefined }, 201);
    const wholeKey = await post("/keys", { ...keyDescription, agent_id: "whole-key", access_scope: "all", grants: undefined }, 201);
    await db.query("UPDATE agents SET api_managed = FALSE WHERE id = $1", [manualKey.id]);
    for (const [user, subject] of [[manualPerson, "manual"], [account, "left-out"]] as const) {
      await db.query("INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ($1, $2, $3, TRUE)",
        [issuer, subject, user.id]);
    }
    const group = await post("/groups", { name: "Readers" }, 201);
    await db.query("INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)", [group.id, manualPerson.id]);
    await writeBranchGrant(db, parent, "user", manualPerson.id, "read", "manual");
    await writeBranchGrant(db, child, "user", manualPerson.id, "read", "api");
    await writeBranchGrant(db, groupBranch, "group", group.id, "read", "manual");
    await writeBranchGrant(db, groupBranch, "user", manualPerson.id, "read", "api");
    await writeBranchGrant(db, adoptedBranch, "user", manualPerson.id, "write", "manual");
    await writeBranchGrant(db, adoptedBranch, "user", account.id, "read", "api");
    for (const source of ["manual", "api"] as const) {
      await writeBranchGrant(db, direct, "user", manualPerson.id, "read", source);
      await writeBranchGrant(db, direct, "key", key.id, "read", source);
    }
    await writeBranchGrant(db, parent, "key", key.id, "read", "manual");
    await writeBranchGrant(db, child, "key", key.id, "read", "api");
    await writeBranchGrant(db, publicBranch, "everyone", undefined, "read", "manual");
    const initial = await readState(db);
    const adopted = initial.grants.find(row => row.node_id === adoptedBranch && row.source === "manual")!;
    const input = {
      people: [admin, { ...admin, admin: false, subject: "manual", email: manualPerson.email,
        grants: [{ node_id: adoptedBranch, level: "write" }] },
      { ...admin, admin: false, subject: "takeover", email: takeover.email, take_over: true }],
      keys: [keyDescription, { ...keyDescription, agent_id: "manual-key" }],

      adopt: [{ id: adopted.id, node_id: adoptedBranch, subject: "user", subject_id: manualPerson.id, level: "write" }],
    };
    const preview = await post("/permissions/preview", input);
    expect(await readState(db)).toEqual(initial);
    expect(preview.problems).toEqual([{ problem: "key_managed_manually", agent_id: "manual-key" }]);
    expect(preview.retained).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: manualPerson.id, node_id: child, access: "read", reasons: ["own_grant"] }),
      expect.objectContaining({ id: manualPerson.id, node_id: groupBranch, access: "read", reasons: ["group"] }),
      expect.objectContaining({ id: key.id, node_id: child, access: "read", reasons: ["own_grant"] }),
      expect.objectContaining({ id: key.id, node_id: direct, access: "read", reasons: ["own_grant"], api_access_ends: true }),
      expect.objectContaining({ id: manualPerson.id, node_id: direct, access: "read", reasons: ["own_grant"], api_access_ends: true }),
      expect.objectContaining({ id: account.id, node_id: adoptedBranch, access: "read", reasons: ["whole_tree"], api_access_ends: true }),
    ]));
    expect(preview.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: takeover.id, node_id: child, before: "write", after: "none", direction: "loss" }),
    ]));
    expect(preview.changes).not.toContainEqual(expect.objectContaining({ id: manualPerson.id, node_id: child, direction: "loss" }));
    expect(preview.changes).not.toContainEqual(expect.objectContaining({ id: key.id, node_id: child, direction: "loss" }));
    expect(preview.everyone).toEqual([{ node_id: publicBranch, before: "read", after: "read" }]);
    expect(agentCaller((await agentKeyVerifier.verify(wholeKey.secret))!).accessScope).toBe("all");
    expect(await post("/permissions/apply", { ...input, fingerprint: preview.fingerprint })).toEqual(preview);
    expect(await agentKeyVerifier.verify(wholeKey.secret)).toBeNull();
    expect((await readState(db)).keys.find(row => row.id === wholeKey.id)).toMatchObject({ is_active: false, access_scope: "branches" });

    const userAccess = (node: string) => nodeAccessLevel(db,
      { subject: "user", id: manualPerson.id, canWrite: true, accessScope: "branches" }, node);
    const keyAccess = (node: string) => nodeAccessLevel(db,
      { subject: "key", id: key.id, canWrite: true, accessScope: "branches" }, node);
    expect(await userAccess(child)).toBe("read");
    expect(await userAccess(groupBranch)).toBe("read");
    expect(await userAccess(direct)).toBe("read");
    expect(await userAccess(adoptedBranch)).toBe("write");
    expect(await keyAccess(child)).toBe("read");
    expect(await keyAccess(publicBranch)).toBe("read");
    expect(await keyAccess(direct)).toBe("read");
    expect(await keyAccess(adoptedBranch)).toBe("none");

    const second = { people: [admin], keys: [] };
    const nextPreview = await post("/permissions/preview", second);
    expect(nextPreview.changes).toContainEqual(expect.objectContaining({ id: manualPerson.id, node_id: adoptedBranch, after: "none" }));
    expect(nextPreview.accounts).toContainEqual(expect.objectContaining({ id: key.id, is_active: false }));
    await post("/permissions/apply", { ...second, fingerprint: nextPreview.fingerprint });
    const after = await readState(db);
    expect(after.people.find(row => row.id === takeover.id)).toMatchObject({ is_active: false, access_scope: "branches" });
    expect(after.keys.find(row => row.id === key.id)).toMatchObject({ is_active: false, access_scope: "branches" });
    expect(await agentKeyVerifier.verify(key.secret)).toBeNull();
    expect(await userAccess(adoptedBranch)).toBe("none");
    for (const user of [owner, account, manualPerson]) {
      expect(after.people.find(row => row.id === user.id)).toEqual(initial.people.find(row => row.id === user.id));
    }
    expect(after.keys.find(row => row.id === manualKey.id)).toEqual(initial.keys.find(row => row.id === manualKey.id));
    expect(after.groups).toEqual(initial.groups);
    expect(after.members).toEqual(initial.members);
    expect(after.grants).toEqual(initial.grants.filter(row => row.source === "manual" && row.id !== adopted.id));

    const reactivated = { ...second, keys: [keyDescription, { ...keyDescription, agent_id: "whole-key" }] };
    const reactivation = await post("/permissions/preview", reactivated);
    await post("/permissions/apply", { ...reactivated, fingerprint: reactivation.fingerprint });
    expect((await readState(db)).keys.find(row => row.id === key.id)).toMatchObject({ is_active: true, access_scope: "branches" });
    expect(await keyAccess(adoptedBranch)).toBe("none");
    expect(await keyAccess(child)).toBe("read");
    expect(await agentKeyVerifier.verify(wholeKey.secret)).toMatchObject({ access_scope: "branches" });
    await flush();
    const { rows } = await db.query("SELECT kind, action FROM history_entries WHERE key_id = $1", [adminKey.id]);
    expect(rows).toContainEqual({ kind: "read", action: "POST " + prefix + "/permissions/preview" });
    expect(rows.filter(row => row.kind === "permission" && row.action === "POST " + prefix + "/permissions/apply")).toHaveLength(3);
  }));

  test("skips conflicts and refuses malformed, stale, concurrent and failed applies", () => fixture(async ({ db, database, post, branch }) => {
    const node = await branch("Branch");
    const blocked = await insertUser(db, { email: "blocked@example.test", role: "viewer" });
    const pending = await insertUser(db, { email: "pending@example.test", role: "viewer" });
    await db.query("INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ($1, $2, $3, FALSE)",
      [issuer, "pending", pending.id]);
    await writeBranchGrant(db, node, "user", blocked.id, "write", "manual");
    const manual = (await readState(db)).grants[0]!;
    const adopt = { id: manual.id, node_id: node, subject: "user" as const, subject_id: blocked.id, level: "write" as const };
    const input = { people: [admin], keys: [], adopt: [adopt] };
    const fp = (await post("/permissions/preview", input)).fingerprint;
    const invalid = [
      { ...input, people: [] },
      { ...input, people: [admin, admin] },
      { ...input, people: [{ ...admin, issuer: "https://different.example" }] },
      { ...input, people: [{ ...admin, grants: [{ node_id: "invalid", level: "read" }] }] },
      { ...input, people: [{ ...admin, grants: [{ node_id: node, level: "read" }, { node_id: node, level: "write" }] }] },
    ];
    const initial = await readState(db);
    for (const item of invalid) await post("/permissions/apply", { ...item, fingerprint: fp }, 400);
    for (const route of ["/permissions/preview", "/permissions/apply"]) await post(route, input, 401, false);
    expect(await readState(db)).toEqual(initial);

    const conflict = { ...input, adopt: [{ ...adopt, level: "none" }], keys: [keyDescription],
      people: [{ ...admin, grants: [{ node_id: randomUUID(), level: "read" }] },
        { ...admin, admin: false, email: blocked.email, subject: "blocked" },
        { ...admin, email: pending.email, subject: "pending", take_over: true }] };
    const conflicted = await post("/permissions/preview", conflict);
    expect(conflicted.problems.map((row: { problem: string }) => row.problem).sort()).toEqual([
      "adopted_grant_changed", "email_in_use", "key_not_found", "node_not_found", "pending_identity",
    ]);
    const viewer = await insertUser(db, { email: "viewer@example.test", role: "viewer" });
    await db.query("UPDATE users SET access_scope = 'branches' WHERE id = $1", [viewer.id]);
    await db.query("INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ($1, $2, $3, TRUE)",
      [issuer, "viewer", viewer.id]);
    const shortfall = await post("/permissions/preview", { ...input, people: [admin, {
      ...admin, subject: "viewer", email: viewer.email, admin: false, grants: [{ node_id: node, level: "write" }],
    }] });
    expect(shortfall.shortfalls).toContainEqual(expect.objectContaining({
      id: viewer.id, node_id: node, requested: "write", after: "read", reason: "role",
    }));
    await db.query("DELETE FROM users WHERE id = $1", [viewer.id]);
    const noAdmin = { ...input, people: [{ ...admin, email: blocked.email, subject: "blocked" }] };
    const noAdminPreview = await post("/permissions/preview", noAdmin);
    await post("/permissions/apply", { ...noAdmin, fingerprint: noAdminPreview.fingerprint }, 409);
    expect(await readState(db)).toEqual(initial);

    const different = await post("/permissions/apply", {
      ...input, people: [{ ...admin, name: "Renamed" }], fingerprint: fp,
    }, 409);
    expect(different.preview.fingerprint).not.toBe(fp);
    expect(await readState(db)).toEqual(initial);

    await writeBranchGrant(db, node, "everyone", undefined, "read", "manual");
    const changed = await readState(db);
    const stale = await post("/permissions/apply", { ...input, fingerprint: fp }, 409);
    expect(stale.preview.fingerprint).not.toBe(fp);
    expect(await readState(db)).toEqual(changed);

    let entered!: () => void;
    let release!: () => void;
    const enteredRecord = new Promise<void>(resolve => { entered = resolve; });
    const releaseRecord = new Promise<void>(resolve => { release = resolve; });
    const active = applyPermissions(database, input, stale.preview.fingerprint, issuer, async tx => {
      entered();
      await releaseRecord;
      await tx.query("INSERT INTO groups (id, name) VALUES (NULL, NULL)");
    });
    const rejected = expect(active).rejects.toThrow();
    await Promise.race([enteredRecord, active]);
    try {
      await expect(applyPermissions(database, input, stale.preview.fingerprint, issuer, async () => {}))
        .rejects.toMatchObject({ statusCode: 409, message: "Another permission apply is running" });
    } finally {
      release();
    }
    await rejected;
    expect(await readState(db)).toEqual(changed);
    const confirmed = await post("/permissions/preview", conflict);
    await post("/permissions/apply", { ...conflict, fingerprint: confirmed.fingerprint });
    const final = await readState(db);
    expect(final.grants).toContainEqual(manual);
    expect(final.identities).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: "pending", confirmed: false }),
      expect.objectContaining({ subject: "admin", confirmed: true }),
    ]));
    expect(final.identities.some(link => link.subject === "blocked")).toBe(false);
  }));
});
