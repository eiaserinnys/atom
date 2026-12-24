import { registerHistory } from "../../src/api/history.js";
import { jest } from '@jest/globals';
import { randomUUID } from "node:crypto";
import { nodeAccessLevel } from "../../src/services/access/branch-access.js";
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { authRoutes } from '../../src/api/routes/auth.js';
import { passwordLoginRoutes } from '../../src/api/routes/password_login.js';
import { passwordStatusServer } from '../setup/password-status.js';
import { inspectStartupConfig } from '../../src/api/startup-config.js';
import { setDb } from '../../src/db/client.js';
import { findUserByConfirmedIdentity, insertUser, signInWithIdentity, updateUserActive } from '../../src/db/queries/users.js';
import { withMigration017 } from './migration-018-fixture.js';

async function branch(db: Parameters<typeof insertUser>[0], title: string) {
  const card = randomUUID();
  const node = randomUUID();
  await db.query("INSERT INTO cards (id, card_type, title) VALUES ($1, 'knowledge', $2)", [card, title]);
  await db.query("INSERT INTO tree_nodes (id, card_id, position) VALUES ($1, $2, '0000000001')", [node, card]);
  return node;
}

const orch = passwordStatusServer();

it('reports missing OIDC settings and rejects bypass', () => {
  const source = { envFile: '.env', envFileFound: true };
  const inspection = inspectStartupConfig({ OIDC_ISSUER: 'https://issuer.example', AUTH_BYPASS: '1' }, source);
  expect(inspection.failures).toEqual(expect.arrayContaining([
    expect.objectContaining({ reason: 'oauth_and_bypass' }),
    expect.objectContaining({ keys: expect.arrayContaining(['OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_CALLBACK_URL']) }),
  ]));
});

it.each(['sqlite', 'postgres'] as const)('validates OIDC responses and UserInfo on %s', async backend => {
  const keys = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const jwk = await exportJWK(keys.publicKey);
  const provider = Fastify();
  const app = Fastify();
  const original = process.env;
  let issuer: string;
  let authorization: URL;
  let variant = '';
  let userInfoCalls = 0;
  provider.get('/.well-known/openid-configuration', () => ({
    issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/keys', userinfo_endpoint: issuer + '/userinfo',
  }));
  provider.get('/userinfo', req => {
    userInfoCalls++;
    expect(req.headers.authorization).toBe('Bearer fixture-access');
    return {
      sub: variant === 'userinfo_mismatch' ? 'another-person' : 'person',
      email: variant === 'missing_email' ? undefined : 'person@example.com',
      name: 'Provider Name',
      email_verified: variant === 'userinfo_unverified' ? false : undefined,
    };
  });
  provider.get('/keys', () => ({ keys: [{ ...jwk, kid: 'fixture', alg: 'RS256' }] }));
  provider.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  provider.post('/token', async req => {
    const body = new URLSearchParams(req.body as string);
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'))
      .toBe(authorization.searchParams.get('code_challenge'));
    expect(req.headers.authorization).toBe('Basic ' + Buffer.from('atom:fixture').toString('base64'));
    const id_token = await new SignJWT({
      email: variant === 'token_unverified' ? 'person@example.com' : undefined,
      email_verified: variant === 'token_unverified' ? false : undefined,
      nonce: variant === 'nonce' ? 'wrong' : authorization.searchParams.get('nonce'),
    })
      .setIssuer(variant === 'issuer' ? 'https://wrong.example' : issuer)
      .setAudience(variant === 'audience' ? 'wrong' : 'atom').setSubject('person')
      .setIssuedAt().setExpirationTime('5m').setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .sign(variant === 'signature' ? other.privateKey : keys.privateKey);
    return { id_token, access_token: 'fixture-access' };
  });
  try {
    issuer = await provider.listen({ host: '127.0.0.1', port: 0 });
    process.env = {
      ...original, HISTORY_DAYS: "7", OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'atom', OIDC_CLIENT_SECRET: 'fixture',
      OIDC_CALLBACK_URL: 'https://atom.example/api/auth/oidc/callback',
      FRONTEND_URL: 'https://atom.example', JWT_SECRET: 'oidc-fixture-session-secret',
      DASHBOARD_ADMIN_PASSWORD: "oidc-fixture-password", ...orch.env,
    };
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const history = registerHistory(app, db)!;
      await app.register(cookie);
      await app.register(authRoutes);
      await app.register(passwordLoginRoutes);
      const passwordLogin = () => app.inject({
        method: "POST", url: "/api/auth/password-login", payload: { password: "oidc-fixture-password" },
      });
      const passwordSession = await passwordLogin();
      expect(passwordSession.statusCode).toBe(200);
      const passwordCookie = passwordSession.cookies.find(entry => entry.name === "atom_auth")!;
      expect((await app.inject({ url: "/api/auth/status", cookies: { atom_auth: passwordCookie.value } })).json())
        .toMatchObject({ authenticated: true, role: "admin" });
      const redirectUri = 'http://127.0.0.1:49200/callback';
      const client = await app.inject({
        method: 'POST', url: '/api/auth/oauth/register', payload: { redirect_uris: [redirectUri] },
      });
      expect(client.statusCode).toBe(201);
      const clientId = client.json().client_id;
      const verifier = 'fixture-password-session-code-verifier';
      const authorize = await app.inject({
        url: '/api/auth/oauth/authorize?' + new URLSearchParams({
          client_id: clientId, redirect_uri: redirectUri, state: 'fixture',
          response_type: 'code', code_challenge_method: 'S256',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        }),
        cookies: { atom_auth: passwordCookie.value },
      });
      const code = new URL(authorize.headers.location!).searchParams.get('code');
      const exchange = (payload: Record<string, unknown>) => app.inject({
        method: 'POST', url: '/api/auth/oauth/token', payload: { client_id: clientId, ...payload },
      });
      const tokens = await exchange({
        grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier,
      });
      expect(tokens.statusCode).toBe(200);
      const refresh = () => exchange({ grant_type: 'refresh_token', refresh_token: tokens.json().refresh_token });
      expect((await refresh()).statusCode).toBe(200);
      process.env['DASHBOARD_ADMIN_PASSWORD'] = 'rotated-fixture-password';
      expect((await refresh()).json()).toEqual({ error: 'invalid_grant' });
      expect((await app.inject({
        url: '/api/auth/status', headers: { Authorization: 'Bearer ' + tokens.json().access_token },
      })).json()).toEqual({ authenticated: false });
      delete process.env["DASHBOARD_ADMIN_PASSWORD"];
      expect((await refresh()).json()).toEqual({ error: "invalid_grant" });
      expect((await app.inject({
        url: "/api/auth/status", cookies: { atom_auth: passwordCookie.value },
      })).json()).toEqual({ authenticated: false });
      expect((await app.inject({
        url: "/api/auth/status", headers: { Authorization: "Bearer " + tokens.json().access_token },
      })).json()).toEqual({ authenticated: false });
      process.env["DASHBOARD_ADMIN_PASSWORD"] = "rotated-fixture-password";
      orch.status.enabled = false;
      expect((await passwordLogin()).statusCode).toBe(403);
      for (variant of ['state', 'nonce', 'issuer', 'audience', 'signature', 'userinfo_mismatch', 'token_unverified', 'userinfo_unverified', 'missing_email', 'valid']) {
        const start = await app.inject('/api/auth/oidc');
        authorization = new URL(start.headers.location!);
        const state = variant === 'state' ? 'wrong' : authorization.searchParams.get('state');
        const flow = start.cookies.find(entry => entry.name === 'atom_oidc_flow')!;
        const result = await app.inject({
          url: '/api/auth/oidc/callback?code=fixture&state=' + state,
          cookies: { atom_oidc_flow: flow.value },
        });
        const auth = result.cookies.find(entry => entry.name === 'atom_auth');
        if (variant !== 'valid') {
          expect(auth).toBeUndefined();
          expect(result.headers.location).toContain('auth_error=');
          if (variant === 'missing_email') expect(result.headers.location).toContain('auth_error=missing_email');
          expect((await db.query("SELECT id FROM users WHERE email = 'person@example.com'")).rows).toHaveLength(0);
          continue;
        }
        expect(auth?.maxAge).toBe(28800);
        const status = () => app.inject({ url: '/api/auth/status', cookies: { atom_auth: auth!.value } });
        expect((await status()).json()).toMatchObject({ authenticated: true, branchRestricted: true, role: 'viewer' });
        jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout"] });
        try {
          jest.setSystemTime(Date.now() + 28801 * 1000);
          expect((await status()).json()).toEqual({ authenticated: false });
        } finally {
          jest.useRealTimers();
        }
        const user = await findUserByConfirmedIdentity(db, issuer, 'person');
        expect(user?.display_name).toBe('Provider Name');
        delete process.env["DASHBOARD_ADMIN_PASSWORD"];
        expect((await status()).json()).toMatchObject({ authenticated: true });
        expect(userInfoCalls).toBe(4);
        const publicNode = await branch(db, "Public");
        const privateNode = await branch(db, "Private");
        await db.query("INSERT INTO branch_grants (id, node_id, everyone, level) VALUES ($1, $2, TRUE, 'read')", [randomUUID(), publicNode]);
        const caller = { subject: "user", id: user!.id, canWrite: false, accessScope: user!.access_scope! } as const;
        expect(await nodeAccessLevel(db, caller, publicNode)).toBe("read");
        expect(await nodeAccessLevel(db, caller, privateNode)).toBe("none");
        await updateUserActive(db, user!.id, false);
        expect((await status()).json()).toEqual({ authenticated: false });
      }
      await history.flush();
      const oidcHistory = (await db.query(
        "SELECT kind, result, user_id FROM history_entries WHERE action = $1",
        ["GET /api/auth/oidc/callback"],
      )).rows;
      const user = await findUserByConfirmedIdentity(db, issuer, "person");
      expect(user).not.toBeNull();
      expect((await db.query(
        "SELECT kind, user_id FROM history_entries WHERE action = 'provision_oidc_account'",
      )).rows).toEqual([{ kind: "permission", user_id: user!.id }]);
      expect(oidcHistory.filter(row => row.kind === "sign_in")).toEqual([
        { kind: "sign_in", result: "ok", user_id: user!.id },
      ]);
      expect(oidcHistory.filter(row => row.kind === "refused")).toEqual(
        Array.from({ length: 9 }, () => ({ kind: "refused", result: "denied", user_id: null })),
      );
    });
  } finally {
    process.env = original;
    await app.close();
    await provider.close();
  }
});

it('honors confirmed links, queues email matches, and preserves the last admin', async () => {
  await withMigration017('sqlite', async (db, upgrade) => {
    await upgrade();
    const issuer = 'https://issuer.example';
    const owner = await insertUser(db, { email: 'owner@example.com', role: 'admin' });
    const linked = await insertUser(db, { email: 'linked@example.com', role: 'editor' });
    const identity = { issuer, subject: 'linked', email: linked.email };
    const privateNode = await branch(db, "Existing grant");
    await db.query("UPDATE users SET access_scope = 'branches' WHERE id = $1", [linked.id]);
    await db.query("INSERT INTO branch_grants (id, node_id, user_id, level) VALUES ($1, $2, $3, 'read')", [randomUUID(), privateNode, linked.id]);
    expect(await signInWithIdentity(db, identity)).toBe('link_pending');
    expect(await signInWithIdentity(db, identity)).toBe('link_pending');
    await db.query('UPDATE user_identities SET confirmed = TRUE WHERE issuer = $1 AND subject = $2', [issuer, 'linked']);
    expect(await signInWithIdentity(db, { ...identity, email: owner.email, admin: true }))
      .toMatchObject({ id: linked.id, role: 'admin' });
    expect(await signInWithIdentity(db, { ...identity, admin: false })).toMatchObject({ role: 'viewer' });
    const confirmed = await findUserByConfirmedIdentity(db, issuer, "linked");
    expect(await nodeAccessLevel(db, { subject: "user", id: confirmed!.id, canWrite: false, accessScope: confirmed!.access_scope! }, privateNode)).toBe("read");
    await db.query('INSERT INTO user_identities VALUES ($1, $2, $3, TRUE)', [issuer, 'owner', owner.id]);
    expect(await signInWithIdentity(db, { issuer, subject: 'owner', admin: false })).toMatchObject({ role: 'admin' });
    expect((await db.query('SELECT id FROM users')).rows).toHaveLength(2);
    expect((await db.query('SELECT subject FROM user_identities WHERE confirmed = FALSE')).rows).toHaveLength(0);
  });
});
