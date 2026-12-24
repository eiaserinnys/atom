import { randomUUID } from "node:crypto";
import { setDb } from "../../src/db/client.js";
import { insertUser } from "../../src/db/queries/users.js";
import { insertAgent } from "../../src/db/queries/agents.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTreeTools } from "../../src/mcp/tools/tree_tools.js";
import { selectNodeById } from "../../src/db/queries/tree.js";
import { createCard } from "../../src/services/card.service.js";
import { readDatabase } from "../../src/services/access/read-database.js";
import { deleteNode, getNode } from "../../src/services/tree.service.js";
import { nodeAccessLevel, type BranchCaller } from "../../src/services/access/branch-access.js";
import { decideMoveRequest, listMoveRequests, requestNodeMove } from "../../src/services/move-request.service.js";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("move requests on %s", backend => {
  test("enforces creator, recipient, stale branch and single-move rules", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const person = async (email: string): Promise<BranchCaller> => {
        const { id } = await insertUser(db, { email, role: "editor" });
        await db.query("UPDATE users SET access_scope = 'branches' WHERE id = $1", [id]);
        return { subject: "user", id, accessScope: "branches", canWrite: true };
      };
      const creator = await person("creator@example.test");
      const approver = await person("approver@example.test");
      const outsider = await person("outsider@example.test");
      const card = async (title: string, parent_node_id: string | null = null, owner?: BranchCaller) => (
        await createCard({ title, card_type: "knowledge", parent_node_id }, undefined,
          owner ? { ...owner, accessScope: "all" } : undefined)
      ).node_id;
      const grant = (node: string, caller: BranchCaller, level: "read" | "write") => db.query(
        "INSERT INTO branch_grants (id, node_id, user_id, level) VALUES ($1, $2, $3, $4)",
        [randomUUID(), node, caller.id, level],
      );

      const home = await card("Original branch");
      const destination = await card("Destination");
      const hidden = await card("Hidden destination");
      const node = await card("Requested branch", home, creator);
      await grant(home, creator, "write");
      await grant(destination, creator, "read");
      await grant(destination, approver, "write");
      await grant(home, outsider, "read");

      await expect(requestNodeMove(node, hidden, creator)).rejects.toMatchObject({ statusCode: 404 });
      await expect(requestNodeMove(await card("Someone else's card", home), destination, creator))
        .rejects.toMatchObject({ statusCode: 403 });
      const mixed = await card("Mixed owners", home, creator);
      await card("Someone else's child", mixed);
      await expect(requestNodeMove(mixed, destination, creator)).rejects.toMatchObject({ statusCode: 403 });

      let pending = await requestNodeMove(node, destination, creator);
      expect((await listMoveRequests(creator)).requests[0]).toMatchObject({ can_cancel: true, can_decide: false });
      expect((await listMoveRequests(approver)).requests[0]).toMatchObject({
        can_decide: true, requester_label: "creator@example.test", node_id: null,
        source_title: "Requested branch", source_parent_title: null, source_path: [],
      });
      expect(await getNode(node, readDatabase(db, approver))).toBeNull();
      await grant(node, approver, "read");
      expect((await listMoveRequests(approver)).requests[0]).toMatchObject({
        node_id: node, source_path: ["Requested branch"], source_parent_title: null,
      });
      expect(await getNode(node, readDatabase(db, approver))).not.toBeNull();
      await db.query("DELETE FROM branch_grants WHERE node_id = $1 AND user_id = $2", [node, approver.id]);
      await db.query("UPDATE branch_grants SET level = 'read' WHERE node_id = $1 AND user_id = $2", [home, creator.id]);
      await db.query("UPDATE branch_grants SET level = 'write' WHERE node_id = $1 AND user_id = $2", [destination, creator.id]);
      await expect(decideMoveRequest(pending.id, "approved", creator)).rejects.toMatchObject({
        statusCode: 403, message: "Another person must approve this move request",
      });
      expect((await selectNodeById(db, node))?.parent_node_id).toBe(home);
      expect((await listMoveRequests(creator)).requests[0]).toMatchObject({ status: "pending", can_decide: false });
      await db.query("UPDATE branch_grants SET level = 'write' WHERE node_id = $1 AND user_id = $2", [home, creator.id]);
      await db.query("UPDATE branch_grants SET level = 'read' WHERE node_id = $1 AND user_id = $2", [destination, creator.id]);
      expect(await decideMoveRequest(pending.id, "cancelled", creator)).toMatchObject({ status: "cancelled" });

      pending = await requestNodeMove(node, destination, creator);
      expect(await decideMoveRequest(pending.id, "rejected", approver)).toMatchObject({ status: "rejected" });
      expect((await selectNodeById(db, node))?.parent_node_id).toBe(home);

      pending = await requestNodeMove(node, destination, creator);
      await db.query("UPDATE branch_grants SET level = 'read' WHERE node_id = $1 AND user_id = $2", [destination, approver.id]);
      await expect(decideMoveRequest(pending.id, "approved", approver))
        .rejects.toThrow("Write access is needed");
      expect((await selectNodeById(db, node))?.parent_node_id).toBe(home);
      await db.query("UPDATE branch_grants SET level = 'write' WHERE node_id = $1 AND user_id = $2", [destination, approver.id]);

      const foreignChild = await card("New child", node);
      expect(await decideMoveRequest(pending.id, "approved", approver))
        .toMatchObject({ status: "closed", reason: "The branch creator rule no longer holds" });
      expect((await selectNodeById(db, node))?.parent_node_id).toBe(home);
      await deleteNode(foreignChild);

      const deleted = await card("Deleted", home, creator);
      const deletedRequest = await requestNodeMove(deleted, destination, creator);
      await deleteNode(deleted);
      expect(await decideMoveRequest(deletedRequest.id, "approved", approver))
        .toMatchObject({ status: "closed", reason: "The card home no longer exists" });

      pending = await requestNodeMove(node, destination, creator);
      const historySetting = process.env.HISTORY_DAYS;
      process.env.HISTORY_DAYS = "7";
      const approvals = [approver, approver].map(person => decideMoveRequest(pending.id, "approved", person));
      const results = await Promise.allSettled(approvals).finally(() => {
        if (historySetting === undefined) delete process.env.HISTORY_DAYS;
        else process.env.HISTORY_DAYS = historySetting;
      });
      const { rows: history } = await db.query(
        "SELECT kind, node_id, user_id, result FROM history_entries WHERE action = 'approve_move_request'",
      );
      expect(history).toEqual([{ kind: "change", node_id: node, user_id: approver.id, result: "ok" }]);
      expect(results).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: "fulfilled", value: expect.objectContaining({ status: "approved" }) }),
        expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ statusCode: 409 }) }),
      ]));
      expect((await selectNodeById(db, node))?.parent_node_id).toBe(destination);
      expect(await nodeAccessLevel(db, approver, node)).toBe("write");
      expect(await nodeAccessLevel(db, outsider, node)).toBe("none");

      const removedDestination = await card("Removed destination");
      await grant(removedDestination, creator, "read");
      const destinationRequest = await requestNodeMove(await card("Another branch", home, creator), removedDestination, creator);
      await deleteNode(removedDestination);
      expect((await listMoveRequests(creator)).requests).toContainEqual(expect.objectContaining({
        id: destinationRequest.id, status: "closed", reason: "The destination no longer exists",
      }));

      const key = await insertAgent(db, { agent_id: "request-key", secret_hash: "fixture-hash" });
      const keyCaller = { subject: "key", id: key.id, accessScope: "all", canWrite: true } as const;
      const keyNode = await card("Key-created card", home, keyCaller);
      const server = new McpServer({ name: "atom-test", version: "1.0.0" });
      const client = new Client({ name: "move-test", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      registerTreeTools(server, "write", keyCaller);
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        await db.query("UPDATE users SET access_scope = 'all'");
        const args = { node_id: keyNode, destination_node_id: destination };
        const result = await client.callTool({ name: "request_node_move", arguments: args });
        expect(result.isError).not.toBe(true);
        expect((await listMoveRequests(keyCaller)).requests).toEqual([
          expect.objectContaining({ node_id: keyNode, requester_kind: "key", can_decide: false }),
        ]);
        const inbox = await listMoveRequests({ ...approver, accessScope: "all" });
        expect(inbox.enabled).toBe(false);
        expect(inbox.requests).toContainEqual(expect.objectContaining({
          node_id: keyNode, requester_label: "request-key",
          source_path: ["Original branch", "Key-created card"], can_decide: true,
        }));
        const { tools } = await client.listTools();
        expect(tools.some(tool => /approve|reject|decide/.test(tool.name))).toBe(false);
        await expect(decideMoveRequest((await listMoveRequests(keyCaller)).requests[0].id, "approved", keyCaller))
          .rejects.toMatchObject({ statusCode: 403 });
      } finally {
        await client.close();
        await server.close();
      }
    });
  });
});
