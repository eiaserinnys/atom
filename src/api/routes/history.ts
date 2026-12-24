import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { getDb } from "../../db/client.js";
import { requireRole } from "../config/policy.js";

const filters = z.object({
  subject: z.string().regex(/^(user|key):/).optional(),
  node: z.string().uuid().optional(),
  kind: z.enum(["change", "permission", "sign_in", "refused", "read"]).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

const columns = ["occurred_at", "kind", "action", "result", "user_id", "user_name",
  "key_id", "key_name", "node_id"] as const;

function csvCell(value: unknown): string {
  const raw = value instanceof Date ? value.toISOString() : String(value ?? "");
  const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(raw) ? "'" + raw : raw;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export const historyRoutes: FastifyPluginAsync = async app => {
  app.addHook("preHandler", async (req, reply) => {
    if (req.headers["x-api-key"]) {
      return reply.code(403).send({ error: "Admin access required" });
    }
    requireRole(req, reply, "admin");
  });

  for (const path of ["/api/config/history", "/api/config/history.csv"]) {
    app.get(path, async (req, reply) => {
      const parsed = filters.safeParse(req.query);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid history filters" });
      const { subject, node, kind, from, to } = parsed.data;
      const clauses: string[] = [];
      const values: string[] = [];
      const add = (column: string, operator: string, value: string) => {
        clauses.push(`${column} ${operator} $${values.push(value)}`);
      };
      if (subject) {
        const [type, id, extra] = subject.split(":");
        if (extra !== undefined || !z.string().uuid().safeParse(id).success) {
          return reply.code(400).send({ error: "Invalid history subject" });
        }
        add(type === "user" ? "user_id" : "key_id", "=", id);
      }
      if (node) {
        clauses.push(`node_id IN (WITH RECURSIVE branch(id) AS (
          SELECT CAST($${values.push(node)} AS ${getDb().dbType === "postgres" ? "uuid" : "text"})
          UNION SELECT t.id FROM tree_nodes t JOIN branch b ON t.parent_node_id = b.id
        ) SELECT id FROM branch)`);
      }
      if (kind) add("kind", "=", kind);
      if (from) add("occurred_at", ">=", new Date(from).toISOString());
      if (to) add("occurred_at", "<=", new Date(to).toISOString());
      const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
      const { rows } = await getDb().query(
        `SELECT id, ${columns.join(", ")} FROM history_entries ${where} ORDER BY occurred_at DESC, id DESC`, values,
      );
      if (!path.endsWith(".csv")) return { entries: rows };
      const csv = [columns.join(","), ...rows.map(row => columns.map(column => csvCell(row[column])).join(","))];
      return reply.type("text/csv; charset=utf-8")
        .header("Content-Disposition", 'attachment; filename="atom-history.csv"')
        .send(csv.join("\r\n") + "\r\n");
    });
  }
};
