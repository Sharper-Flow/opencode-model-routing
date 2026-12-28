// preemptive.ts — chat.message hook helper.
//
// Before each user round starts, check whether the model OpenCode is about to
// use is currently in cooldown or blocked for this agent. If cooled, mutate
// `output.message.model` to the highest eligible entry in the agent's ladder. If
// blocked (agents.<name>.blocked_models), redirect to the first chain entry
// that is healthy and not blocked, regardless of the current model's cooldown
// state. If the agent opted into family_disjoint_from_parent and the current
// model shares a family with the requesting parent's model, redirect to the
// first chain entry that is provably family-disjoint. No abort/revert needed
// — the user's first attempt simply starts on the allowed model.

import type { Logger } from "./logging/logger.ts";
import {
  isModelAdmissible,
  resolveFallbackModel,
} from "./resolution/fallback-resolver.ts";
import type { RoutingMarkerEntry } from "./state/routing-marker-store.ts";
import type { FallbackStore } from "./state/store.ts";
import type { ModelKey, PluginConfig } from "./types.ts";
import { claudeUnavailableVeto } from "./availability/preflight.ts";
import type { AvailabilitySnapshotV1 } from "./availability/snapshot.ts";

// What the chat.message hook gives us in `output.message.model`. OpenCode
// uses { providerID, modelID } as the canonical shape.
export interface OutputModel {
  providerID: string;
  modelID: string;
}

export interface PreemptiveInput {
  sessionId: string;
  agentName: string | null;
  output: { message: { model?: OutputModel } };
  // Availability snapshot for the current turn (the same descriptor-validated
  // read the preflight consumed). Unavailable vetoes Anthropic for all agents;
  // degraded vetoes it only when this agent opted in.
  snapshot?: AvailabilitySnapshotV1 | null;
  fallbackOnClaudeDegraded?: boolean;
  // The arrival is a parent's off-ladder pin on a child: cooldown keeps it.
  pinnedChild?: boolean;
}

// What applyResumeReturn needs beyond PreemptiveInput: the persisted marker
// read by the caller (handleChatMessage), so this step stays pure — no file
// IO inside the routing decision.
export interface ResumeReturnInput extends PreemptiveInput {
  marker: RoutingMarkerEntry | null;
}

/**
 * Resume return. After a restart the in-memory session state is
 * empty and the TUI re-imports the persisted last user message's model, so a
 * session whose last turn was served on a fallback rung arrives pinned to
 * that rung. When the persisted routing marker says exactly that — the
 * arriving model is the one OMR last served on behalf of an original that
 * differs — and the original is still admissible (healthy, not blocked, not
 * vetoed, and still a rung of the agent's configured chain), serve this turn
 * on the original again instead.
 *
 * Every guard is fail-open: no marker, a marker that does not match the
 * arriving model, an original outside the current chain, an unresolved
 * agent, or an inadmissible original all leave the selection untouched —
 * the fallback rung keeps serving while the primary is actually unavailable.
 * A deliberate user selection is never captured by this rule: markers are
 * written on every routed turn, so a model the user picked themselves is
 * recorded with original === served and the rule does not fire.
 */
export function applyResumeReturn(
  input: ResumeReturnInput,
  store: FallbackStore,
  chains: Map<string, ModelKey[]>,
  logger: Logger,
  blocked?: ReadonlyMap<string, ReadonlySet<ModelKey>>,
  familyVeto?: (key: ModelKey) => boolean,
): boolean {
  const current = input.output.message.model;
  if (!current || !input.marker) return false;
  const key = `${current.providerID}/${current.modelID}` as ModelKey;
  const { marker } = input;
  if (marker.served !== key || marker.original === key) return false;

  if (!input.agentName) return false;
  const chain = chains.get(input.agentName);
  if (!chain || !chain.includes(marker.original)) return false;

  if (
    !isModelAdmissible(
      marker.original,
      store.health.forSession(input.sessionId),
      blocked?.get(input.agentName),
      claudeUnavailableVeto(
        input.snapshot ?? null,
        input.fallbackOnClaudeDegraded,
      ) ?? undefined,
      familyVeto,
    )
  ) {
    return false;
  }

  const original = marker.original;
  const parsed = original.split("/");
  if (parsed.length < 2) return false;
  input.output.message.model = {
    providerID: parsed[0]!,
    modelID: parsed.slice(1).join("/"),
  };
  const state = store.sessions.get(input.sessionId);
  state.currentModel = original;
  state.originalModel = original;
  state.fallbackDepth = 0;
  state.lastFallbackAt = 0;
  logger.info("fallback.recovered", {
    sessionId: input.sessionId,
    agent: input.agentName,
    from: key,
    to: original,
    via: "resume",
  });
  return true;
}

export function applyLiveReturn(
  input: PreemptiveInput,
  store: FallbackStore,
  logger: Logger,
  blocked?: ReadonlyMap<string, ReadonlySet<ModelKey>>,
  familyVeto?: (key: ModelKey) => boolean,
): boolean {
  const current = input.output.message.model;
  if (!current || !input.agentName) return false;
  const key = `${current.providerID}/${current.modelID}` as ModelKey;
  const state = store.sessions.get(input.sessionId);
  const intended = state.intendedModel;
  if (
    !intended ||
    intended === key ||
    state.currentModel !== key ||
    store.isInFlight(input.sessionId) ||
    !isModelAdmissible(
      intended,
      store.health.forSession(input.sessionId),
      blocked?.get(input.agentName),
      claudeUnavailableVeto(
        input.snapshot ?? null,
        input.fallbackOnClaudeDegraded,
      ) ?? undefined,
      familyVeto,
    )
  )
    return false;
  const parsed = intended.split("/");
  if (parsed.length < 2) return false;
  input.output.message.model = {
    providerID: parsed[0]!,
    modelID: parsed.slice(1).join("/"),
  };
  state.currentModel = intended;
  state.originalModel = intended;
  state.fallbackDepth = 0;
  state.lastFallbackAt = 0;
  state.recoveryNotifiedForModel = null;
  state.fallbackActiveNotifiedKey = null;
  logger.info("fallback.recovered", {
    sessionId: input.sessionId,
    agent: input.agentName,
    from: key,
    to: intended,
    via: "live",
  });
  return true;
}

export function applyPreemptiveSkip(
  input: PreemptiveInput,
  store: FallbackStore,
  chains: Map<string, ModelKey[]>,
  config: PluginConfig,
  logger: Logger,
  blocked?: ReadonlyMap<string, ReadonlySet<ModelKey>>,
  familyVeto?: (key: ModelKey) => boolean,
): void {
  const current = input.output.message.model;
  if (!current) return;
  const key = `${current.providerID}/${current.modelID}` as ModelKey;

  // Mutate output.message.model to the allowed target and record it as the
  // session-current model. Shared by the blocklist redirect, the family
  // redirect, and the cooldown redirect so all three leave identical
  // bookkeeping.
  const redirect = (
    next: ModelKey,
    reason: "blocked" | "cooldown" | "family",
  ): void => {
    const parsed = next.split("/");
    if (parsed.length < 2) return;
    input.output.message.model = {
      providerID: parsed[0]!,
      modelID: parsed.slice(1).join("/"),
    };
    const state = store.sessions.get(input.sessionId);
    state.currentModel = next;
    logger.info("preemptive.redirected", {
      sessionId: input.sessionId,
      from: key,
      to: next,
      agent: input.agentName,
      reason,
    });
  };

  let chain: ModelKey[] | undefined;
  if (input.agentName) {
    const blocklist = blocked?.get(input.agentName);
    if (blocklist?.has(key)) {
      // Blocked current model: redirect regardless of the current model's
      // cooldown state. Scan the whole chain from the top for the first
      // entry that is healthy AND not blocked (currentModel=null starts the
      // shared resolver at index 0).
      const next = resolveFallbackModel(
        null,
        chains.get(input.agentName) ?? [],
        0,
        store.health.forSession(input.sessionId),
        config.maxDepth,
        blocklist,
        claudeUnavailableVeto(
          input.snapshot ?? null,
          input.fallbackOnClaudeDegraded,
        ) ?? undefined,
        familyVeto,
      );
      if (!next) {
        // Every alternative is blocked or cooled (or no chain is configured).
        // Fail open: keep the user's selection and log the misconfiguration —
        // a hard failure would kill the session for want of a model.
        logger.warn("preemptive.no_allowed_model", {
          sessionId: input.sessionId,
          agent: input.agentName,
          current: key,
        });
        return;
      }
      redirect(next, "blocked");
      return;
    }
    if (familyVeto?.(key)) {
      // Same family as the requesting parent (or no family entry): the
      // healthy same-family primary is the normal case this constraint
      // exists to redirect, so this fires before the healthy-path early
      // return below. Same scan shape as the blocklist redirect — from the
      // top of the chain, honoring cooldown, blocklist, availability veto,
      // and the family veto itself.
      const next = resolveFallbackModel(
        null,
        chains.get(input.agentName) ?? [],
        0,
        store.health.forSession(input.sessionId),
        config.maxDepth,
        blocklist,
        claudeUnavailableVeto(
          input.snapshot ?? null,
          input.fallbackOnClaudeDegraded,
        ) ?? undefined,
        familyVeto,
      );
      if (!next) {
        // Unsatisfiable: no rung is provably family-disjoint from the
        // requester. Serve the selection and signal — a consult that is
        // same-family is worse than ideal, but refusing it is a hard failure
        // OMR has nowhere else, and the advisor self-reports its model so a
        // contaminated consult can be discounted downstream.
        logger.warn("family.no_disjoint_model", {
          sessionId: input.sessionId,
          agent: input.agentName,
          current: key,
        });
        return;
      }
      redirect(next, "family");
      return;
    }
    chain = chains.get(input.agentName);
    if (!chain || chain.length === 0) return;
  } else {
    // A structurally resolved agent should always be available for production
    // child sessions. If every source is temporarily unavailable, only use a
    // chain when the cooled model belongs to exactly one configured chain.
    // Selecting among multiple matching agents would be heuristic routing.
    // The blocklist stays inactive here with the agent identity: applying a
    // guessed agent's blocklist would be the same heuristic this guard
    // refuses.
    if (!store.health.isInCooldown(key, input.sessionId)) return;
    const matches = [...chains.values()].filter((candidate) =>
      candidate.includes(key),
    );
    if (matches.length !== 1) {
      logger.error("identity_unavailable.ambiguous_cooled_dispatch", {
        sessionId: input.sessionId,
        current: key,
        matchingChainCount: matches.length,
      });
      return;
    }
    chain = matches[0]!;
  }

  const cooling = store.health.isInCooldown(key, input.sessionId);
  if (cooling && input.pinnedChild) {
    logger.info("preemptive.pinned_child_retained", {
      sessionId: input.sessionId,
      agent: input.agentName,
      model: key,
    });
  }
  if (!cooling || input.pinnedChild) {
    // Healthy, or a parent's pin on a child — leave the selection alone.
    // Also remember this is our session-current.
    const state = store.sessions.get(input.sessionId);
    if (!state.currentModel) {
      state.currentModel = key;
      state.originalModel = key;
      return;
    }
    if (state.currentModel !== key) {
      // A replay currently holds this session's lock: the arriving model is
      // OMR's own re-prompt (the V1 host dispatches the re-prompt's
      // chat.message inside session.prompt, before commitFallbackSuccess
      // runs), not a user selection. Reclassifying it as a manual change
      // would overwrite originalModel with the fallback rung and destroy the
      // routing marker's return information. Leave the state for the
      // orchestrator's commit to settle.
      if (store.isInFlight(input.sessionId)) return;
      state.currentModel = key;
      state.originalModel = key;
      // An arrival equal to the last dispatched model repeats the host's
      // selection (a rejected switch, a subagent re-prompt), not a user pick.
      if (state.lastServedModel !== key) state.intendedModel = key;
      state.fallbackDepth = 0;
      state.lastFallbackAt = 0;
      state.recoveryNotifiedForModel = null;
      state.fallbackActiveNotifiedKey = null;
      logger.info("manual_model_change.reset_depth", {
        sessionId: input.sessionId,
        agent: input.agentName,
        model: key,
      });
    }
    return;
  }

  // Pick the highest eligible entry. The blocklist still applies to the
  // scan: a blocked entry inside the chain is never rotated onto.
  const next = resolveFallbackModel(
    key,
    chain,
    0,
    store.health.forSession(input.sessionId),
    config.maxDepth,
    input.agentName ? blocked?.get(input.agentName) : undefined,
    claudeUnavailableVeto(
      input.snapshot ?? null,
      input.fallbackOnClaudeDegraded,
    ) ?? undefined,
    familyVeto,
  );
  if (!next) {
    logger.debug("preemptive.no_healthy_alternative", {
      sessionId: input.sessionId,
      agent: input.agentName,
      current: key,
    });
    return;
  }

  const state = store.sessions.get(input.sessionId);
  if (
    state.currentModel &&
    state.currentModel !== key &&
    state.intendedModel !== key &&
    state.lastServedModel !== key &&
    !store.isInFlight(input.sessionId)
  ) {
    state.intendedModel = key;
    state.originalModel = key;
    state.fallbackDepth = 0;
    state.lastFallbackAt = 0;
    logger.info("manual_model_change.deferred_by_cooldown", {
      sessionId: input.sessionId,
      agent: input.agentName,
      model: key,
    });
  }
  redirect(next, "cooldown");
}
