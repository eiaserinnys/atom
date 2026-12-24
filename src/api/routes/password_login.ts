import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { SignJWT } from 'jose';
import { getDb } from '../../db/client.js';
import { ensurePasswordAdminUser, findUserById, type User } from '../../db/queries/users.js';
import {
  matchesServiceBearer, serviceBearer, serviceSessionBinding,
  UNSTORABLE_PASSWORD_MESSAGE, type PasswordSavePlan, matchesAdminPassword, passwordSessionBinding, planPasswordSave, saveAdminPassword, validateNewPassword,
} from '../admin-password.js';
import { passwordLoginEnabled } from '../auth-mode.js';
import { verifyAccessToken } from '../access-token.js';
import { createLoginRateLimiter } from '../login-rate-limit.js';
import { closeUserEventConnections } from './events.js';
import { JWT_COOKIE_NAME, JWT_EXPIRY_SECONDS, extractAuthToken } from './auth_helpers.js';

const defaultDeps = { getDb, ensurePasswordAdminUser, findUserById, now: Date.now };
type PasswordLoginDeps = typeof defaultDeps & { limiter: ReturnType<typeof createLoginRateLimiter> };

export function isHttpsRequest(req: FastifyRequest): boolean {
  const header = req.headers['x-forwarded-proto'];
  if (header !== undefined) {
    const first = Array.isArray(header) ? header[0] : header;
    return first.split(',')[0].trim().toLowerCase() === 'https';
  }
  return req.protocol === 'https';
}

async function remotePasswordLoginEnabled(): Promise<boolean | undefined> {
  const url = process.env['SOULSTREAM_ORCH_URL']?.trim();
  if (!url) return true;
  const bearer = serviceBearer();
  if (!bearer) return undefined;
  try {
    const response = await fetch(new URL('/api/internal/auth/password-status', url), {
      headers: { Authorization: 'Bearer ' + bearer },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return undefined;
    const body = await response.json() as { password_login_enabled?: unknown };
    return typeof body.password_login_enabled === 'boolean' ? body.password_login_enabled : undefined;
  } catch {
    return undefined;
  }
}

type LoginSession = { password: string } | { service: true };

async function setSessionCookie(
  reply: FastifyReply, req: FastifyRequest, user: Pick<User, 'id' | 'email' | 'display_name' | 'role'>,
  session: LoginSession,
): Promise<void> {
  const maxAge = 'service' in session ? 15 * 60 : JWT_EXPIRY_SECONDS;
  const token = await new SignJWT({
    id: user.id, email: user.email, name: user.display_name, role: user.role, typ: 'access',
    ...('service' in session ? { service: true, pwf: serviceSessionBinding() } : { pwf: passwordSessionBinding(session.password) }),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${maxAge}s`)
    .sign(new TextEncoder().encode(process.env['JWT_SECRET']!));
  reply.setCookie(JWT_COOKIE_NAME, token, {
    httpOnly: true, sameSite: 'lax', path: '/', maxAge, secure: isHttpsRequest(req),
  });
}

function failEnvFile(req: FastifyRequest, reply: FastifyReply, error: unknown) {
  req.log.error({ code: (error as NodeJS.ErrnoException).code }, 'Could not save the admin password');
  return reply.code(500).send({ error: 'Could not access the env file', code: 'ENV_FILE_WRITE_FAILED' });
}

export function createPasswordLoginRoutes(
  deps: PasswordLoginDeps = { ...defaultDeps, limiter: createLoginRateLimiter({ now: defaultDeps.now }) },
): FastifyPluginAsync {
  return async (app) => {
    async function login(req: FastifyRequest, reply: FastifyReply, service: boolean) {
      if (!passwordLoginEnabled()) return reply.code(404).send({ error: 'Not Found' });
      const limit = deps.limiter.check(req.ip);
      if (limit.blocked) {
        return reply.header('Retry-After', String(limit.retryAfterSec)).code(429).send({ error: 'Too many login attempts' });
      }
      let session: LoginSession;
      if (service) {
        if (!matchesServiceBearer(req.headers.authorization)) {
          deps.limiter.recordFailure(req.ip);
          return reply.code(401).send({ error: 'Invalid service bearer' });
        }
        session = { service: true };
      } else {
        const enabled = await remotePasswordLoginEnabled();
        if (enabled === undefined) return reply.code(503).send({ error: 'Cannot verify password login status with Soulstream' });
        if (!enabled) return reply.code(403).send({ error: 'Password login is disabled in Soulstream' });
        const candidate = (req.body as { password?: unknown } | null)?.password;
        if (typeof candidate !== 'string') return reply.code(400).send({ error: 'Invalid request' });
        if (!matchesAdminPassword(candidate)) {
          deps.limiter.recordFailure(req.ip);
          return reply.code(401).send({ error: 'Invalid password' });
        }
        session = { password: candidate };
      }
      deps.limiter.reset(req.ip);
      const user = await deps.ensurePasswordAdminUser(deps.getDb());
      if (!user.is_active) return reply.code(403).send({ error: 'Account disabled' });
      await setSessionCookie(reply, req, user, session);
      req.mutationCaller = { subject: "user", id: user.id, accessScope: "all", canWrite: true };
      return reply.send({ ok: true });
    }
    app.post('/api/auth/password-login', (req, reply) => login(req, reply, false));
    app.post('/api/auth/service-login', (req, reply) => login(req, reply, true));

    app.post('/api/auth/password', async (req, reply) => {
      if (!passwordLoginEnabled()) return reply.code(404).send({ error: 'Not Found' });
      const token = extractAuthToken(req);
      const payload = token ? await verifyAccessToken(token) : null;
      const user = payload ? await deps.findUserById(deps.getDb(), payload.id) : null;
      if (!user?.is_active) return reply.code(401).send({ error: 'Unauthorized', code: 'SESSION_INVALID' });
      if (user.role !== 'admin') return reply.code(403).send({ error: 'Forbidden' });

      const limit = deps.limiter.check(req.ip);
      if (limit.blocked) {
        return reply.header('Retry-After', String(limit.retryAfterSec)).code(429).send({ error: 'Too many login attempts' });
      }
      const body = req.body as { current_password?: unknown; new_password?: unknown } | null;
      const current = body?.current_password;
      const next = body?.new_password;
      if (typeof current !== 'string') {
        return reply.code(400).send({ error: 'current_password must be a string', code: 'INVALID_INPUT' });
      }
      const invalid = validateNewPassword(next);
      if (invalid) return reply.code(400).send({ error: invalid, code: 'INVALID_INPUT' });
      let plan: PasswordSavePlan | null;
      try {
        plan = planPasswordSave(next as string);
      } catch (error) {
        return failEnvFile(req, reply, error);
      }
      if (!plan) return reply.code(400).send({ error: UNSTORABLE_PASSWORD_MESSAGE, code: 'INVALID_INPUT' });
      if (!matchesAdminPassword(current)) {
        deps.limiter.recordFailure(req.ip);
        return reply.code(401).send({ error: 'Current password is incorrect', code: 'INVALID_CURRENT_PASSWORD' });
      }
      if (matchesAdminPassword(next as string)) {
        return reply.code(400).send({ error: 'new_password is the same as the current password', code: 'SAME_PASSWORD' });
      }
      try {
        saveAdminPassword(next as string, plan);
      } catch (error) {
        return failEnvFile(req, reply, error);
      }
      deps.limiter.reset(req.ip);
      closeUserEventConnections(user.id);
      await setSessionCookie(reply, req, user, { password: next as string });
      return reply.send({ ok: true });
    });
  };
}

export const passwordLoginRoutes = createPasswordLoginRoutes();
