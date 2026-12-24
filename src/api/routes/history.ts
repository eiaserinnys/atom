import { Readable } from "node:stream";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { getDb } from "../../db/client.js";
import { requireRole } from "../config/policy.js";

import { historyDays } from "../../services/history/writer.js";

const PAGE_SIZE = 50;
const EXPORT_BATCH_SIZE = 500;

const cursorSchema = z.tuple([z.string().max(64).refine(value => Number.isFinite(Date.parse(value))), z.string().uuid()]);
type Cursor = z.infer<typeof cursorSchema>;

const filters = z.object({
  cursor: z.string().max(256).optional(),
  subject: z.string().regex(/^(user|key):/).optional(),
  node: z.string().uuid().optional(),
  kind: z.enum(["change", "permission", "sign_in", "refused", "read"]).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

const columns = ["occurred_at", "kind", "action", "result", "user_id", "user_name",
  "key_id", "key_name", "node_id", "node_title", "detail"] as const;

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
      const { subject, node, kind, from, to, cursor } = parsed.data;
      const db = getDb();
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
          SELECT CAST($${values.push(node)} AS ${db.dbType === "postgres" ? "uuid" : "text"})
          UNION SELECT t.id FROM tree_nodes t JOIN branch b ON t.parent_node_id = b.id
        ) SELECT id FROM branch)`);
      }
      if (kind) add("kind", "=", kind);
      if (from) add("occurred_at", ">=", new Date(from).toISOString());
      if (to) add("occurred_at", "<=", new Date(to).toISOString());
      async function fetchPage(after: Cursor | undefined, limit: number) {
        const args = [...values];
        const conditions = [...clauses];
        if (after) {
          conditions.push(`(occurred_at, id) < ($${args.push(after[0])}, $${args.push(after[1])})`);
        }
        const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
        const { rows } = await db.query(
          `SELECT id, ${columns.filter(column => column !== "node_title").join(", ")},
                  (SELECT c.title FROM tree_nodes n JOIN cards c ON c.id = n.card_id
                   WHERE n.id = history_entries.node_id) AS node_title,
                  CAST(occurred_at AS TEXT) AS cursor_time
           FROM history_entries ${where} ORDER BY occurred_at DESC, id DESC LIMIT ${limit}`, args,
        );
        return rows;
      }

      if (!path.endsWith(".csv")) {
        let after: Cursor | undefined;
        if (cursor) {
          try {
            after = cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
          } catch {
            return reply.code(400).send({ error: "Invalid history cursor" });
          }
        }
        const rows = await fetchPage(after, PAGE_SIZE + 1);
        const page = rows.slice(0, PAGE_SIZE);
        const last = page.at(-1);
        const nextCursor = rows.length > PAGE_SIZE && last
          ? Buffer.from(JSON.stringify([last.cursor_time, last.id])).toString("base64url")
          : null;
        return { enabled: historyDays() !== undefined, entries: page.map(({ cursor_time: _cursorTime, ...entry }) => entry), nextCursor };
      }

      async function* csv() {
        yield columns.join(",") + "\r\n";
        let after: Cursor | undefined;
        while (true) {
          const rows = await fetchPage(after, EXPORT_BATCH_SIZE);
          if (!rows.length) break;
          yield rows.map(row => columns.map(column => csvCell(row[column])).join(",")).join("\r\n") + "\r\n";
          if (rows.length < EXPORT_BATCH_SIZE) break;
          const last = rows.at(-1)!;
          after = [last.cursor_time, last.id];
        }
      }
      return reply.type("text/csv; charset=utf-8")
        .header("Content-Disposition", 'attachment; filename="atom-history.csv"')
        .send(Readable.from(csv()));
    });
  }
};
