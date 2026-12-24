import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createRemoteJWKSet, jwtVerify, SignJWT } from 'jose';
import { getDb } from '../../db/client.js';
import { findUserByConfirmedIdentity, signInWithIdentity } from '../../db/queries/users.js';
import { getStateCookieOptions, getJwtCookieOptions, JWT_COOKIE_NAME } from './auth_helpers.js';

const FLOW_COOKIE = 'atom_oidc_flow';
const SESSION_SECONDS = 8 * 60 * 60;
const random = () => randomBytes(32).toString('base64url');

function endpoint(value: unknown): URL {
  if (typeof value !== 'string') throw new Error('Missing OIDC endpoint');
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.hash) throw new Error('Invalid OIDC endpoint');
  return url;
}

export function registerOidcLogin(app: FastifyInstance, secret: Uint8Array, frontend: string) {
  const issuer = process.env['OIDC_ISSUER']!.trim();
  const clientId = process.env['OIDC_CLIENT_ID']!.trim();
  const clientSecret = process.env['OIDC_CLIENT_SECRET']!;
  const callback = process.env['OIDC_CALLBACK_URL']!.trim();
  const adminClaim = process.env['OIDC_ADMIN_CLAIM']?.trim();
  const errorUrl = (reason: string) => `${frontend}/?auth_error=${reason}`;

  async function discover() {
    const discovery = endpoint(issuer);
    discovery.pathname = discovery.pathname.replace(/\/$/, '') + '/.well-known/openid-configuration';
    const response = await fetch(discovery, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!response.ok) throw new Error('OIDC discovery failed');
    const metadata = await response.json() as Record<string, unknown>;
    if (metadata['issuer'] !== issuer) throw new Error('OIDC discovery issuer mismatch');
    const methods = metadata['token_endpoint_auth_methods_supported'];
    const post = Array.isArray(methods) && !methods.includes('client_secret_basic') &&
      methods.includes('client_secret_post');
    return {
      authorization: endpoint(metadata['authorization_endpoint']),
      token: endpoint(metadata['token_endpoint']),
      userinfo: metadata['userinfo_endpoint'] === undefined ? undefined : endpoint(metadata['userinfo_endpoint']),
      keys: createRemoteJWKSet(endpoint(metadata['jwks_uri'])),
      post,
    };
  }

  let provider: ReturnType<typeof discover> | undefined;
  const getProvider = () => provider ??= discover().catch(error => {
    provider = undefined;
    throw error;
  });

  app.get('/api/auth/oidc', async (_req, reply) => {
    try {
      const config = await getProvider();
      const state = random();
      const nonce = random();
      const verifier = random();
      const flow = await new SignJWT({ typ: 'oidc_flow', state, nonce, verifier })
        .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('5m').sign(secret);
      reply.setCookie(FLOW_COOKIE, flow, getStateCookieOptions(process.env['NODE_ENV']));
      const url = new URL(config.authorization);
      Object.entries({
        client_id: clientId, redirect_uri: callback, response_type: 'code', scope: 'openid profile email',
        state, nonce, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      }).forEach(([key, value]) => url.searchParams.set(key, value));
      return reply.redirect(url.href);
    } catch {
      return reply.redirect(errorUrl('oidc_failed'));
    }
  });

  app.get<{ Querystring: Record<string, unknown> }>('/api/auth/oidc/callback', async (req, reply) => {
    reply.clearCookie(FLOW_COOKIE, { path: '/' });
    try {
      const cookie = req.cookies[FLOW_COOKIE];
      const { code, state, error } = req.query;
      if (!cookie || typeof code !== 'string' || typeof state !== 'string' || error) {
        return reply.redirect(errorUrl('oidc_failed'));
      }
      const { payload: flow } = await jwtVerify(cookie, secret, { algorithms: ['HS256'] });
      if (flow['typ'] !== 'oidc_flow' || flow['state'] !== state ||
          typeof flow['verifier'] !== 'string' || typeof flow['nonce'] !== 'string') {
        return reply.redirect(errorUrl('invalid_state'));
      }
      const config = await getProvider();
      const body = new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: flow['verifier'],
      });
      const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' });
      if (config.post) {
        body.set('client_id', clientId);
        body.set('client_secret', clientSecret);
      } else {
        const encode = (value: string) => new URLSearchParams({ x: value }).toString().slice(2);
        headers.set('Authorization', 'Basic ' + Buffer.from(encode(clientId) + ':' + encode(clientSecret)).toString('base64'));
      }
      const exchange = await fetch(config.token, {
        method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (!exchange.ok) return reply.redirect(errorUrl('oidc_failed'));
      const token = await exchange.json() as { id_token?: unknown; access_token?: unknown };
      if (typeof token.id_token !== 'string') return reply.redirect(errorUrl('oidc_failed'));
      const { payload } = await jwtVerify(token.id_token, config.keys, {
        issuer, audience: clientId, requiredClaims: ['sub', 'iat', 'exp', 'nonce'],
      });
      if (payload['email_verified'] === false) return reply.redirect(errorUrl('oidc_failed'));
      if (payload['nonce'] !== flow['nonce'] || !payload.sub ||
          ((Array.isArray(payload.aud) && payload.aud.length > 1 || payload['azp'] !== undefined) &&
          payload['azp'] !== clientId)) return reply.redirect(errorUrl('oidc_failed'));

      const db = getDb();
      let email = typeof payload['email'] === 'string' ? payload['email'].trim() : undefined;
      let name = typeof payload['name'] === 'string' ? payload['name'] : undefined;
      if (!email && config.userinfo && typeof token.access_token === 'string' &&
          !await findUserByConfirmedIdentity(db, issuer, payload.sub)) {
        const response = await fetch(config.userinfo, {
          headers: { Authorization: 'Bearer ' + token.access_token },
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) return reply.redirect(errorUrl('oidc_failed'));
        const profile = await response.json() as Record<string, unknown>;
        if (profile['sub'] !== payload.sub || profile['email_verified'] === false) return reply.redirect(errorUrl('oidc_failed'));
        email = typeof profile['email'] === 'string' ? profile['email'].trim() : undefined;
        name ??= typeof profile['name'] === 'string' ? profile['name'] : undefined;
      }

      const user = await signInWithIdentity(db, {
        issuer, subject: payload.sub, email, name,
        admin: adminClaim ? payload[adminClaim] === true : undefined,
      });
      if (typeof user === 'string') return reply.redirect(errorUrl(user));
      const session = await new SignJWT({ id: user.id, name: user.display_name, typ: 'access' })
        .setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime(`${SESSION_SECONDS}s`).sign(secret);
      reply.setCookie(JWT_COOKIE_NAME, session, {
        ...getJwtCookieOptions(process.env['NODE_ENV']), maxAge: SESSION_SECONDS,
      });
      req.mutationCaller = {
        subject: "user", id: user.id, accessScope: user.access_scope ?? "all", canWrite: user.role !== "viewer",
      };
      return reply.redirect(frontend || '/');
    } catch {
      return reply.redirect(errorUrl('oidc_failed'));
    }
  });
}
