import { FastifyPluginAsync } from 'fastify';
import { getPendingRestart, setPendingRestart } from '../state.js';
import { getDb } from '../../db/client.js';
import { randomUUID } from 'node:crypto';
import { restartNeedsManualStart } from '../../config/restart-mode.js';

function requireAdmin(req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply): boolean {
  const user = req.jwtUser;
  if (!user) {
    reply.code(401).send({ error: 'Unauthorized' });
    return false;
  }
  if (user.role !== 'admin') {
    reply.code(403).send({ error: 'Forbidden' });
    return false;
  }
  return true;
}

export const systemRoutes: FastifyPluginAsync = async (app) => {
  const bootId = randomUUID();
  // GET /api/health — no auth required (exempted in authMiddleware)
  app.get('/api/health', async (_req, reply) => {
    return reply.send({ status: 'ok', bootId });
  });

  // DELETE /test/reset — E2E test helper, only available in NODE_ENV=test
  // Truncates all content tables so each test scenario starts clean.
  if (process.env['NODE_ENV'] === 'test') {
    app.delete('/test/reset', async (_req, reply) => {
      const db = getDb();
      // DELETE FROM cards cascades to tree_nodes (ON DELETE CASCADE)
      // cards_fts is kept in sync by triggers
      await db.transaction(async tx => {
        await tx.query('DELETE FROM deleted_nodes');
        await tx.query('DELETE FROM card_revisions');
        await tx.query('DELETE FROM tree_nodes');
        await tx.query('DELETE FROM cards');
      });
      return reply.code(204).send();
    });
  }

  // GET /api/system/status — admin only
  app.get('/api/system/status', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return reply.send({
      pendingRestart: getPendingRestart(),
      manualRestartRequired: restartNeedsManualStart(),
    });
  });

  // POST /api/system/restart — admin only
  // Responds immediately, then exits after a short delay so the response is delivered.
  // A process manager is expected to start it again; under tsx watch nothing does (manualRestartRequired).
  app.post('/api/system/restart', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    setPendingRestart(false);
    reply.send({ ok: true });
    setTimeout(() => {
      console.log('[system] Restarting server via process.exit(0)...');
      process.exit(0);
    }, 2000);
  });
};
