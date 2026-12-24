import type { FastifyRequest } from "fastify";

export function withNodeAccess<T extends { access_level?: "read" | "write" }>(node: T, req: FastifyRequest): T {
  if (node.access_level) return node;
  const canWrite = req.mutationCaller?.canWrite ?? (req.jwtUser != null && req.jwtUser.role !== "viewer");
  return projectNodeAccess(node, canWrite);
}

export function projectNodeAccess<T extends { access_level?: "read" | "write" }>(node: T, canWrite: boolean): T {
  return { ...node, access_level: canWrite ? "write" : "read", placement_writable: canWrite, move_allowed: canWrite };
}
