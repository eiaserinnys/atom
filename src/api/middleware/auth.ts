import { hasOwnedKey } from "../agent-key-auth.js";
import { FastifyRequest, FastifyReply } from 'fastify';
import { resolveAuthMode } from '../auth-mode.js';
import { isReservedBackendPath } from '../static-dashboard.js';
import { getDb } from '../../db/client.js';
import { findUserById } from '../../db/queries/users.js';
import { extractAuthToken } from '../routes/auth_helpers.js';
import { toJwtUser, verifyAccessToken } from '../access-token.js';

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const READ_ONLY_POST_ROUTES = [
  '/tree/:nodeId/compile',
  '/tree/compile/contents',
  '/tree/:nodeId/compile/sections',
  '/search/evaluate',
  '/search/expand',
  '/move-requests',
  '/move-requests/:id/:action',
];

/**
 * Fastify preHandler hook — enforces JWT authentication.
 *
 * NOTE: This middleware runs at the Fastify level, not at nginx level.
 * It applies to ALL Fastify routes regardless of how nginx routes requests.
 * Auth routes (/api/auth/*) are explicitly exempted below.
 *
 * Bypass mode applies only when AUTH_BYPASS=1 and neither an OAuth provider nor
 * DASHBOARD_ADMIN_PASSWORD is configured. Combining AUTH_BYPASS=1 with either makes
 * the server refuse to start. It is for local development and e2e only.
 */
export async function authMiddleware(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if ((req.routeOptions.config as { publicStatic?: boolean } | undefined)?.publicStatic === true) {
    let decodedPath: string;
    try { decodedPath = decodeURIComponent((req.raw.url ?? req.url).split('?')[0]); }
    catch { reply.code(400).send({ error: 'Bad Request' }); return; }
    if (isReservedBackendPath(decodedPath)) reply.code(404).send({ error: 'Not Found' });
    return;
  }

  if (req.routeOptions.url?.startsWith("/api/config/history") && req.headers["x-api-key"]) {
    reply.code(403).send({ error: "Admin access required" });
    return;
  }

  if (req.routeOptions.url?.startsWith("/api/admin/v1/")) return;

  // Auth routes, MCP endpoint, and well-known discovery are always accessible
  // (MCP handles its own auth via Bearer token; well-known must be publicly reachable
  //  so MCP clients don't fall back to OAuth discovery)
  // /api/cards and /api/tree use agent key auth (handled in the route's own preHandler)
  if (req.url.startsWith('/api/auth/') || req.url === '/api/version' || req.url.startsWith('/mcp') || req.url.startsWith('/.well-known/') || req.url === '/register' || req.url.startsWith('/api/cards') || req.url.startsWith('/api/tree') || req.url === '/api/health') return;

  const mode = resolveAuthMode();
  if (mode === 'bypass' && await hasOwnedKey(req)) {
    return reply.code(403).send({ error: "Browser sign-in required" });
  }
  if (mode === 'bypass') {
    req.jwtUser = { id: 'bypass', email: 'bypass@local', name: 'Bypass Admin', role: 'admin' };
    return;
  }

  const token = extractAuthToken(req);
  if (!token) {
    if (await hasOwnedKey(req)) return reply.code(403).send({ error: "Browser sign-in required" });
    reply.code(401).send({ error: 'Unauthorized' });
    return;
  }

  const payload = await verifyAccessToken(token);
  if (!payload) {
    reply.code(401).send({ error: 'Invalid token' });
    return;
  }

  const user = await findUserById(getDb(), payload.id);
  if (!user || !user.is_active) {
    reply.code(401).send({ error: 'Unauthorized' });
    return;
  }
  req.jwtUser = toJwtUser(user, payload);
  req.mutationCaller = { subject: "user", id: user.id, accessScope: user.role === "admin" ? "all" : user.access_scope ?? "all", canWrite: user.role !== "viewer" };
  if (req.mutationCaller.accessScope === "branches") {
    req.branchCaller = req.mutationCaller;
  }

  if (
    user.role === 'viewer' &&
    !READ_ONLY_METHODS.has(req.method) &&
    !(req.method === 'POST' && READ_ONLY_POST_ROUTES.includes(req.routeOptions.url ?? ''))
  ) {
    reply.code(403).send({ error: 'Forbidden' });
  }
}
