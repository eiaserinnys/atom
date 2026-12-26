import { selectCardsByIds } from "../../db/queries/cards.js";
import { getDb } from "../../db/client.js";
import { readDatabase } from "../access/read-database.js";
import type { BranchCaller } from "../access/branch-access.js";
import { randomUUID } from "node:crypto";
import type { JevMeaningPayload, JevMeaningResponse, JevSearchInput, JevSearchObserver, JevSearchResponse, JevSearchStatus, JevSearchStopReason } from "../../shared/jev-search.js";
import type { SearchFilters, SearchResult, TreeOutline, TreeNodeWithCard } from "../../shared/types.js";
import { getNode, getTreeOutline } from "../tree.service.js";
import { searchCards } from "../search.service.js";
import { JevClient, JevError } from "./client.js";
import { JevSearchConfigError, JevSearchRequestError, JEV_SEARCH_POLICY, normalizeJevSearchInput, policyView, readJevServerConfig, type JevSearchPolicy } from "./config.js";
import { recordSelection } from "./catalog.js";
import { meaningAuditRequest } from "./audit.js";
import { buildContentPayload, buildStructurePayload, buildSufficiencyPayload, JevAnswerError, noul, selectFeedCards, takePayloadBatch } from "./prompts.js";
import { JevRunError, JevRunTrace } from "./run.js";
import { JevSearchCatalog, type SearchCandidate } from "./discovery.js";
import { tryAcquireJevRunSlot } from "./run-slots.js";

export interface JevSearchDependencies {
  getNode(nodeId: string): Promise<TreeNodeWithCard | null>;
  getTreeOutline(nodeId: string | null, depth: number, excerptChars: number): Promise<TreeOutline | null>;
  flaggedCards?(ids: string[]): Promise<Set<string>>;
  searchCards(filters: SearchFilters): Promise<SearchResult[]>;
  judge(payload: JevMeaningPayload, signal?: AbortSignal): Promise<JevMeaningResponse>;
  policy?: JevSearchPolicy;
}

interface ScoredContent { candidate: SearchCandidate; score: number }

export async function searchWithJev(rawInput: JevSearchInput, deps: JevSearchDependencies, callerSignal?: AbortSignal, observer?: JevSearchObserver): Promise<JevSearchResponse> {
  const policy = deps.policy ?? JEV_SEARCH_POLICY;
  const input = normalizeJevSearchInput(rawInput, policy);
  const releaseSlot = tryAcquireJevRunSlot(policy.maxConcurrentRuns);
  if (!releaseSlot) throw new JevSearchRequestError("Jev search is at its concurrent run limit.", "JEV_SEARCH_BUSY", 429);
  const startedAt = new Date().toISOString();
  const controller = new AbortController();
  let cancelled = callerSignal?.aborted ?? false;
  let timedOut = false;
  let finished = false;
  let finalizing = false;
  let settleStopped!: () => void;
  const stoppedSignal = new Promise<void>(resolve => { settleStopped = resolve; });
  const markFinished = () => {
    if (finished) return;
    finished = true;
    controller.abort();
    settleStopped();
  };
  const onCallerAbort = () => { cancelled = true; markFinished(); };
  if (callerSignal && !callerSignal.aborted) callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  if (cancelled) markFinished();
  const timeout = setTimeout(() => { timedOut = true; markFinished(); }, policy.runTimeoutMs);
  timeout.unref?.();
  const stopped = () => finished || cancelled || timedOut || callerSignal?.aborted === true;
  const traceObserver: JevSearchObserver | undefined = observer
    ? event => { if (!finished || finalizing) observer(event); }
    : undefined;
  const run = new JevRunTrace(randomUUID(), stopped, traceObserver);
  const catalog = new JevSearchCatalog(deps, run, policy, input.root_node_id);
  const scored: ScoredContent[] = [];
  let status: JevSearchStatus = "complete";
  let stopReason: JevSearchStopReason = null;
  let error: JevSearchResponse["error"] = null;
  let lastSufficientRefs = "";
  let widened = false;
  let emittedRun = false;

  const judgePayload = async (stage: "structure_noul" | "content_noul" | "sufficiency_noul", batch: SearchCandidate[], payload: JevMeaningPayload): Promise<{ scores: number[]; frontier: SearchCandidate[] } | null> => {
    if (stopped()) return null;
    if (run.jevCalls >= policy.maxJevCalls) { run.limitCode = "CALL_BUDGET"; return null; }
    run.jevCalls += 1;
    const step = run.start(stage, batch.map(c => c.ref));
    const call = run.beginCall(step, stage, batch.length, meaningAuditRequest(payload));
    let response: JevMeaningResponse | undefined;
    try {
      response = await deps.judge(payload, controller.signal);
      if (finished) return null;
      if (stopped()) {
        run.finish(step, call, { completedAt: new Date().toISOString(), response, disposition: "skipped" });
        return null;
      }
      const keys = stage === "sufficiency_noul" ? ["sufficiency_0"] : batch.map((_c, i) => `${stage === "structure_noul" ? "structure" : "content"}_${i}`);
      const scores = keys.map(key => noul(response as JevMeaningResponse, key));
      const frontier: SearchCandidate[] = [];
      if (stage === "sufficiency_noul") {
        step.sufficiency_score = scores[0];
        step.sufficiency_threshold = policy.sufficiencyThreshold;
      } else {
        step.decisions = batch.map((candidate, i) => ({ ref: candidate.ref, question_key: keys[i], score: scores[i],
          action: stage === "content_noul" ? "content_scored" : scores[i] >= policy.structureThreshold ? "queued" : "pruned", reused_from_ref: null }));
        if (stage === "structure_noul") batch.forEach((candidate, index) => {
          candidate.structureScore = scores[index];
          if (scores[index] >= policy.structureThreshold && catalog.open(candidate, step)) frontier.push(candidate);
        });
      }
      run.finish(step, call, { completedAt: new Date().toISOString(), response });
      return { scores, frontier };
    } catch (cause) {
      if (finished) return null;
      if (stopped()) { run.finish(step, call, { completedAt: null, disposition: "skipped" }); return null; }
      const failure = safeJevFailure(cause);
      run.finish(step, call, { completedAt: new Date().toISOString(), response, error: failure, disposition: "error" });
      throw new JevRunError(failure.code, failure.message);
    }
  };

  const judgeHop = async (): Promise<{ frontier: SearchCandidate[]; hits: SearchCandidate[] }> => {
    const jobs: Array<{ stage: "structure_noul" | "content_noul"; batch: SearchCandidate[]; payload: JevMeaningPayload }> = [];
    for (const [stage, pool] of [["structure_noul", catalog.structures], ["content_noul", catalog.content]] as const) {
      const pending = [...pool];
      while (pending.length) {
        const build = (items: SearchCandidate[]) => stage === "structure_noul" ? buildStructurePayload(input.query, input.context, items, "read") : buildContentPayload(input.query, input.context, items);
        const batch = takePayloadBatch(pending.slice(0, policy.batchCandidates), policy.payloadMaxChars, build);
        jobs.push({ stage, batch, payload: build(batch) });
        pending.splice(0, batch.length);
      }
    }
    catalog.structures = [];
    catalog.content = [];
    let cursor = 0;
    let failure: unknown;
    const scoresByJob: Array<{ scores: number[]; frontier: SearchCandidate[] } | null> = [];
    await Promise.all(Array.from({ length: Math.min(policy.maxParallelJevCalls, jobs.length) }, async () => {
      while (cursor < jobs.length && !stopped() && !run.limitCode && !failure) {
        const index = cursor++;
        const job = jobs[index];
        try { scoresByJob[index] = await judgePayload(job.stage, job.batch, job.payload); }
        catch (cause) { failure = cause; }
      }
    }));
    if (finished) return { frontier: [], hits: [] };
    const frontier: SearchCandidate[] = catalog.rootFrontier.splice(0), hits: SearchCandidate[] = [];
    jobs.forEach((job, index) => {
      const result = scoresByJob[index];
      if (!result) return;
      const scores = result.scores;
      frontier.push(...result.frontier);
      job.batch.forEach((candidate, i) => {
        if (job.stage === "content_noul") {
          scored.push({ candidate, score: scores[i] });
          if (scores[i] >= policy.structureThreshold) hits.push(candidate);
        }
      });
    });
    if (failure) throw failure;
    return { frontier, hits };
  };

  const sufficient = async (): Promise<boolean> => {
    if (run.limitCode || stopped()) return false;
    const selected = selectFeedCards(scored.map(item => ({ ...item, order: item.candidate.discoveryOrder })),
      { scoreFloor: policy.scoreFloor, structureThreshold: policy.structureThreshold, relativeScoreDelta: policy.relativeScoreDelta, maxResults: input.limit });
    if (!selected.length || selected[0].score < policy.structureThreshold) return false;
    const refs = selected.map(item => item.candidate.ref).join(",");
    if (refs === lastSufficientRefs) return false;
    lastSufficientRefs = refs;
    const candidates = selected.map(item => item.candidate);
    const scores = await judgePayload("sufficiency_noul", candidates, buildSufficiencyPayload(input.query, input.context, candidates));
    return scores !== null && scores.scores[0] >= policy.sufficiencyThreshold;
  };

  const execute = async (): Promise<void> => {
    if (finished) return;
    try {
      if (input.root_node_id) {
        let root: TreeNodeWithCard | null;
        try { root = await deps.getNode(input.root_node_id); }
        catch {
          if (finished) return;
          throw new JevSearchRequestError("The search scope could not be read.", "JEV_ROOT_READ_FAILED", 502);
        }
        if (finished) return;
        if (!stopped()) {
          if (!root) throw new JevSearchRequestError("The search scope node was not found.", "JEV_ROOT_NOT_FOUND", 404);
          if (root.card.card_type !== "structure") throw new JevSearchRequestError("The search scope must be a structure node.", "JEV_ROOT_NOT_STRUCTURE", 400);
          catalog.rootPath = [root.card.title];
          catalog.rootPathNodeIds = [root.id];
        }
      }
      if (finished) return;
      observer?.({ event: "run", data: { schema_version: 2, engine: "jev", run_id: run.runId, query: input.query,
        root_node_id: input.root_node_id, exhaustive: input.exhaustive, started_at: startedAt, policy: policyView(policy) } });
      emittedRun = true;
      let frontier: SearchCandidate[] = [], hits: SearchCandidate[] = [];
      if (!stopped()) {
        await catalog.lexicalSeeds(input.query);
        if (finished) return;
        if (!run.limitCode && !stopped()) ({ frontier, hits } = await judgeHop());
        if (finished) return;
        if (await sufficient() && !input.exhaustive) stopReason = "sufficient";
        if (finished) return;
      }
      run.hop = 1;
      while (!stopReason && !stopped() && !run.limitCode) {
        const [commitParents, commitOutlines] = await Promise.all([
          catalog.prepareParents(hits), catalog.prepareOutlines(frontier),
        ]);
        if (finished) return;
        const parents = commitParents();
        commitOutlines();
        if (stopped() || run.limitCode) break;
        if (frontier.length === 0 && parents.length === 0) {
          const deferred = catalog.takeDeferred();
          if (deferred) {
            const commit = await catalog.prepareOutlines([deferred]);
            if (finished) return;
            commit();
          } else {
            if (widened) { stopReason = "exhausted"; break; }
            widened = true;
            const step = run.start("widen");
            step.widen_reason = run.hop === 1 ? "no_entry" : "frontier_empty";
            run.finish(step);
            const commit = await catalog.prepareOutlines([null]);
            if (finished) return;
            commit();
          }
        }
        if (stopped() || run.limitCode) break;
        const next = await judgeHop();
        if (finished) return;
        if (await sufficient() && !input.exhaustive) { stopReason = "sufficient"; break; }
        if (finished) return;
        frontier = [...next.frontier, ...parents];
        hits = next.hits;
        run.hop += 1;
      }
      if (stopped()) {
        status = timedOut ? "limited" : "cancelled";
        if (timedOut) run.limitCode = "RUN_TIME_LIMIT";
      } else if (run.limitCode) status = "limited";
    } catch (cause) {
      if (finished) return;
      if (stopped()) {
        status = timedOut ? "limited" : "cancelled";
        if (timedOut) run.limitCode = "RUN_TIME_LIMIT";
      } else if (cause instanceof JevSearchRequestError && !emittedRun) throw cause;
      else {
        status = "error";
        error = cause instanceof JevRunError ? { code: cause.code, message: cause.message } : { code: "JEV_SEARCH_FAILED", message: "Jev search failed." };
      }
    }
  };

  try {
    await Promise.race([execute(), stoppedSignal]);
  } finally {
    finished = true;
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", onCallerAbort);
    releaseSlot();
  }

  if (timedOut) {
    status = "limited";
    run.limitCode = "RUN_TIME_LIMIT";
  } else if (cancelled || callerSignal?.aborted) {
    status = "cancelled";
  }

  finalizing = true;
  try {
    if (!emittedRun) {
      observer?.({ event: "run", data: { schema_version: 2, engine: "jev", run_id: run.runId, query: input.query,
        root_node_id: input.root_node_id, exhaustive: input.exhaustive, started_at: startedAt, policy: policyView(policy) } });
      emittedRun = true;
    }
    let results: JevSearchResponse["results"] = [];
    if (status === "complete" || status === "limited") {
      const selection = run.start("selection", scored.map(item => item.candidate.ref));
      results = recordSelection(selection, scored, input.limit, policy);
      if (deps.flaggedCards && results.length) {
        const flagged = await deps.flaggedCards(results.map(r => r.card_id));
        const refs = new Map(results.map((r, index) => [r.card_id, selection.selected_refs![index]]));
        const rank = (r: SearchResult & { score: number }) => r.score * (r.may_be_out_of_date ? 0.5 : 1);
        results = results.map(r => ({ ...r, may_be_out_of_date: flagged.has(r.card_id) }))
          .sort((a, b) => rank(b) - rank(a));
        selection.selected_refs = results.map(r => refs.get(r.card_id)!);
      }
      run.finish(selection);
    }
    if (status === "limited") error = { code: run.limitCode ?? "RUN_TIME_LIMIT", message: run.limitCode === "CALL_BUDGET" ? "Jev search reached its call budget." : run.limitCode === "CANDIDATE_LIMIT" ? "Jev search reached its candidate limit." : "Jev search reached its time limit." };
    if (status === "cancelled") error = { code: "CANCELLED", message: "Jev search was cancelled." };
    if (status !== "complete") stopReason = null;
    const completedAt = new Date().toISOString();
    const terminal = run.start("run_terminal", [], completedAt);
    terminal.completed_at = completedAt;
    terminal.terminal_status = status;
    terminal.terminal_code = error?.code ?? null;
    terminal.stop_reason = stopReason;
    run.finish(terminal);
    const stableResults = structuredClone(results);
    const stableError = error ? { ...error } : null;
    const response: JevSearchResponse = {
      schema_version: 2, engine: "jev", run_id: run.runId, query: input.query, root_node_id: input.root_node_id, exhaustive: input.exhaustive,
      status, complete: status === "complete", stop_reason: stopReason, started_at: startedAt, completed_at: completedAt,
      policy: policyView(policy), results: stableResults,
      trace: structuredClone({ candidates: run.candidates, steps: run.steps, calls: [...run.calls].sort((a, b) => a.seq - b.seq) }), error: stableError,
    };
    observer?.({ event: "done", data: { status, complete: response.complete, stop_reason: stopReason, completed_at: completedAt,
      results: structuredClone(stableResults), error: stableError ? { ...stableError } : null } });
    return response;
  } finally {
    finalizing = false;
  }
}

export async function runConfiguredJevSearch(input: JevSearchInput, signal?: AbortSignal, observer?: JevSearchObserver, caller?: BranchCaller): Promise<JevSearchResponse> {
  let config;
  try { config = readJevServerConfig(); }
  catch (cause) {
    if (cause instanceof JevSearchConfigError) throw new JevSearchRequestError(cause.message, cause.code, 503);
    throw cause;
  }
  const client = new JevClient(config.baseUrl, config.apiKey);
  const db = readDatabase(getDb(), caller);
  return searchWithJev(input, {
    getNode: nodeId => getNode(nodeId, db),
    getTreeOutline: (nodeId, depth, excerptChars) => getTreeOutline(nodeId, depth, excerptChars, db),
    // Keep seed discovery and selection independent of the final display order.
    searchCards: filters => searchCards(filters, caller, false),
    flaggedCards: async ids => new Set((await selectCardsByIds(db, ids))
      .filter(card => card.may_be_out_of_date).map(card => card.id)),
    judge: client.judge.bind(client),
  }, signal, observer);
}

function safeJevFailure(error: unknown): { code: string; message: string } {
  if (error instanceof JevAnswerError) return { code: error.code, message: "Jev response did not include a valid score for every candidate." };
  if (error instanceof JevError) return { code: error.code, message: error.message };
  return { code: "JEV_JUDGMENT_FAILED", message: "Jev judgment failed." };
}
