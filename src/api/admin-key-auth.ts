import { hasOwnedKey } from "./agent-key-auth.js";
import type { FastifyRequest, FastifyReply } from "fastify";
import { getDb } from "../db/client.js";
import { adminKeyPrefix, authenticateAdminKey } from "../db/queries/admin-keys.js";

declare module "fastify" {
  interface FastifyRequest {
    adminKey?: { id: string; name: string };
  }
}

function bearer(req: FastifyRequest) {
  return req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
}

export async function rejectAdminKeyOutsideApi(req: FastifyRequest, reply: FastifyReply) {
  if (req.routeOptions.url?.startsWith("/api/admin/v1/")) return;
  const key = req.headers["x-api-key"];
  if (bearer(req)?.startsWith(adminKeyPrefix) || (typeof key === "string" && key.startsWith(adminKeyPrefix))) {
    return reply.code(401).send({ error: "Admin key is restricted to the admin API" });
  }
}

export async function requireAdminKey(req: FastifyRequest, reply: FastifyReply) {
  const secret = bearer(req);
  const key = secret && await authenticateAdminKey(getDb(), secret);
  if (!key && await hasOwnedKey(req)) return reply.code(403).send({ error: "Admin key required" });
  if (!key) return reply.code(401).send({ error: "Admin key required" });
  req.adminKey = key;
}
