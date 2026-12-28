import type { RouteOptions } from "fastify";

// Each registration must name the policy enforced by its handler or auth hook.
const routeRules = {
  public: [
    "GET /", "GET /*", "GET /api/version", "GET /api/health",
    "GET /.well-known/oauth-authorization-server",
    "GET /api/auth/.well-known/oauth-authorization-server",
    "GET /api/auth/providers", "GET /api/auth/status", "POST /api/auth/logout",
    "GET /api/auth/google", "GET /api/auth/google/callback",
    "GET /api/auth/oidc", "GET /api/auth/oidc/callback",
    "GET /api/auth/slack", "GET /api/auth/slack/callback",
    "GET /api/auth/oauth/authorize", "POST /api/auth/oauth/register", "POST /api/auth/oauth/token",
    "POST /api/auth/password-login", "POST /api/auth/service-login",
    "OPTIONS *",
  ],
  account: ["POST /api/auth/password"],
  editor: ["GET /api/config/agents", "GET /api/config/db-info"],
  admin: [
    "POST /cards/:id/versions/erase",
    "GET /api/config/users", "POST /api/config/users", "PATCH /api/config/users/:id",
    "GET /api/config/oidc-links", "POST /api/config/oidc-links",
    "POST /api/config/agents", "POST /api/config/agents/:id/reissue", "PATCH /api/config/agents/:id", "DELETE /api/config/agents/:id",
    "GET /api/config/env", "PUT /api/config/env", "POST /api/config/db-test",
    "POST /api/config/migrate-to-pg",
    "GET /api/config/permissions", "GET /api/config/permissions/branches", "POST /api/config/permissions", "GET /api/config/permissions/reach/:nodeId",
    "GET /api/config/admin-keys", "POST /api/config/admin-keys", "PATCH /api/config/admin-keys/:id",
    "GET /api/config/history", "GET /api/config/history.csv",
    "GET /api/config/openai", "PUT /api/config/openai/key", "DELETE /api/config/openai/key",
    "GET /api/system/status", "POST /api/system/restart",
  ],
  adminKey: [
    "POST /api/admin/v1/card-access",
    "GET /api/admin/v1/status", "GET /api/admin/v1/nodes",
    "GET /api/admin/v1/people", "POST /api/admin/v1/people", "PATCH /api/admin/v1/people/:id",
    "GET /api/admin/v1/groups", "POST /api/admin/v1/groups", "PATCH /api/admin/v1/groups/:id",
    "DELETE /api/admin/v1/groups/:id", "PUT /api/admin/v1/groups/:id/members/:userId",
    "GET /api/admin/v1/keys", "POST /api/admin/v1/keys", "PATCH /api/admin/v1/keys/:id",
    "POST /api/admin/v1/keys/:id/reissue", "GET /api/admin/v1/grants",
    "POST /api/admin/v1/permissions/preview", "POST /api/admin/v1/permissions/apply",
    "PUT /api/admin/v1/grants", "DELETE /api/admin/v1/grants/:id",
  ],
  testOnly: ["DELETE /test/reset"],
  read: [
    "GET /cards/:id", "GET /backlinks/:cardId", "GET /tree", "GET /tree/outline",
    "POST /tree/compile/contents", "GET /tree/:nodeId", "GET /tree/:nodeId/children",
    "GET /tree/:nodeId/compile", "POST /tree/:nodeId/compile",
    "GET /tree/:nodeId/compile/sections", "POST /tree/:nodeId/compile/sections",
    "GET /tree/:nodeId/compile/find", "GET /tree/:nodeId/delete-preview",
    "GET /api/tree", "GET /api/tree/outline", "GET /api/tree/:nodeId/children", "GET /api/tree/:nodeId/compile",
    "GET /events", "GET /search", "POST /search/evaluate", "POST /search/expand",
    "GET /cards/:cardId/neighbors", "GET /api/cards/:cardId/neighbors",
    "GET /api/unfurl/adapters",
  ],
  createAtParent: ["POST /cards", "POST /api/cards"],
  deletedCardWrite: ["GET /cards/deleted", "POST /cards/:id/restore"],
  versions: ["", "/api"].flatMap(prefix => {
    const path = prefix + "/cards/:id/versions";
    return [`GET ${path}`, `GET ${path}/:version`, `GET ${path}/:left/compare/:right`,
      `POST ${path}/:version/restore`, `POST ${path}/:entry/move-back`];
  }),
  writeAtHome: ["POST /cards/:id/check", "POST /api/cards/:cardId/check", "PUT /cards/:id", "PATCH /api/cards/:cardId", "PATCH /tree/:nodeId"],
  deleteBranch: ["DELETE /cards/:id", "DELETE /tree/:nodeId"],
  moveBranch: ["PUT /tree/:nodeId/move"],
  moveRequests: ["GET /move-requests", "POST /move-requests", "POST /api/tree/move-requests", "POST /api/tree/move-requests/:id/cancel", "POST /move-requests/:id/:action"],
  linkAtParent: ["POST /tree/symlink"],
  batch: ["POST /batch"],
  dispatchMcp: ["POST /mcp"],
} as const;

const declared = new Set<string>(Object.values(routeRules).flat());

export function assertRouteAccessRule({ method, url }: Pick<RouteOptions, "method" | "url">): void {
  for (const verb of Array.isArray(method) ? method : [method]) {
    const key = `${verb === "HEAD" ? "GET" : verb} ${url}`;
    if (!declared.has(key)) throw new Error(`REST route is missing an access rule: ${verb} ${url}`);
  }
}

export function isReadRoute(method: string, url: string): boolean {
  if (method === "GET" && (url.startsWith("/api/admin/v1/") || url === "/api/config/admin-keys")) return true;
  if (method === "POST" && (url === "/api/admin/v1/permissions/preview" || url === "/api/admin/v1/card-access")) return true;
  return (routeRules.read as readonly string[]).includes(method + " " + url);
}
