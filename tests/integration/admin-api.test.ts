import { once } from "node:events";
import http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type InjectOptions } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import { decodeJwt, SignJWT } from "jose";
import { registerRoutes } from "../../src/api/register-routes.js";
import { rejectAdminKeyOutsideApi } from "../../src/api/admin-key-auth.js";
import { registerHistory } from "../../src/api/history.js";
import { setDb } from "../../src/db/client.js";
import { ensurePasswordAdminUser, insertUser } from "../../src/db/queries/users.js";
import { createCard } from "../../src/services/card.service.js";
import { createOpenAIConfigRoutes } from "../../src/api/routes/openai-config.js";
import { withMigration017 } from "./migration-018-fixture.js";
import { createOidcFixture } from "./oidc-provider-fixture.js";

const prefix = "/api/admin/v1";
const configKeys = "/api/config/admin-keys";
const jwtSecret = "admin-api-integration-fixture-secret";
const auth = (secret: string) => ({ authorization: "Bearer " + secret });
const signedIn = async (id: string) => auth(await new SignJWT({ id })
  .setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").sign(new TextEncoder().encode(jwtSecret)));

describe.each(["postgres", "sqlite"] as const)("admin API on %s", backend => {
  test("admin and agent keys are isolated, and changes preserve manual authority", async () => {
    const env = process.env;
    process.env = { ...env, JWT_SECRET: jwtSecret, GOOGLE_CLIENT_ID: "fixture", HISTORY_DAYS: "7" };
    for (const variable of ["AUTH_BYPASS", "DASHBOARD_ADMIN_PASSWORD", "SLACK_CLIENT_ID", "OIDC_ISSUER"]) delete process.env[variable];
    const dashboard = mkdtempSync(join(tmpdir(), "atom-admin-dashboard-"));
    writeFileSync(join(dashboard, "index.html"), "<!doctype html><title>Atom</title>");
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        const owner = await ensurePasswordAdminUser(db);
        const editor = await insertUser(db, { email: "editor@example.test", role: "editor" });
        const ownerHeaders = await signedIn(owner.id);
        const editorHeaders = await signedIn(editor.id);
        const app = Fastify();
        app.addHook("onRequest", rejectAdminKeyOutsideApi);
        const routes = new Map<string, { method: InjectOptions["method"]; url: string }>();
        app.addHook("onRoute", ({ method, url }) => {
          for (const verb of Array.isArray(method) ? method : [method]) {
            routes.set(verb + " " + url, { method: verb as InjectOptions["method"], url });
          }
        });
        app.register(cookie);
        app.register(cors);
        const history = registerHistory(app, db)!;
        const sync = {
          requestRun: () => undefined, credentialsChanged: () => undefined,
          status: () => ({ running: false, paused_reason: null, last_error: null }),
        };
        registerRoutes(app, {
          history, dashboardDir: dashboard, openAI: createOpenAIConfigRoutes({ db, sync }),
          neighborService: { get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
            waitForLoad: async () => undefined },
          queryNeighbors: { expand: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }) },
        });
        try {
          await app.ready();
          const get = (url: string, headers: Record<string, string> = {}) => app.inject({ url, headers });
          const created = await app.inject({ method: "POST", url: configKeys, headers: ownerHeaders, payload: { name: "Directory sync" } });
          expect(created.statusCode).toBe(201);
          expect(created.headers["cache-control"]).toBe("no-store");
          const admin = created.json();
          const list = await get(configKeys, ownerHeaders);
          expect(list.json()).toEqual([expect.objectContaining({ id: admin.id, name: "Directory sync", is_active: true })]);
          expect(list.body).not.toMatch(/secret|hash/);
          const { rows } = await db.query("SELECT secret_hash FROM admin_keys WHERE id = $1", [admin.id]);
          expect(rows[0]?.secret_hash).toBe(createHash("sha256").update(admin.secret).digest("hex"));
          expect((await get(configKeys, editorHeaders)).statusCode).toBe(403);
          expect((await get(prefix + "/status")).statusCode).toBe(401);
          expect((await get(prefix + "/status", editorHeaders)).statusCode).toBe(401);
          expect((await get(prefix + "/status", ownerHeaders)).statusCode).toBe(401);

          const request = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: object) =>
            app.inject({ method, url: prefix + url, headers: auth(admin.secret), ...(payload ? { payload } : {}) });
          const call = async (method: Parameters<typeof request>[0], url: string, status: number, payload?: object) => {
            const response = await request(method, url, payload);
            expect({ status: response.statusCode, body: response.statusCode === status ? undefined : response.body }).toEqual({ status, body: undefined });
            return response.body && response.json();
          };
          expect(await call("GET", "/status", 200)).toEqual({ version: 1, oidc_issuer: null });
          const rename = await app.inject({ method: "PATCH", url: configKeys + "/" + admin.id, headers: ownerHeaders, payload: { name: "Provisioning" } });
          expect(rename.json()).toMatchObject({ name: "Provisioning" });
          const root = await createCard({ title: "Managed branch", content: "", card_type: "knowledge" });
          const child = await createCard({ title: "Child branch", content: "", card_type: "knowledge", parent_node_id: root.node_id });
          const roots = await call("GET", "/nodes", 200);
          expect(roots).toContainEqual(expect.objectContaining({ id: root.node_id, title: "Managed branch" }));
          expect(roots.find((node: { id: string }) => node.id === root.node_id)?.has_children).toBe(true);
          const children = await call("GET", "/nodes?parent=" + root.node_id, 200);
          expect(children).toContainEqual(expect.objectContaining({ id: child.node_id }));
          expect(children.find((node: { id: string }) => node.id === child.node_id)?.has_children).toBe(false);

          const person = { issuer: "https://identity.example", subject: "stable-subject", email: editor.email,
            name: "Managed editor", access_scope: "branches" };
          expect(await call("POST", "/people", 409, person)).toMatchObject({ account: { id: editor.id, email: editor.email } });
          expect(await call("POST", "/people", 201, { ...person, take_over: true })).toMatchObject({ id: editor.id, api_managed: true });
          expect(await call("POST", "/people", 409, { ...person, email: "other@example.test" })).toMatchObject({ account: { id: editor.id } });
          expect(await call("GET", "/people", 200)).toContainEqual(expect.objectContaining({
            id: editor.id, is_active: true, identities: [{ issuer: person.issuer, subject: person.subject, confirmed: true }],
          }));
          expect(await call("PATCH", "/people/" + editor.id, 200, { role: "viewer", access_scope: "branches", is_active: false }))
            .toMatchObject({ role: "viewer", access_scope: "branches", is_active: false });
          await call("PATCH", "/people/" + editor.id, 200, { is_active: true, access_scope: "all" });
          const origin = await app.listen({ host: "127.0.0.1", port: 0 });
          const connection = http.get(origin + "/events", { headers: editorHeaders });
          const [stream] = await once(connection, "response");
          stream.resume();
          try {
            expect(stream.statusCode).toBe(200);
            const closed = once(stream, "end", { signal: AbortSignal.timeout(3000) });
            await call("PATCH", "/people/" + editor.id, 200, { access_scope: "branches" });
            await closed;
          } finally {
            connection.destroy();
          }
          await call("PATCH", "/people/" + owner.id, 403, { role: "viewer" });
          const managedAdmin = await call("POST", "/people", 201, { ...person, role: "admin", email: "final@example.test", subject: "final" });
          await db.query("UPDATE users SET is_active = FALSE WHERE id = $1", [owner.id]);
          await call("PATCH", "/people/" + managedAdmin.id, 409, { is_active: false });
          await call("PATCH", "/people/" + managedAdmin.id, 409, { role: "viewer" });
          await db.query("UPDATE users SET is_active = TRUE WHERE id = $1", [owner.id]);

          const group = await call("POST", "/groups", 201, { name: "Readers" });
          await call("PUT", "/groups/" + group.id + "/members/" + editor.id, 204, { member: true });
          expect(await call("PATCH", "/groups/" + group.id, 200, { name: "Reviewers" }))
            .toEqual({ id: group.id, name: "Reviewers", members: [editor.id] });
          expect(await call("GET", "/groups", 200)).toEqual([{ id: group.id, name: "Reviewers", members: [editor.id] }]);
          await call("PUT", "/groups/" + group.id + "/members/" + editor.id, 204, { member: false });
          const setManualGroupGrant = (level: "read" | null) => app.inject({
            method: "POST", url: "/api/config/permissions", headers: ownerHeaders,
            payload: { action: "grant", nodeId: root.node_id, level, subject: "group", id: group.id },
          });
          expect((await setManualGroupGrant("read")).statusCode).toBe(204);
          await call("DELETE", "/groups/" + group.id, 409);
          expect(await call("GET", "/grants", 200)).toContainEqual(expect.objectContaining({ source: "manual", group_id: group.id }));
          expect((await setManualGroupGrant(null)).statusCode).toBe(204);
          await call("DELETE", "/groups/" + group.id, 204);

          const keyInput = { name: "Branch reader", agent_id: "fixture-reader", scope: "read" };
          await call("POST", "/keys", 400, keyInput);
          const key = await call("POST", "/keys", 201, { ...keyInput, access_scope: "branches" });
          expect(key).toMatchObject({ api_managed: true, access_scope: "branches" });
          expect(JSON.stringify(await call("GET", "/keys", 200))).not.toMatch(/secret|hash/);
          expect((await get(prefix + "/status", auth(key.secret))).statusCode).toBe(401);
          const keyRead = (secret: string = key.secret) => get("/api/tree", { "x-api-key": secret });
          expect((await keyRead()).json()).toEqual([]);
          const grant = { node_id: root.node_id, level: "write", subject: "key", subject_id: key.id };
          const manual = (payload: object) => app.inject({ method: "POST", url: "/api/config/permissions", headers: ownerHeaders, payload });
          expect((await manual({ action: "grant", nodeId: root.node_id, level: "none", subject: "key", id: key.id })).statusCode).toBe(204);
          await call("PUT", "/grants", 204, grant);
          expect((await keyRead()).json()).toEqual([]);
          const grants = await call("GET", "/grants", 200);
          const manualGrant = grants.find((entry: { source: string }) => entry.source === "manual");
          const apiGrant = grants.find((entry: { source: string }) => entry.source === "api");
          await call("DELETE", "/grants/" + manualGrant.id, 404);
          await call("PUT", "/grants", 204, { ...grant, level: "read" });
          expect(await call("GET", "/grants", 200)).toContainEqual(manualGrant);
          await call("DELETE", "/grants/" + apiGrant.id, 204);
          expect((await keyRead()).json()).toEqual([]);
          const rotated = await call("POST", "/keys/" + key.id + "/reissue", 200);
          expect(rotated.secret).not.toBe(key.secret);
          expect((await keyRead()).statusCode).toBe(401);
          expect((await keyRead(rotated.secret)).statusCode).toBe(200);
          await call("PATCH", "/keys/" + key.id, 200, { is_active: false, name: "Reader off", scope: "write" });
          expect((await keyRead(rotated.secret)).statusCode).toBe(401);
          expect((await manual({ action: "scope", subject: "key", id: key.id, scope: "branches" })).statusCode).toBe(204);
          expect((await call("GET", "/keys", 200))[0]).toMatchObject({ id: key.id, api_managed: false, access_scope: "branches" });
          await call("PATCH", "/keys/" + key.id, 403, { is_active: true });
          await call("POST", "/keys/" + key.id + "/reissue", 403);
          expect((await manual({ action: "scope", subject: "user", id: editor.id, scope: "branches" })).statusCode).toBe(204);
          await call("PATCH", "/people/" + editor.id, 403, { is_active: false });

          for (const { method, url } of routes.values()) {
            if (url.startsWith(prefix + "/")) continue;
            const path = url.replace(/:[A-Za-z0-9_]+/g, randomUUID()).replace("*", url === "*" ? "/api/version" : "missing");
            const response = await app.inject({ method, url: path, headers: auth(admin.secret) });
            expect({ method, path, status: response.statusCode }).toEqual({ method, path, status: 401 });
          }
          expect((await get("/api/tree", { "x-api-key": admin.secret })).statusCode).toBe(401);
          const disabled = await app.inject({ method: "PATCH", url: configKeys + "/" + admin.id, headers: ownerHeaders, payload: { is_active: false } });
          expect(disabled.json()).toMatchObject({ is_active: false });
          await call("GET", "/status", 401);
          await history.flush();
          const browserEntries = await db.query("SELECT action FROM history_entries WHERE user_id = $1", [owner.id]);
          expect(browserEntries.rows).toEqual(expect.arrayContaining([
            { action: "create_admin_key" }, { action: "change_admin_key" }, { action: "GET /api/config/admin-keys" },
          ]));
          const entries = (await db.query("SELECT action, key_name, detail FROM history_entries WHERE key_id = $1", [admin.id])).rows;
          expect(entries).toEqual(expect.arrayContaining([
            expect.objectContaining({ action: "GET /api/admin/v1/status", key_name: "Directory sync" }),
            ...["nodes", "people", "groups", "keys", "grants"].map(path =>
              expect.objectContaining({ action: "GET " + prefix + "/" + path, key_name: "Provisioning" })),
            ...["POST /people", "PATCH /people/:id", "POST /groups", "PATCH /groups/:id",
              "PUT /groups/:id/members/:userId", "DELETE /groups/:id", "POST /keys", "PATCH /keys/:id",
              "POST /keys/:id/reissue", "PUT /grants", "DELETE /grants/:id"].map(action =>
              expect.objectContaining({ action: action.replace(" /", " " + prefix + "/"), key_name: "Provisioning" })),
          ]));
          expect(JSON.stringify(entries)).not.toContain(rotated.secret);
          expect(JSON.stringify(entries)).not.toContain(admin.secret);
        } finally {
          await app.close();
        }
      });
    } finally {
      process.env = env;
      rmSync(dashboard, { recursive: true, force: true });
    }
  });

  test("provisioning and direct sign-in share the confirmed OIDC account", async () => {
    const fixture = await createOidcFixture();
    const env = process.env;
    process.env = { ...env, JWT_SECRET: jwtSecret, OIDC_ISSUER: fixture.issuer, OIDC_CLIENT_ID: "atom",
      OIDC_CLIENT_SECRET: "fixture", OIDC_CALLBACK_URL: "https://atom.example/api/auth/oidc/callback",
      FRONTEND_URL: "https://atom.example" };
    for (const variable of ["AUTH_BYPASS", "GOOGLE_CLIENT_ID", "SLACK_CLIENT_ID", "OIDC_ADMIN_CLAIM"]) delete process.env[variable];
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        const owner = await ensurePasswordAdminUser(db);
        const app = Fastify();
        app.addHook("onRequest", rejectAdminKeyOutsideApi);
        app.register(cookie);
        registerRoutes(app, {
          openAI: async () => {},
          neighborService: { get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
            waitForLoad: async () => undefined },
          queryNeighbors: { expand: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }) },
        });
        try {
          const key = (await app.inject({
            method: "POST", url: configKeys, headers: await signedIn(owner.id), payload: { name: "OIDC fixture" },
          })).json();
          const admin = auth(key.secret);
          expect((await app.inject({ url: prefix + "/status", headers: admin })).json()).toMatchObject({ oidc_issuer: fixture.issuer });
          const provision = (subject: string, email: string) => app.inject({
            method: "POST", url: prefix + "/people", headers: admin,
            payload: { issuer: fixture.issuer, subject, email, name: "Documentation editor", role: "viewer", access_scope: "branches" },
          });
          const created = await provision(fixture.subject, fixture.email);
          expect(created.statusCode).toBe(201);
          const person = created.json();
          const branch = await createCard({ title: "OIDC-accessible branch", content: "", card_type: "knowledge" });
          const outside = await createCard({ title: "Outside", content: "", card_type: "knowledge" });
          expect((await app.inject({
            method: "PUT", url: prefix + "/grants", headers: admin,
            payload: { node_id: branch.node_id, subject: "user", subject_id: person.id, level: "read" },
          })).statusCode).toBe(204);
          const signIn = async () => {
            const start = await app.inject("/api/auth/oidc");
            fixture.authorization = new URL(start.headers.location!);
            const flow = start.cookies.find(entry => entry.name === "atom_oidc_flow")!;
            const callback = await app.inject({
              url: "/api/auth/oidc/callback?code=fixture&state=" + fixture.authorization.searchParams.get("state"),
              cookies: { atom_oidc_flow: flow.value },
            });
            expect(callback.headers.location).not.toContain("auth_error=");
            const authCookie = callback.cookies.find(entry => entry.name === "atom_auth");
            expect(authCookie).toBeDefined();
            return { atom_auth: authCookie!.value };
          };
          for (const email of [fixture.email, "changed@example.test"]) {
            fixture.tokenEmail = email;
            const cookies = await signIn();
            expect(decodeJwt(cookies.atom_auth).id).toBe(person.id);
            const status = await app.inject({ url: "/api/auth/status", cookies });
            expect(status.json()).toMatchObject({ authenticated: true, email: person.email, branchRestricted: true });
            const tree = await app.inject({ url: "/api/tree", headers: auth(cookies.atom_auth) });
            expect(tree.statusCode).toBe(200);
            const ids = tree.json().map((node: { id: string }) => node.id);
            expect(ids).toContain(branch.node_id);
            expect(ids).not.toContain(outside.node_id);
            const { rows } = await db.query("SELECT user_id FROM user_identities WHERE issuer = $1 AND subject = $2 AND confirmed = TRUE",
              [fixture.issuer, fixture.subject]);
            expect(rows).toEqual([{ user_id: person.id }]);
          }

          fixture.subject = "signed-in-first";
          fixture.email = "signed-in-first@example.test";
          fixture.tokenEmail = undefined;
          await signIn();
          const conflict = await provision(fixture.subject, fixture.email);
          expect(conflict.statusCode).toBe(409);
          const result = await db.query("SELECT id FROM users WHERE email = $1", [fixture.email]);
          expect(result.rows).toEqual([{ id: conflict.json().account.id }]);
          expect((await db.query("SELECT id FROM users")).rows).toHaveLength(3);
          expect((await db.query("SELECT user_id FROM user_identities WHERE confirmed = TRUE")).rows).toHaveLength(2);
          expect((await db.query("SELECT user_id FROM user_identities WHERE confirmed = FALSE")).rows).toEqual([]);
        } finally {
          await app.close();
        }
      });
    } finally {
      process.env = env;
      await fixture.provider.close();
    }
  });
});
