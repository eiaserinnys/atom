import type { FastifyInstance } from "fastify";
import { cardVersions } from "../../services/history/card-versions.js";
import { InvalidInputError, versionConflictMessage } from "../../services/service-errors.js";
import { agentKeyPreHandler, requireAgentWriteScope } from "../agent-key-auth.js";
import { validateRequestIds } from "../service-errors-http.js";

function number(value: string) {
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 2147483647) throw new InvalidInputError("Invalid version");
  return Number(value);
}

export function registerVersions(app: FastifyInstance) {
  for (const prefix of ["", "/api"]) {
    const path = prefix + "/cards/:id/versions";
    const options = prefix ? { preHandler: [agentKeyPreHandler, requireAgentWriteScope, validateRequestIds] } : {};
    type Params = { id: string };
    app.get<{ Params: Params }>(path, options, req => cardVersions(req.params.id, req.mutationCaller).list());
    app.get<{ Params: Params & { version: string } }>(path + "/:version", options, req =>
      cardVersions(req.params.id, req.mutationCaller).open(number(req.params.version)));
    app.get<{ Params: Params & { left: string; right: string } }>(path + "/:left/compare/:right", options, req =>
      cardVersions(req.params.id, req.mutationCaller).compare(number(req.params.left), number(req.params.right)));
    app.post<{ Params: Params & { version: string }; Body: { expected_version: number } }>(
      path + "/:version/restore", options, async (req, reply) => {
        const expected = req.body?.expected_version;
        const { id, version } = req.params;
        const result = await cardVersions(id, req.mutationCaller).restore(number(version), expected);
        if (result?.conflict) return reply.code(409).send({
          error: "VERSION_CONFLICT", code: "VERSION_CONFLICT", current_version: result.actualVersion,
          message: versionConflictMessage(id, expected, result.actualVersion),
        });
        return result;
      });
    app.post<{ Params: Params & { entry: string } }>(path + "/:entry/move-back", options, req =>
      cardVersions(req.params.id, req.mutationCaller).moveBack(req.params.entry));
  }
}
