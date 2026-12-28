// Recovery preserves the failed turn's repository effects and conversation.
// V1 aborts the failed request, waits, then appends a recovery prompt.

import type { QuotaBoundaryResolver } from "../availability/quota-state.ts";
import { parseMessageResetBoundary } from "../detection/reset-boundary.ts";
import type { Logger } from "../logging/logger.ts";
import {
  isModelAdmissible,
  resolveFallbackModel,
} from "../resolution/fallback-resolver.ts";
import type { SessionState } from "../state/session-state.ts";
import type { FallbackStore } from "../state/store.ts";
import type {
  ErrorCategory,
  ModelKey,
  PluginConfig,
  ReplayResult,
} from "../types.ts";
import {
  isRecord,
  messageInfo,
  messageParts,
  unwrapSdkData,
} from "../utils/type-guards.ts";
import { extractContextSummary } from "./context-summary.ts";
import { convertPartsForPrompt, type Part } from "./message-converter.ts";

// Narrow client surface used here. Tests stub via MockClient.
export interface OrchestratorClient {
  session: {
    messages(args: unknown): Promise<unknown>;
    abort(args: unknown): Promise<unknown>;
    synthetic?(args: unknown): Promise<unknown>;
    prompt(args: unknown): Promise<unknown>;
    // Detect child sessions from parentID in the session info envelope.
    get(args: unknown): Promise<unknown>;
  };
}

export interface ReplayTailArgs {
  sessionId: string;
  // The chain entry resolveFallbackModel selected. Committing session state
  // to `next` stays the orchestrator's job; the tail only moves the host
  // session onto it.
  next: ModelKey;
  // The entrance that triggered this replay. The V2 tail uses it to decide
  // whether the host re-drives the agent loop (classified failures approve
  // one host retry) or the plugin must abort the stalled turn (a TTFT
  // timeout leaves its request in flight). V1 never wires a tail, so this is
  // optional and ignored there.
  reason?: ErrorCategory;
}

/**
 * Host-specific replay tail. When provided, it replaces the V1
 * abort → wait → prompt sequence after the shared policy (lock, dedup,
 * cooldown, chain resolution, subagent short-circuit) has selected `next`.
 * OpenCode 2 has no revert and re-prompting would duplicate the user turn,
 * so its adapter supplies switchModel(next). On TTFT timeout it also calls
 * interrupt({resume:true}) to end the stalled turn; the next turn uses the
 * new model. A rejection is logged and reported as success:false — the
 * fallback bookkeeping is NOT advanced when
 * the tail fails.
 */
export type ReplayTail = (args: ReplayTailArgs) => Promise<void>;

export interface AttemptFallbackArgs {
  sessionId: string;
  reason: ErrorCategory;
  chain: ModelKey[];
  client: OrchestratorClient;
  store: FallbackStore;
  config: PluginConfig;
  logger: Logger;
  // sleepMs is a test seam — production passes undefined and uses setTimeout.
  sleepMs?: (ms: number) => Promise<void>;
  // A V1 child cannot recover by aborting and re-prompting: its parent
  // observes the cancellation as terminal. V2 can switch before the host retry.
  isSubagent?: boolean;
  // The failed model was a parent pin outside the child's configured ladder.
  failedModelPinned?: boolean;
  // A repeated V2 retry can use an already selected rung, but it cannot
  // cool a model, spend another rung, or hand the child back.
  keepSelectedOnly?: boolean;
  // When true, the failure belongs to a different agent than the session's
  // tracked agent (the compaction case): cool the failing model under
  // existing category rules and stop. No chain resolution, no replay tail,
  // no session state mutation — the parent session keeps its current rung,
  // lastServedModel, fallbackDepth, and TTFT timer exactly as they were.
  // Requires failedModel; used by handleFailureSignal's isolation branch.
  cooldownOnly?: boolean;
  // Model the failure signal itself attributes the request to — the
  // message's own model when the signal carries a message (message.updated
  // info carries providerID/modelID). The cooldown applies to THIS model:
  // state.currentModel can already have been advanced to the next chain
  // rung without that model ever serving a request (the subagent
  // short-circuit advances bookkeeping only), and cooling the advanced
  // model would bench a healthy model for a terminal error that belongs to
  // the previous one. Absent → the signal carries no model identity and
  // the cooldown falls back to the session's last-served model, then to
  // state.currentModel.
  failedModel?: ModelKey | null;
  // Per-agent blocked-model set (agents.<name>.blocked_models). The
  // rotation scan skips these entries so a blocked key inside the chain is
  // never rotated onto. Undefined when the agent has no blocklist or its
  // identity is unresolved — the blocklist is inactive in both cases.
  blocked?: ReadonlySet<ModelKey>;
  // Provider-level availability veto (Claude Max snapshot `unavailable`).
  // The rotation scan skips vetoed entries too, so the subagent
  // short-circuit and full recovery alike never advance a session onto a
  // provider the snapshot already knows is dead.
  unavailableVeto?: (key: ModelKey) => boolean;
  // Family-disjointness veto for agents opted into
  // family_disjoint_from_parent. The rotation scan skips candidates that
  // share the requesting parent's model family or have no family-map entry.
  // Undefined for non-opted-in agents — the scan is unchanged.
  familyVeto?: (key: ModelKey) => boolean;
  // Provider-reported quota boundary resolver. When wired, a quota_exhausted or
  // rate_limit failure consults it exactly once per invocation — one
  // refresh of the quota state cache plus one read — and a fresh boundary
  // replaces the category constant as the cooldown expiry. Null (stale,
  // malformed, absent, or refresh failure) keeps the constant. Undefined
  // on every path that is not the classified-failure dispatcher, so the
  // refresh subprocess can never enter routing decisions or TTFT handling.
  quotaBoundary?: QuotaBoundaryResolver;
  // Host-specific replay tail (see ReplayTail). Undefined → the V1
  // abort → wait → prompt sequence runs.
  replayTail?: ReplayTail;
  // Error text carried by the failing signal (bounded provider message plus
  // responseBody, or the session.status retry text). For quota_exhausted /
  // rate_limit failures whose provider-cache lookup yields no boundary, a
  // reset boundary parsed from this text replaces the category constant as
  // the cooldown expiry. Undefined on every other path.
  errorText?: string;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Cooldown duration for one failure: the per-category override when
 * configured, otherwise the default cooldownMs — and, for the
 * quota/rate-limit classes, a strictly-future provider-reported boundary
 * replaces the constant. Message-derived boundaries respect explicit user
 * caps; provider-cache boundaries remain uncapped.
 */
async function resolveCooldownMs(
  config: PluginConfig,
  reason: ErrorCategory,
  cooldownTarget: ModelKey | null,
  quotaBoundary?: QuotaBoundaryResolver,
  errorText?: string,
): Promise<number> {
  let cooldownMs = config.cooldownMsByCategory?.[reason] ?? config.cooldownMs;
  if (reason === "quota_exhausted" || reason === "rate_limit") {
    const boundary =
      cooldownTarget && quotaBoundary
        ? await quotaBoundary(cooldownTarget)
        : null;
    const now = Date.now();
    if (boundary === null) {
      const messageBoundary = parseMessageResetBoundary(errorText, now);
      if (messageBoundary !== null && messageBoundary > now) {
        const messageCooldownMs = messageBoundary - now;
        const userCap = config.messageBoundaryCapsByCategory?.[reason];
        cooldownMs =
          typeof userCap === "number" &&
          (Number.isFinite(userCap) || userCap === Number.POSITIVE_INFINITY) &&
          userCap >= 0
            ? Math.min(messageCooldownMs, userCap)
            : messageCooldownMs;
      }
    } else if (boundary > now) {
      cooldownMs = boundary - now;
    }
  }
  return cooldownMs;
}

function errorSummary(err: unknown): string {
  if (err instanceof Error) return err.name || "Error";
  return typeof err;
}

interface LastUserMessage {
  messageID: string | null;
  parts: Part[];
  agent: string | null;
}

// Walk messages newest-first; the most recent role=user message supplies
// the parts and agent for the recovery prompt. Returns null if not found.
function findLastUserMessage(messages: unknown[]): LastUserMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messageInfo(messages[i]);
    if (!info) continue;
    const role = info.role;
    if (role !== "user") continue;
    const id = info.id ?? info.messageID;
    const parts = messageParts(messages[i]);
    const agent = info.agent;
    return {
      messageID: typeof id === "string" ? id : null,
      parts,
      agent: typeof agent === "string" ? agent : null,
    };
  }
  return null;
}

async function readReplayMessages(
  client: OrchestratorClient,
  sessionId: string,
  logger: Logger,
): Promise<unknown[] | undefined> {
  try {
    const response = await client.session.messages({ path: { id: sessionId } });
    const data = unwrapSdkData(response);
    return Array.isArray(data) ? data : [];
  } catch (err) {
    logger.error("fallback.messages_failed", {
      sessionId,
      err: errorSummary(err),
    });
    return undefined;
  }
}

// Walks messages array AFTER lastUserMessageID and returns the latest
// assistant message ID with empty parts — i.e., the blank assistant shell
// OpenCode created before the LLM call failed. Used solely to enrich the
// fallback.success log so operators can correlate fallback events with
// `opencode-session-doctor`'s blank-row detection (SQL pattern: role=assistant
// AND finish IS NULL AND 0 parts).
//
// Defensive: any unexpected shape or throw degrades to `undefined` — the
// fallback flow must never block on log enrichment.
//
// Supports BOTH OpenCode message shapes:
//   - flat:    { id, role, parts }
//   - nested:  { info: { id, role }, parts }
function findOrphanCandidate(
  messages: unknown[],
  lastUserMessageID: string,
): string | undefined {
  try {
    let sawLastUser = false;
    let candidate: string | undefined;
    for (const item of messages) {
      if (!isRecord(item)) continue;
      const info = isRecord(item.info) ? item.info : item;
      const id = typeof info.id === "string" ? info.id : undefined;
      const role = typeof info.role === "string" ? info.role : undefined;
      const parts = Array.isArray(item.parts)
        ? item.parts
        : Array.isArray(info.parts)
          ? info.parts
          : [];
      if (!sawLastUser) {
        if (id === lastUserMessageID) sawLastUser = true;
        continue;
      }
      if (role === "assistant" && parts.length === 0 && id) {
        candidate = id; // latest wins (highest index after lastUser)
      }
    }
    return candidate;
  } catch {
    return undefined;
  }
}

export function parseModelKey(key: ModelKey): {
  providerID: string;
  modelID: string;
} {
  const i = key.indexOf("/");
  return {
    providerID: key.slice(0, i),
    modelID: key.slice(i + 1),
  };
}

/**
 * Commit session state after a successful replay: `next` was just dispatched,
 * so it becomes the model serving this session; later model-less failure
 * signals must attribute to it. originalModel records the pre-fallback model
 * only when one was known — an unknown current model leaves it null.
 * Also persists the routing marker ({served: next, original}) so a process
 * restarted after this turn can tell the persisted fallback pin from a
 * deliberate selection and return the session to its original.
 * The write is fail-open: a lost marker costs one resumed turn on the
 * fallback rung, never a wrong redirect.
 * An intended model is also persisted as {served: next, original: intended}
 * to the intent store under the same fail-open contract.
 */
function commitFallbackSuccess(
  state: SessionState,
  next: ModelKey,
  current: ModelKey | null,
  routing?: FallbackStore["routing"],
  intent?: FallbackStore["intent"],
  sessionId?: string,
): void {
  state.currentModel = next;
  state.lastServedModel = next;
  state.fallbackDepth += 1;
  state.lastFallbackAt = Date.now();
  if (!state.originalModel && current) state.originalModel = current;
  if (routing && sessionId) {
    void routing.writeMarker(sessionId, next, state.originalModel ?? next);
  }
  if (intent && sessionId && state.intendedModel)
    void intent.writeMarker(sessionId, next, state.intendedModel);
}

/**
 * attemptFallback hands back a child, switches the V2 model, or
 * executes the V1 abort→wait→prompt sequence. Returns
 * structured ReplayResult — never throws. All error paths log + release
 * the lock + return success:false with an error message.
 */
export async function attemptFallback(
  args: AttemptFallbackArgs,
): Promise<ReplayResult> {
  const { sessionId, reason, chain, client, store, config, logger } = args;
  const sleep = args.sleepMs ?? defaultSleep;

  if (!store.acquireLock(sessionId)) {
    logger.debug("fallback.skipped.locked", { sessionId, reason });
    return { success: false, error: "already processing" };
  }

  try {
    const state = store.sessions.get(sessionId);
    const current = state.currentModel;
    // Retry-hook identity deduplicates V2 child deliveries. A selected
    // child rung can recover inside the session-wide window. lastServedModel
    // records a host selection, not proof of which model sent the request.
    const selectedChildModel =
      args.isSubagent &&
      args.replayTail &&
      reason !== "ttft_timeout" &&
      args.failedModel &&
      current &&
      state.lastServedModel === current &&
      chain.includes(current)
        ? current
        : null;
    const childLeftFailedModel =
      selectedChildModel !== null && selectedChildModel !== args.failedModel;
    const handBackChild =
      args.isSubagent &&
      (!args.replayTail ||
        reason === "ttft_timeout" ||
        (args.failedModelPinned && !childLeftFailedModel));
    // A V2 retry on the newly switched root model is a new failure, not
    // a second report about the request that just sent us here.
    const failedSelectedRoot =
      !args.isSubagent &&
      args.replayTail &&
      args.failedModel &&
      args.failedModel === current &&
      current === state.lastServedModel;
    if (
      !selectedChildModel &&
      !failedSelectedRoot &&
      store.sessions.isInDedupWindow(sessionId, config.dedupWindowMs)
    ) {
      logger.debug("fallback.skipped.dedup", { sessionId, reason });
      return { success: false, error: "dedup window" };
    }

    let messages: unknown[] | undefined;
    // A queued timeout can outlive the turn it watched. Inspect the current
    // replay target BEFORE cooling a model or aborting a healthy native task.
    if (reason === "ttft_timeout" && !args.isSubagent && !args.replayTail) {
      messages = await readReplayMessages(client, sessionId, logger);
      if (!messages) return { success: false, error: "messages failed" };
      const lastUser = findLastUserMessage(messages);
      if (
        lastUser &&
        lastUser.parts.length > 0 &&
        lastUser.parts.every(
          (part) => isRecord(part) && part.type === "subtask",
        )
      ) {
        logger.debug("fallback.skipped.native_subtask", { sessionId, reason });
        return { success: false, error: "native subtask turn" };
      }
    }
    // Cooldown attribution — cool the model that actually served the
    // failing request, not whichever model session state currently names:
    //   1. Message-carrying signals name it directly (args.failedModel).
    //   2. Model-less signals fall back to the last-served model. The
    //      subagent short-circuit advances currentModel without a request
    //      being served on it, so a terminal error resurfacing afterwards
    //      (the transient session.error copy and the persisted
    //      message.updated copy dedup independently) would otherwise cool
    //      a model that never failed.
    //   3. currentModel remains the final fallback; on every path that did
    //      not skip serving it is the last-served model.
    const cooldownTarget = args.failedModel ?? state.lastServedModel ?? current;

    // Cross-agent isolation (the compaction case): cool the failing model
    // and stop before any chain work — the failing agent's call is not the
    // session's conversation, so the parent's rung, depth, TTFT timer, and
    // replay tail must stay untouched. Runs before the chain check on
    // purpose: the failing agent (compaction) usually has no chain of its
    // own, and "no chain" must not skip the cooldown.
    if (args.cooldownOnly) {
      const cooldownMs = await resolveCooldownMs(
        config,
        reason,
        cooldownTarget ?? null,
        args.quotaBoundary,
        args.errorText,
      );
      if (cooldownTarget) {
        await store.health.cooldown(cooldownTarget, cooldownMs, reason);
      }
      logger.debug("fallback.isolated_cooldown", {
        sessionId,
        model: cooldownTarget,
        reason,
        cooldownMs,
      });
      return { success: true, isolatedCooldown: true };
    }

    if (chain.length === 0) {
      logger.debug("fallback.skipped.empty_chain", { sessionId });
      return { success: false, error: "no chain" };
    }

    // Category-aware cooldown: prefer per-category override when configured,
    // otherwise fall through to the default cooldownMs. Applied uniformly to
    // the subagent-skip, full-recovery, AND exhausted paths — a quota_exhausted
    // marker must outlast the default 5-minute window to break the thrash
    // cycle where cooldown expires, the model is retried, fails again
    // immediately (quota hasn't actually recovered), and re-triggers
    // fallback. The exhausted path needs it too: the failed model stays
    // benched for every OTHER session sharing it (the cooldown store is
    // cross-session), so sibling lanes do not each rediscover the death.
    const cooldownMs = args.keepSelectedOnly
      ? undefined
      : await resolveCooldownMs(
          config,
          reason,
          cooldownTarget,
          args.quotaBoundary,
          args.errorText,
        );
    if (cooldownTarget && cooldownMs !== undefined) {
      // KD8 (validator finding #3): await cooldown persist settle before
      // dispatching the replacement spawn (or returning from any
      // short-circuit below). Sibling processes that observe the same failure
      // and race to spawn their own replacement must see the cooldown by the
      // time their isInCooldown check runs. cooldown() returns
      // Promise.resolve() when no cooldownStore is wired, so the await is a
      // no-op in tests that don't exercise persistence. The promise never
      // rejects (fail-open per C1), so this await cannot throw.
      if (reason === "ttft_timeout") {
        await store.health.recordTtftTimeout(
          cooldownTarget,
          sessionId,
          cooldownMs,
        );
      } else {
        await store.health.cooldown(cooldownTarget, cooldownMs, reason);
      }
    }

    const health = store.health.forSession(sessionId);
    // A late error stays on the selected rung only if that rung is still
    // admissible. Otherwise normal recovery resolves the next eligible rung,
    // still attributing the failure and its cooldown to the old model.
    if (
      childLeftFailedModel &&
      isModelAdmissible(
        selectedChildModel,
        health,
        args.blocked,
        args.unavailableVeto,
        args.familyVeto,
      )
    ) {
      if (!args.keepSelectedOnly) {
        logger.info("fallback.subagent_kept", {
          sessionId,
          serving: selectedChildModel,
          failedModel: cooldownTarget,
          reason,
          cooldownMs,
        });
      }
      return {
        success: true,
        fallbackModel: selectedChildModel,
        fromModel: cooldownTarget,
        subagentKept: true,
        cooldownTarget,
        cooldownMs,
      };
    }
    if (args.keepSelectedOnly) return { success: false, error: "duplicate" };

    const next = resolveFallbackModel(
      cooldownTarget,
      chain,
      state.fallbackDepth,
      health,
      config.maxDepth,
      args.blocked,
      args.unavailableVeto,
      args.familyVeto,
    );
    if (!next) {
      // `agent` and `from` mirror preemptive.redirected so the whole failover
      // family shares one correlation dimension set. The terminal event is the
      // one operators debug — it must not carry less attribution than the
      // events that precede it. `agent` is always present (explicit null when
      // unresolved); see the successPayload note below.
      logger.warn("fallback.exhausted", {
        sessionId,
        from: args.isSubagent ? cooldownTarget : current,
        depth: state.fallbackDepth,
        maxDepth: config.maxDepth,
        chain,
        agent: state.agentName,
      });
      return { success: false, error: "exhausted", cooldownTarget, cooldownMs };
    }

    // V1 cancellation and V2 first-token interrupts end the child's turn.
    // A failed off-ladder parent pin must not switch to the child's ladder.
    if (handBackChild) {
      logger.info("fallback.subagent_skip", {
        sessionId,
        from: cooldownTarget,
        failedModel: cooldownTarget,
        reason,
        cooldownMs,
        nextHealthy: next,
      });
      // Still advance depth/original-model bookkeeping so a later
      // same-session event (rare but possible) doesn't re-enter recovery.
      // lastServedModel is deliberately NOT advanced: no request was
      // served on next, so a later model-less terminal error for this
      // session must keep attributing to the model that actually failed.
      state.currentModel = next;
      state.fallbackDepth += 1;
      state.lastFallbackAt = Date.now();
      if (!state.originalModel && current) state.originalModel = current;
      return {
        success: true,
        fallbackModel: next,
        fromModel: current,
        subagentSkipped: true,
        cooldownTarget,
        cooldownMs,
      };
    }

    // Host-specific replay: when a replay tail is wired (OpenCode 2), it
    // moves the session onto `next` instead of the V1 abort → wait → prompt
    // sequence below. Re-prompting would duplicate V2's user turn.
    // A tail failure leaves bookkeeping unadvanced so a later
    // failure signal can retry the chain.
    if (args.replayTail) {
      try {
        await args.replayTail({ sessionId, next, reason });
      } catch (err) {
        logger.error("fallback.replay_failed", {
          sessionId,
          next,
          err: errorSummary(err),
        });
        return { success: false, error: "replay failed" };
      }
      commitFallbackSuccess(
        state,
        next,
        current,
        store.routing,
        store.intent,
        sessionId,
      );
      logger.info("fallback.success", {
        sessionId,
        from: args.isSubagent ? cooldownTarget : current,
        to: next,
        reason,
        depth: state.fallbackDepth,
        agent: state.agentName ?? null,
        ...(args.isSubagent ? { subagent: true } : {}),
      });
      return { success: true, fallbackModel: next, fromModel: current };
    }

    messages ??= await readReplayMessages(client, sessionId, logger);
    if (!messages) return { success: false, error: "messages failed" };
    const lastUser = findLastUserMessage(messages);
    if (!lastUser || !lastUser.messageID) {
      logger.warn("fallback.no_user_message", { sessionId });
      return { success: false, error: "no user message" };
    }

    // Capture the blank assistant shell from the failed request for log correlation.
    const orphanMessageId = findOrphanCandidate(messages, lastUser.messageID);

    // Build the prompt parts. When preserveContext is enabled and the failed
    // turn left assistant work (tool calls / text) after the last user message,
    // prepend a recovery summary so the next model continues from where the
    // previous one stopped instead of restarting from the bare user prompt.
    // Computed from the same messages snapshot as the orphan capture.
    // Graceful: empty summary (no work, or any extraction failure) → bare
    // prompt, identical to the pre-feature behaviour. Fallback must never block
    // on context enrichment.
    let promptParts: Part[] = convertPartsForPrompt(lastUser.parts);
    if (lastUser.parts.length > 0 && promptParts.length === 0) {
      // A subtask-only turn has no replayable prompt. Real provider errors
      // still retain their cooldown.
      logger.warn("fallback.no_replayable_parts", { sessionId, reason });
      return { success: false, error: "no replayable parts" };
    }
    if (config.preserveContext === true) {
      const summary = extractContextSummary(messages, lastUser.messageID);
      if (summary.length > 0) {
        const failedModel = current ?? "unknown";
        const recoveryPart: Part = {
          type: "text",
          text:
            `[Context Recovery — auto-generated from failed turn, verify before acting] ` +
            `Previous model (${failedModel}) failed mid-turn. ` +
            `Assistant work already attempted in the failed turn:\n${summary}\n` +
            `Do not blindly re-execute; verify current state before continuing.`,
        };
        promptParts = [recoveryPart, ...promptParts];
      }
    }

    try {
      await client.session.abort({ path: { id: sessionId } } as never);
    } catch (err) {
      logger.error("fallback.abort_failed", {
        sessionId,
        err: errorSummary(err),
      });
      return { success: false, error: "abort failed" };
    }

    await sleep(config.abortWaitMs);

    // Never revert snapshots during recovery: they roll back working files,
    // but not git HEAD/index or external effects. Keep the failed turn visible
    // and append the recovery prompt so the next model can reconcile its work.
    const { providerID, modelID } = parseModelKey(next);
    const agentName = lastUser.agent ?? state.agentName ?? undefined;

    try {
      await client.session.prompt({
        path: { id: sessionId },
        body: {
          model: { providerID, modelID },
          parts: promptParts,
          agent: agentName,
        },
      } as never);
    } catch (err) {
      logger.error("fallback.prompt_failed", {
        sessionId,
        err: errorSummary(err),
      });
      return { success: false, error: "prompt failed" };
    }

    // Success — update session state (shared with the replay-tail path).
    commitFallbackSuccess(
      state,
      next,
      current,
      store.routing,
      store.intent,
      sessionId,
    );

    // `agent` is a correlation dimension, not an anomaly marker, so it is
    // ALWAYS present — `?? null` normalizes the `undefined` that agentName
    // resolves to when neither the last user message nor session state names
    // an agent. Deliberately NOT the conditional-omission pattern used for
    // orphanMessageId below: an absent key is invisible to `grep '"agent":'`
    // and indistinguishable from null via jq's `.agent`, which would make the
    // dimension unusable for partitioning the log. Matches preemptive.ts,
    // which already emits `agent` as explicit null.
    const successPayload: Record<string, unknown> = {
      sessionId,
      from: current,
      to: next,
      reason,
      depth: state.fallbackDepth,
      agent: agentName ?? null,
    };
    // Only attach orphanMessageId when actually detected — avoids fabricating
    // IDs and keeps the log payload clean for operators searching for orphans.
    // Field name uses camelCase to match existing fallback.success keys
    // (sessionId, from, to, reason, depth) per repo convention; doctor SQL
    // correlation uses message-row shape (role + parts) not the log field name.
    if (orphanMessageId !== undefined) {
      successPayload.orphanMessageId = orphanMessageId;
    }
    logger.info("fallback.success", successPayload);

    return { success: true, fallbackModel: next, fromModel: current };
  } finally {
    store.releaseLock(sessionId);
  }
}
