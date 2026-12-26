import { createHash } from "crypto";
import bcrypt from "bcryptjs";
import type { FastifyReply, FastifyRequest } from "fastify";

import { getDb } from "../db/client.js";
import { findActiveAgents, type Agent } from "../db/queries/agents.js";
import { findUserById } from "../db/queries/users.js";
import { isAuthBypassEnabled } from "./auth-mode.js";
import { toJwtUser, verifyAccessToken } from "./access-token.js";

/**
 * Agent key (x-api-key) verification with a per-process cache of keys that
 * already passed bcrypt.
 *
 * bcrypt is deliberately slow (~0.4s per compare at cost 10, pure-JS
 * bcryptjs, CPU-bound), and every agent request used to pay it. The active
 * agents are still read from the DB on every request; only the bcrypt compare
 * is skipped for a key whose sha256 digest was verified before.
 *
 * Invalidation is the DB cross-check: a cached entry is honored only while an
 * active agent with the same agent_id still has the exact secret_hash that
 * the key was verified against. Reissuing a secret or deactivating the agent
 * therefore rejects the old key on its very next request, in any process.
 * `clear()` is called by the agent config routes as well, so entries of
 * retired secrets do not linger in memory.
 *
 * Failed keys are never cached.
 */
export interface AgentKeyVerifierDeps {
  findActiveAgents(): Promise<Agent[]>;
  compareSecret(secret: string, secretHash: string): Promise<boolean>;
}

export interface AgentKeyVerifier {
  /** The active agent owning `secret`, or null. */
  verify(secret: string): Promise<Agent | null>;
  /** Drop every cached key; the next request of each key runs bcrypt again. */
  clear(): void;
}

interface VerifiedKey {
  agent_id: string;
  secret_hash: string;
}

function digestOf(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function createAgentKeyVerifier(deps: AgentKeyVerifierDeps): AgentKeyVerifier {
  const verified = new Map<string, VerifiedKey>();

  return {
    async verify(secret) {
      const agents = await deps.findActiveAgents();
      const digest = digestOf(secret);

      const cached = verified.get(digest);
      if (cached) {
        const agent = agents.find(
          (a) => a.agent_id === cached.agent_id && a.secret_hash === cached.secret_hash
        );
        if (agent) return agent;
        verified.delete(digest);
      }

      const agent =
        (
          await Promise.all(
            agents.map(async (a) => ((await deps.compareSecret(secret, a.secret_hash)) ? a : null))
          )
        ).find((a): a is Agent => a !== null) ?? null;
      if (agent) {
        verified.set(digest, { agent_id: agent.agent_id, secret_hash: agent.secret_hash });
      }
      return agent;
    },

    clear() {
      verified.clear();
    },
  };
}

/** The process-wide verifier shared by the card API and the MCP endpoint. */
export const agentKeyVerifier: AgentKeyVerifier = createAgentKeyVerifier({
  findActiveAgents: () => findActiveAgents(getDb()),
  compareSecret: (secret, secretHash) => bcrypt.compare(secret, secretHash),
});

/** Fastify preHandler for routes authenticated by an agent key. */
export async function agentKeyPreHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const secret = req.headers["x-api-key"] as string | undefined;
  if (!secret) {
    const authorization = req.headers.authorization;
    const token = typeof authorization === "string"
      ? authorization.match(/^Bearer\s+(\S+)$/i)?.[1]
      : undefined;
    if (!token) return reply.code(401).send({ error: "x-api-key header required" });

    const payload = await verifyAccessToken(token);
    if (!payload) return reply.code(401).send({ error: "Unauthorized" });

    const user = payload.id === "bypass" && isAuthBypassEnabled()
      ? {
          id: "bypass",
          access_scope: "all" as const,
          email: "bypass@local",
          display_name: "Bypass Admin",
          role: "admin" as const,
          is_active: true,
        }
      : await findUserById(getDb(), payload.id);
    if (!user?.is_active) return reply.code(401).send({ error: "Unauthorized" });

    req.jwtUser = toJwtUser(user, payload);
    req.agentScope = user.role === "admin" || user.role === "editor" ? "write" : "read";
    if (user.id !== "bypass") {
      req.mutationCaller = { subject: "user", id: user.id, accessScope: user.role === "admin" ? "all" : user.access_scope ?? "all", canWrite: req.agentScope === "write" };
    }
    if (req.mutationCaller?.accessScope === "branches") {
      req.branchCaller = req.mutationCaller;
    }
    return;
  }
  const auth = await resolveAgentKey(secret);
  if (!auth) return reply.code(401).send({ error: "Unauthorized" });
  req.agentScope = auth.scope;
  req.agentId = auth.agentId;
  req.mutationCaller = auth.caller;
  if (auth.caller.accessScope === "branches") req.branchCaller = auth.caller;
}

export function agentCaller(agent: Agent) {
  if (agent.owner_user_id) throw new Error("Owner lookup required");
  return { subject: "key", id: agent.id, accessScope: agent.access_scope ?? "all", canWrite: agent.scope === "write" } as const;
}

export async function resolveAgentKey(secret: string) {
  const agent = await agentKeyVerifier.verify(secret);
  if (!agent) return null;
  const agentId = agent.agent_id;
  if (!agent.owner_user_id) return { agentId, scope: agent.scope, caller: agentCaller(agent) };

  const owner = await findUserById(getDb(), agent.owner_user_id);
  if (!owner?.is_active) return null;
  const canWrite = agent.scope === "write" && (owner.role === "admin" || owner.role === "editor");
  const caller = {
    subject: "user", id: owner.id, keyId: agent.id, canWrite,
    accessScope: owner.role === "admin" ? "all" : owner.access_scope ?? "all",
  } as const;
  return { agentId, scope: canWrite ? "write" : "read", caller } as const;
}

export async function hasOwnedKey(req: FastifyRequest) {
  const secret = req.headers["x-api-key"];
  return typeof secret === "string" && (await resolveAgentKey(secret))?.caller.subject === "user";
}

export async function requireAgentWriteScope(req: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  if (req.agentScope === "write") return;
  const route = `${req.method} ${req.routeOptions.url}`;
  const error = req.jwtUser
    ? `This account is ${req.jwtUser.role}, so the write route ${route} is disabled. Use an account with the editor or admin role.`
    : `This API key has read scope, so the write route ${route} is disabled. Use an API key with write scope.`;
  return reply.code(403).send({ error, code: "INSUFFICIENT_SCOPE" });
}
