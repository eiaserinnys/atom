import { adminRoutes } from "./routes/admin.js";
import type { createHistoryQueue } from "../services/history/writer.js";
import { historyRoutes } from "./routes/history.js";
import { cardRoutes } from "./routes/cards.js";
import { treeRoutes } from "./routes/tree.js";
import { searchRoutes } from "./routes/search.js";
import { createSearchEvaluateRoutes } from "./routes/search-evaluate.js";
import { createSearchExpandRoutes } from "./routes/search-expand.js";
import { mcpRoutes } from "./routes/mcp.js";
import { authRoutes } from "./routes/auth.js";
import { passwordLoginRoutes } from "./routes/password_login.js";
import { createDashboardStaticRoutes } from "./static-dashboard.js";
import { eventsRoutes } from "./routes/events.js";
import { batchRoutes } from "./routes/batch.js";
import { configRoutes } from "./routes/config.js";
import { permissionsRoutes } from "./routes/permissions.js";
import { moveRequestRoutes } from "./routes/move-requests.js";
import { unfurlRoutes } from "./routes/unfurl.js";
import { cardApiRoutes } from "./routes/card_api.js";
import { systemRoutes } from "./routes/system.js";
import { createOpenAIConfigRoutes } from "./routes/openai-config.js";
import { createNeighborsRoutes } from "./routes/neighbors.js";
import type { FastifyInstance } from "fastify";
import type { createQueryNeighborService } from "../services/embeddings/query-neighbors.js";
import type { NeighborService } from "../services/embeddings/neighbors.js";
import { assertRouteAccessRule } from "./route-access.js";
import { authMiddleware } from "./middleware/auth.js";

interface RouteDependencies {
  history?: ReturnType<typeof createHistoryQueue>;
  neighborService: NeighborService;
  queryNeighbors: ReturnType<typeof createQueryNeighborService>;
  openAI: ReturnType<typeof createOpenAIConfigRoutes>;
  dashboardDir?: string;
}

export function registerRoutes(app: FastifyInstance, { neighborService, queryNeighbors, openAI, dashboardDir, history }: RouteDependencies): void {
  app.addHook("onRoute", assertRouteAccessRule);
  // Version info — no auth required
  app.get('/api/version', async (_req, reply) => {
    return reply.send({
      commit: process.env['GIT_COMMIT_SHA'] || 'dev',
      buildDate: process.env['BUILD_DATE'] || 'unknown',
      uptime: Math.floor(process.uptime()),
    });
  });

  app.register(authRoutes);
  app.register(passwordLoginRoutes);
  app.addHook("preHandler", authMiddleware);
  app.register(cardRoutes);
  app.register(treeRoutes);
  app.register(searchRoutes);
  app.register(createSearchEvaluateRoutes());
  app.register(createSearchExpandRoutes(queryNeighbors));
  app.register(mcpRoutes, { neighborService, history });
  app.register(eventsRoutes);
  app.register(batchRoutes);
  app.register(configRoutes);
  app.register(permissionsRoutes);
  app.register(adminRoutes, { prefix: "/api/admin/v1" });
  app.register(historyRoutes);
  app.register(moveRequestRoutes);
  app.register(unfurlRoutes);
  app.register(cardApiRoutes);
  app.register(systemRoutes);
  app.register(openAI);
  app.register(createNeighborsRoutes(neighborService));
  if (dashboardDir) app.register(createDashboardStaticRoutes(dashboardDir));
}
