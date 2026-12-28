// plugin-internal.ts — testable OpenCode plugin implementation helpers.
//
// Wires the hooks:
//   - chat.message: preemptive skip
//   - chat.params: TTFT arm at model-request dispatch
//   - event: session.error / session.status retry; TTFT clear on the first
//     verified assistant output, the round end (session.idle) and
//     session.deleted
//   - config: receives merged OpenCode Config; rebuilds chains in-place
//
// Per-process state is held in a closure (FallbackStore + chains map + TTFT
// registry). The chains map is populated by the `config` hook (fires once
// after plugin init and may re-fire on config reload) — see createPluginHooks
// for the ordering guarantee against OpenCode's bus.subscribeAll().

import {
  ExhaustionGuardRegistry,
  shouldSuppressReplay,
} from "./availability/guard.ts";
import {
  applyAvailabilityPreflight,
  claudeUnavailableVeto,
} from "./availability/preflight.ts";
import { readAvailabilitySnapshot } from "./availability/snapshot.ts";
import {
  resolveProviderReportedBoundary,
  type QuotaBoundaryResolver,
} from "./availability/quota-state.ts";
import { loadFallbackChains, withConfiguredPrimary } from "./config/loader.ts";
import {
  classifyRetryStatusText,
  classifySessionError,
  type SessionErrorData,
  type SessionErrorLike,
} from "./detection/classifier.ts";
import { createLogger, type Logger } from "./logging/logger.ts";
import {
  applyLiveReturn,
  applyPreemptiveSkip,
  applyResumeReturn,
} from "./preemptive.ts";
import {
  attemptFallback,
  type OrchestratorClient,
  parseModelKey,
  type ReplayTail,
} from "./replay/orchestrator.ts";
import { resolveAgentName } from "./resolution/agent-resolver.ts";
import { resolveFallbackModel } from "./resolution/fallback-resolver.ts";
import { familyVetoFor } from "./resolution/family.ts";
import { InFlightCallTracker } from "./state/call-tracker.ts";
import { CooldownStore, getCooldownPath } from "./state/cooldown-store.ts";
import {
  getRoutingMarkerPath,
  getSessionIntentPath,
  type RoutingMarkerEntry,
  RoutingMarkerStore,
} from "./state/routing-marker-store.ts";
import type { SessionState } from "./state/session-state.ts";
import { FallbackStore } from "./state/store.ts";
import { AssistantProvenance, TtftRegistry } from "./ttft.ts";
import {
  defaultConfig,
  type ErrorCategory,
  type ModelKey,
  type PluginConfig,
  type ReplayResult,
} from "./types.ts";
import { isRecord, messageInfo, unwrapSdkData } from "./utils/type-guards.ts";

// Real OpenCode PluginInput shape per @opencode-ai/plugin@1.15.5 PluginInput
// + packages/opencode/src/plugin/index.ts:134-150 source. NO `config` field —
// OpenCode delivers the merged Config via the Hooks.config callback after
// init, not via PluginInput. (Pre-fix OMR read `opts.config` which was always
// `undefined` → chains map empty → every fallback exited "no chain" silently.)
export interface PluginInput {
  client: OrchestratorClient & {
    session: OrchestratorClient["session"];
  };
  directory?: string;
  worktree?: string;
}

export interface PluginHooks {
  "chat.message"?: (
    input: unknown,
    output: unknown,
  ) => unknown | Promise<unknown>;
  "chat.params"?: (
    input: unknown,
    output: unknown,
  ) => unknown | Promise<unknown>;
  event?: (input: unknown) => unknown | Promise<unknown>;
  // Hooks.config per @opencode-ai/plugin SDK — receives merged OpenCode Config
  // after plugin init and BEFORE bus.subscribeAll() — see ordering proof in
  // packages/opencode/src/plugin/index.ts:217-237 @ 7fe7b9f.
  config?: (input: unknown) => unknown | Promise<unknown>;
}

export interface PluginContext {
  store: FallbackStore;
  ttft: TtftRegistry;
  // User rounds whose first conversation request has not dispatched yet.
  ttftPending: Set<string>;
  // Assistant-row provenance for the TTFT clear; see AssistantProvenance.
  assistantProvenance: AssistantProvenance;
  guard: ExhaustionGuardRegistry;
  // Per-session in-flight LLM call records, opened by assistant-row
  // message.updated arrivals, closed by the row's terminal updates, and
  // confirmed by chat.params. Model-less failure signals (session.status
  // retry, session.error) attribute through these records — see
  // handleFailureSignal. Bounded and per-process, same lifecycle as the
  // rest of the closure state.
  calls: InFlightCallTracker;
  chains: Map<string, ModelKey[]>;
  primaryAgents: Set<string>;
  // Per-agent blocked-model sets from plugin tuple options
  // (agents.<name>.blocked_models). Same lifecycle as `chains`: populated
  // by the Hooks.config callback, mutated in-place on re-delivery.
  blocked: Map<string, Set<ModelKey>>;
  // Model-key → family map from the plugin tuple `model_families`. Same
  // in-place-reload lifecycle as `blocked`.
  families: Map<ModelKey, string>;
  // Agent names opted into family_disjoint_from_parent. Only these agents
  // get the family constraint; routing for every other agent is untouched.
  familyDisjoint: Set<string>;
  claudeDegraded: Set<string>;
  config: PluginConfig;
  logger: Logger;
  pluginOptions?: unknown;
  // Provider-reported quota boundary resolver. Undefined by default so
  // nothing spawns on the test path; createPluginHooks (the production
  // composition root) wires the real consumer, and handleFailureSignal
  // carries it into attemptFallback for quota_exhausted / rate_limit
  // failures only.
  quotaBoundary?: QuotaBoundaryResolver;
  // Host-specific replay tail (orchestrator.ReplayTail). Undefined on the
  // V1 path — attemptFallback uses its abort → wait → prompt sequence.
  // The OpenCode 2 setup wires switchModel, plus interrupt({resume:true})
  // on the TTFT entrance: classified failures replay through the approved
  // host retry, TTFT timeouts through interrupt+resume on the switched
  // model (the stalled request never reaches the retry hook).
  replayTail?: ReplayTail;
}

// Compile-time-exhaustive category set: adding/removing an ErrorCategory
// member in types.ts fails the `satisfies Record<ErrorCategory, true>` check,
// preventing drift between the runtime allow-list and the union type.
const KNOWN_CATEGORIES = {
  rate_limit: true,
  server_error: true,
  unknown_model: true,
  auth_error: true,
  ttft_timeout: true,
  quota_exhausted: true,
  unknown: true,
} as const satisfies Record<ErrorCategory, true>;

// Prototype-safe membership check. `s in KNOWN_CATEGORIES` would accept
// inherited names like "toString", "constructor", "__proto__" — Object.hasOwn
// does not traverse the prototype chain.
function isErrorCategory(s: string): s is ErrorCategory {
  return Object.hasOwn(KNOWN_CATEGORIES, s);
}

/**
 * Extract and validate cooldownMsByCategory overrides from the plugin tuple
 * option (`pluginOptions.cooldownMsByCategory`). Defensive: malformed entries
 * are dropped with a warn log, never crash. Returns undefined when absent or
 * entirely invalid — caller falls through to defaultConfig.
 *
 * Infinity handling: Number.POSITIVE_INFINITY is the documented "permanent
 * block within process lifetime" sentinel (types.ts:55-56). It is accepted
 * programmatically (tests, internal callers) but cannot be expressed in JSON
 * configuration (RFC 8259 §6 forbids Infinity in JSON numbers) — users wishing
 * permanent block must use a sufficiently large finite value (e.g., 10 years)
 * or await a future JSON-representable sentinel contract (out of scope).
 *
 * Exported for direct unit testing.
 */
export function extractCooldownOverrides(
  pluginOptions: unknown,
  logger: Logger,
): Partial<Record<ErrorCategory, number>> | undefined {
  if (!isRecord(pluginOptions)) return undefined;
  // hasOwn: an inherited property (Object.create({cooldownMsByCategory}),
  // prototype pollution) is not a configured option — same rule as the
  // scalar reader and isErrorCategory.
  const raw = Object.hasOwn(pluginOptions, "cooldownMsByCategory")
    ? pluginOptions.cooldownMsByCategory
    : undefined;
  if (!isRecord(raw)) return undefined;
  const out: Partial<Record<ErrorCategory, number>> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isErrorCategory(k)) {
      logger.warn("pluginOptions.cooldown.invalid_category", { category: k });
      continue;
    }
    // Accept finite non-negative numbers OR +Infinity (programmatic sentinel).
    // Reject NaN, -Infinity, negative, and non-number types.
    if (
      typeof v !== "number" ||
      Number.isNaN(v) ||
      v === Number.NEGATIVE_INFINITY ||
      v < 0 ||
      !(Number.isFinite(v) || v === Number.POSITIVE_INFINITY)
    ) {
      logger.warn("pluginOptions.cooldown.invalid_value", {
        category: k,
        value: v,
      });
      continue;
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

type ScalarOptionName =
  | "ttftMs"
  | "cooldownMs"
  | "maxDepth"
  | "dedupWindowMs"
  | "abortWaitMs"
  | "preserveContext";

const isPositiveInteger = (value: unknown): boolean =>
  typeof value === "number" && Number.isInteger(value) && value > 0;
const isNonNegativeInteger = (value: unknown): boolean =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;
const isNonNegativeFiniteNumber = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

// Validation contract per README-documented scalar option. An option not
// listed here is not a scalar option; cooldownMsByCategory has its own
// reader (extractCooldownOverrides) because its per-category map and the
// Infinity programmatic sentinel differ from these scalars.
const SCALAR_OPTION_VALIDATORS: Record<
  ScalarOptionName,
  (value: unknown) => boolean
> = {
  ttftMs: isPositiveInteger,
  cooldownMs: isNonNegativeFiniteNumber,
  maxDepth: isNonNegativeInteger,
  dedupWindowMs: isNonNegativeFiniteNumber,
  abortWaitMs: isNonNegativeFiniteNumber,
  preserveContext: (value) => typeof value === "boolean",
};

/**
 * extractScalarConfigOverrides reads the README-documented scalar tuning
 * options (ttftMs, cooldownMs, maxDepth, dedupWindowMs, abortWaitMs,
 * preserveContext) from the plugin options into a Partial<PluginConfig>.
 * Absent options contribute nothing; a present-but-invalid value is dropped
 * with a pluginOptions.config.invalid_value warn log and its lower config
 * layer stays in force; non-object plugin options yield no overrides.
 * Defensive: never throws. Called only from createPluginContext, which both
 * production entry points (createPluginHooks, setupV2Plugin) build their
 * context through — the option layer has exactly one reader.
 */
function extractScalarConfigOverrides(
  pluginOptions: unknown,
  logger: Logger,
): Partial<PluginConfig> {
  if (!isRecord(pluginOptions)) return {};
  const out: Partial<PluginConfig> = {};
  const optionNames = Object.keys(
    SCALAR_OPTION_VALIDATORS,
  ) as ScalarOptionName[];
  for (const option of optionNames) {
    // hasOwn: an inherited property (Object.create({ttftMs: 5}), prototype
    // pollution) is not a configured option — same rule as isErrorCategory.
    const value = Object.hasOwn(pluginOptions, option)
      ? pluginOptions[option]
      : undefined;
    if (value === undefined) continue;
    if (!SCALAR_OPTION_VALIDATORS[option](value)) {
      logger.warn("pluginOptions.config.invalid_value", { option, value });
      continue;
    }
    (out as Record<string, unknown>)[option] = value;
  }
  return out;
}

/**
 * createPluginContext — exposed for testing. Production wires this into the
 * default-exported plugin function below.
 *
 * Chains start empty; OpenCode delivers config via the Hooks.config callback
 * after plugin init (see createPluginHooks below + ordering proof in
 * packages/opencode/src/plugin/index.ts:217-237 @ 7fe7b9f). Tests that need
 * pre-populated chains can mutate `ctx.chains` directly or call the config
 * hook synthetically via pluginModule.server({...}).then(hooks => hooks.config?.(cfg)).
 *
 * Cooldown overrides are merged in 3 layers (most-specific wins):
 *   1. defaultConfig.cooldownMsByCategory (lowest)
 *   2. opts.config?.cooldownMsByCategory (middle — programmatic/test injection)
 *   3. pluginOptions.cooldownMsByCategory read by extractCooldownOverrides
 * The outer PluginConfig spread below is shallow; without the explicit 3-layer
 * rebuild, supplying cooldownMsByCategory via opts.config would clobber the
 * default inner map.
 *
 * Scalar tuning options (ttftMs, cooldownMs, maxDepth, dedupWindowMs,
 * abortWaitMs, preserveContext) merge in the same 3 layers: defaultConfig,
 * then opts.config, then the validated plugin-option values extracted by
 * extractScalarConfigOverrides. An invalid plugin-option scalar is dropped
 * with a warn log and the lower layer stays.
 */
export function createPluginContext(
  opts: {
    config?: Partial<PluginConfig>;
    logger?: Logger;
    pluginOptions?: unknown;
    quotaBoundary?: QuotaBoundaryResolver;
  } = {},
): PluginContext {
  const logger = opts.logger ?? createLogger();
  const merged: PluginConfig = { ...defaultConfig, ...(opts.config ?? {}) };
  Object.assign(
    merged,
    extractScalarConfigOverrides(opts.pluginOptions, logger),
  );
  const cooldownOverrides = extractCooldownOverrides(
    opts.pluginOptions,
    logger,
  );
  const messageBoundaryCapsByCategory: PluginConfig["messageBoundaryCapsByCategory"] =
    {
      ...(opts.config?.cooldownMsByCategory ?? {}),
      ...(cooldownOverrides ?? {}),
    };
  if (Object.keys(messageBoundaryCapsByCategory).length > 0) {
    merged.messageBoundaryCapsByCategory = messageBoundaryCapsByCategory;
  }

  // 3-layer cooldown merge: default → opts.config → pluginOptions overrides.
  // Only rebuild when at least one override layer is present; otherwise the
  // default from the spread above is correct.
  const layerConfig = opts.config?.cooldownMsByCategory;
  if (layerConfig !== undefined || cooldownOverrides !== undefined) {
    merged.cooldownMsByCategory = {
      ...defaultConfig.cooldownMsByCategory,
      ...(layerConfig ?? {}),
      ...(cooldownOverrides ?? {}),
    };
  }

  return {
    store: new FallbackStore(
      () => Date.now(),
      new CooldownStore(getCooldownPath(), { logger }),
      new RoutingMarkerStore(getRoutingMarkerPath(), { logger }),
      new RoutingMarkerStore(getSessionIntentPath(), { logger }),
    ),
    ttft: new TtftRegistry(),
    ttftPending: new Set(),
    assistantProvenance: new AssistantProvenance(),
    guard: new ExhaustionGuardRegistry(),
    calls: new InFlightCallTracker(),
    chains: new Map(),
    primaryAgents: new Set(),
    blocked: new Map(),
    families: new Map(),
    familyDisjoint: new Set(),
    claudeDegraded: new Set(),
    config: merged,
    logger,
    pluginOptions: opts.pluginOptions,
    quotaBoundary: opts.quotaBoundary,
  };
}

/**
 * Internal helpers — exposed so plugin.test.ts can drive the hooks without
 * loading the full @opencode-ai/plugin runtime. Production plugin export
 * (default async function) simply calls these.
 */

interface ChatMessageInputShape {
  sessionID?: string;
  sessionId?: string;
  agent?: string;
}
interface ChatMessageOutputShape {
  message: { model?: { providerID: string; modelID: string } };
}

function hasFunction(record: Record<string, unknown>, key: string): boolean {
  return typeof record[key] === "function";
}

export function isPluginInput(input: unknown): input is PluginInput {
  if (!isRecord(input)) return false;
  const client = input.client;
  if (!isRecord(client)) return false;
  if (!isRecord(client.session)) return false;
  return ["messages", "abort", "prompt", "get"].every((key) =>
    hasFunction(client.session as Record<string, unknown>, key),
  );
}

export function normalizeChatMessageInput(
  input: unknown,
): ChatMessageInputShape | undefined {
  if (!isRecord(input)) return undefined;
  const sessionID =
    typeof input.sessionID === "string" ? input.sessionID : undefined;
  const sessionId =
    typeof input.sessionId === "string" ? input.sessionId : undefined;
  const agent =
    typeof input.agent === "string" && input.agent.trim().length > 0
      ? input.agent
      : undefined;
  if (!sessionID && !sessionId) return undefined;
  return { sessionID, sessionId, agent };
}

export function isChatMessageOutputShape(
  output: unknown,
): output is ChatMessageOutputShape {
  if (!isRecord(output)) return false;
  if (!isRecord(output.message)) return false;
  const model = output.message.model;
  if (model === undefined) return true;
  return (
    isRecord(model) &&
    typeof model.providerID === "string" &&
    typeof model.modelID === "string"
  );
}

function errorSummary(err: unknown): string {
  if (err instanceof Error) return err.name || "Error";
  return typeof err;
}

/**
 * Detect whether a session is a subagent by fetching session info and
 * checking for a non-empty parentID. Used by the session.error and
 * session.status handlers to short-circuit recovery: OpenCode's parent
 * Task tool observes stream-error cancels as terminal regardless of what
 * OMR does, so abort→prompt would be orphaned work. Instead, the
 * orchestrator marks the model unhealthy (so the parent's replacement
 * spawn hits preemptive redirect on chat.message) and skips recovery.
 *
 * Defensive: any fetch/shape/throw degrades to `false` (treat as primary
 * session, recover normally). Subagent detection is an optimization that
 * avoids wasted compute — never block fallback on it.
 *
 * Result is cached in the FallbackStore session-state record so subsequent
 * errors on the same session don't re-fetch.
 */
async function readSessionIdentity(
  sessionId: string,
  client: OrchestratorClient,
  store: FallbackStore,
): Promise<void> {
  const state = store.sessions.get(sessionId);
  if (state.isSubagent !== undefined) return;
  try {
    const response = await client.session.get({
      path: { id: sessionId },
    } as never);
    recordSessionIdentity(state, unwrapSdkData(response));
  } catch {
    // Defensive: leave isSubagent undefined so a later retry can re-attempt
    // detection. Treat current call as "not a subagent" → recover normally.
  }
}

// Caches one session.get result as the session's structural identity.
function recordSessionIdentity(state: SessionState, data: unknown): void {
  const parentID = isRecord(data) ? (data.parentID as unknown) : undefined;
  const hasParent = typeof parentID === "string" && parentID.length > 0;
  state.isSubagent = hasParent;
  state.parentSessionId = hasParent ? parentID : null;
  const agent = isRecord(data) ? data.agent : undefined;
  if (typeof agent === "string" && agent.trim().length > 0) {
    state.agentName = agent;
  }
}

export async function detectSubagent(
  sessionId: string,
  client: OrchestratorClient,
  store: FallbackStore,
): Promise<boolean> {
  const state = store.sessions.get(sessionId);
  await readSessionIdentity(sessionId, client, store);
  return state.isSubagent ?? false;
}

/**
 * Resolve the model serving this session's requesting parent, for agents
 * opted into family_disjoint_from_parent.
 *
 * Returns undefined when the constraint does not apply (primary session, or
 * identity unreadable — same degrade-to-primary contract as detectSubagent).
 * Returns the parent's ModelKey when resolved, or null when the session is a
 * confirmed subagent but no model could be determined. A resolved key is
 * cached on the child's SessionState; null is never cached, because a
 * modelless parent is usually transient (user message committed, assistant
 * still streaming on the parent's first turn) and freezing it would disable
 * the constraint for the process lifetime.
 *
 * Resolution order: (1) the in-memory FallbackStore state for the parent
 * (lastServedModel, then currentModel) — free when the parent passed through
 * OMR in this process; (2) the parent's message history, taking the newest
 * assistant message's providerID/modelID — survives a plugin reload, because
 * a parent always has at least one assistant message by the time it spawns a
 * child (the spawn is a tool call inside one).
 */
async function resolveParentModel(
  sessionId: string,
  client: OrchestratorClient,
  store: FallbackStore,
): Promise<ModelKey | null | undefined> {
  const state = store.sessions.get(sessionId);
  if (state.parentSessionId === undefined) {
    await readSessionIdentity(sessionId, client, store);
  }
  const parent = state.parentSessionId;
  if (!parent) return undefined;
  if (state.parentModelKey !== undefined) return state.parentModelKey;

  const parentState = store.sessions.get(parent);
  const inMemory =
    parentState.lastServedModel ?? parentState.currentModel ?? null;
  if (inMemory) {
    state.parentModelKey = inMemory;
    return inMemory;
  }

  try {
    const response = await client.session.messages({
      path: { id: parent },
    } as never);
    const data = unwrapSdkData(response);
    const messages = Array.isArray(data) ? data : [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const info = messageInfo(messages[i]);
      if (!info || info.role !== "assistant") continue;
      const providerID = info.providerID;
      const modelID = info.modelID;
      if (
        typeof providerID === "string" &&
        providerID.length > 0 &&
        typeof modelID === "string" &&
        modelID.length > 0
      ) {
        const resolved = `${providerID}/${modelID}` as ModelKey;
        state.parentModelKey = resolved;
        return resolved;
      }
    }
  } catch {
    // Fetch failed: fall through to unknown; a later scan retries.
  }
  return null;
}

/**
 * Build the family-disjointness veto for one selection, or undefined when
 * the constraint is inactive for this session. Undefined (no veto, routing
 * unchanged) when: the agent did not opt in, the session is primary, the
 * parent's model is unknown, or the parent's model has no family-map entry.
 * The last two cases warn with distinct events so a configuration gap stays
 * separable from an unreadable parent in the logs.
 */
async function buildFamilyVeto(
  ctx: PluginContext,
  client: OrchestratorClient,
  sessionId: string,
  agentName: string | null,
): Promise<((key: ModelKey) => boolean) | undefined> {
  if (!agentName || !ctx.familyDisjoint.has(agentName)) return undefined;
  const parentModel = await resolveParentModel(sessionId, client, ctx.store);
  if (parentModel === undefined) return undefined;
  if (parentModel === null) {
    ctx.logger.warn("family.parent_model_unknown", {
      sessionId,
      agent: agentName,
    });
    return undefined;
  }
  const veto = familyVetoFor(parentModel, ctx.families);
  if (veto === undefined) {
    ctx.logger.warn("family.parent_model_unmapped", {
      sessionId,
      agent: agentName,
      parentModel,
    });
    return undefined;
  }
  return veto;
}

export async function handleChatMessage(
  ctx: PluginContext,
  client: OrchestratorClient,
  input: ChatMessageInputShape | undefined,
  output: ChatMessageOutputShape | undefined,
  applyRedirect?: (from: ModelKey, to: ModelKey) => Promise<void>,
): Promise<void> {
  // Defensive: OpenCode 1.15.9 may invoke chat.message with undefined args
  // during plugin registration / probe phases. Treat as no-op.
  if (!input || !output) return;
  const sessionId = input.sessionID ?? input.sessionId ?? "";
  if (!sessionId) return;

  // A new user turn begins: clear the prior turn's exhaustion-suppression
  // guard so a next valid user turn can proceed (AC5). Any replay entrance
  // later this turn re-evaluates the snapshot and may re-record it.
  ctx.guard.clearTurn(sessionId);
  ctx.ttftPending.add(sessionId);

  // Populate state.currentModel from the hook output BEFORE agentName-dependent
  // operations. If resolveAgentName fails (e.g. messages not yet committed for a
  // freshly-spawned sub-agent), applyPreemptiveSkip returns early at
  // `if (!agentName) return` WITHOUT setting currentModel. Without this pre-set,
  // the subsequent session.error's attemptFallback hits `if (current)` → false
  // (currentModel undefined) → skips cooldown → model never marked unhealthy →
  // re-spawn hits the same dead model (the same-process fallover mystery).
  const hookModel = output.message.model;
  const hookModelKey = hookModel
    ? (`${hookModel.providerID}/${hookModel.modelID}` as ModelKey)
    : undefined;
  // Fresh-state signature: no chat.message in this process has named a model
  // for the session yet. This is the post-restart resume case the persisted
  // routing marker exists for — captured BEFORE the pre-set below adopts the
  // arriving model as the session's original.
  const wasFresh = !ctx.store.sessions.get(sessionId).currentModel;
  let freshMarker: RoutingMarkerEntry | null = null;
  let freshIntent: RoutingMarkerEntry | null = null;
  if (hookModel) {
    const state = ctx.store.sessions.get(sessionId);
    if (!state.currentModel) {
      state.currentModel =
        `${hookModel.providerID}/${hookModel.modelID}` as ModelKey;
      state.originalModel = state.currentModel;
      // Seed the original from the persisted marker when it names this
      // arriving model: the restart re-imported the last user message's
      // model, and the marker records what OMR was routing on the user's
      // behalf before the process died. Without this, a fallback rung that
      // keeps serving (original still cooling) would overwrite the marker
      // with original === served and the return information would be lost.
      if (ctx.store.routing) {
        freshMarker = ctx.store.routing.readMarker(sessionId);
        if (freshMarker && freshMarker.served === state.currentModel) {
          state.originalModel = freshMarker.original;
        }
      }
      // An intent entry whose served model differs from the arrival predates a
      // selection made while no process held the session; clear it so a later
      // restart cannot seed it over that selection.
      const intentStore = ctx.store.intent;
      const intent = intentStore?.readMarker(sessionId);
      freshIntent = intent ?? null;
      if (intent?.served === state.currentModel) {
        state.intendedModel = intent.original;
      } else if (intent && intentStore) {
        void intentStore.clearMarker(sessionId);
      }
    }
  }

  const state = ctx.store.sessions.get(sessionId);
  if (input.agent) state.agentName = input.agent;
  if (!state.agentName) {
    // Fresh child messages have not been committed yet. Read the structural
    // session record before falling back to message history; this shares the
    // same cached session.get result later used by detectSubagent.
    await readSessionIdentity(sessionId, client, ctx.store);
  }
  const agentName =
    state.agentName ?? (await resolveAgentName(sessionId, client, ctx.store));

  // Missing retained state admits the current off-ladder host selection as
  // the root session's preference; it does not identify who selected it.
  let freshHostPreference = false;
  const chain = agentName ? ctx.chains.get(agentName) : undefined;
  if (
    wasFresh &&
    hookModelKey &&
    ctx.store.routing &&
    ctx.store.intent &&
    !freshMarker &&
    !freshIntent &&
    !!agentName &&
    ctx.primaryAgents.has(agentName) &&
    chain?.length &&
    !chain.includes(hookModelKey) &&
    !ctx.store.isInFlight(sessionId)
  ) {
    try {
      const response = await client.session.get({
        path: { id: sessionId },
      } as never);
      const identity = unwrapSdkData(response);
      recordSessionIdentity(state, identity);
      freshHostPreference =
        isRecord(identity) &&
        identity.id === sessionId &&
        (identity.parentID === undefined ||
          identity.parentID === null ||
          identity.parentID === "");
    } catch {
      // Unknown identity must not change child-session routing.
    }
  }

  // Family disjointness: resolve the veto once per turn, after agent
  // identity and before any selection. Undefined for every non-opted-in
  // agent, an unreadable parent, or an unmapped requester — each of which
  // leaves routing unchanged (with a warn event for the latter two).
  const familyVeto = await buildFamilyVeto(ctx, client, sessionId, agentName);

  // Availability preflight: consume one descriptor-validated snapshot per
  // turn. Unavailable redirects every agent; degraded redirects opted-in agents.
  // Invalid snapshots yield null, and non-Anthropic selections are untouched.
  const snapshot = readAvailabilitySnapshot();
  const fallbackOnClaudeDegraded = agentName
    ? ctx.claudeDegraded.has(agentName)
    : false;

  // Resume return: a fresh session state plus a persisted routing
  // marker whose served model matches the arriving selection means the TUI
  // re-imported the last user message's fallback model. Return the session to
  // its recorded original when that original is still admissible; otherwise
  // (no marker, mismatch, original cooling/blocked/vetoed/off-chain) leave
  // the selection exactly as it arrived. Runs before the preflight and the
  // preemptive skip so both re-validate the returned model under the same
  // admission rules.
  if (wasFresh && hookModelKey) {
    applyResumeReturn(
      {
        sessionId,
        agentName,
        output,
        snapshot,
        fallbackOnClaudeDegraded,
        marker: freshMarker,
      },
      ctx.store,
      ctx.chains,
      ctx.logger,
      ctx.blocked,
      familyVeto,
    );
  }

  if (hookModelKey) {
    applyLiveReturn(
      { sessionId, agentName, output, snapshot, fallbackOnClaudeDegraded },
      ctx.store,
      ctx.logger,
      ctx.blocked,
      familyVeto,
    );
  }

  applyAvailabilityPreflight(
    { sessionId, agentName, output, snapshot, fallbackOnClaudeDegraded },
    ctx.store,
    ctx.chains,
    ctx.logger,
    familyVeto,
    agentName ? ctx.blocked.get(agentName) : undefined,
    ctx.config.maxDepth,
  );

  const preflightModel = output.message.model;
  const mayRetainHostPreference =
    freshHostPreference &&
    !!hookModelKey &&
    !!preflightModel &&
    `${preflightModel.providerID}/${preflightModel.modelID}` === hookModelKey &&
    !(agentName && ctx.blocked.get(agentName)?.has(hookModelKey)) &&
    !familyVeto?.(hookModelKey);

  // A child arriving off its agent's configured ladder carries its parent's
  // model pin. Identity is read only when the pin is cooling, the one case
  // where it changes routing.
  const preflightKey = preflightModel
    ? (`${preflightModel.providerID}/${preflightModel.modelID}` as ModelKey)
    : undefined;
  let pinnedChild = false;
  if (
    preflightKey &&
    agentName &&
    ctx.primaryAgents.has(agentName) &&
    chain?.length &&
    !chain.includes(preflightKey) &&
    ctx.store.health.isInCooldown(preflightKey, sessionId)
  ) {
    await readSessionIdentity(sessionId, client, ctx.store);
    pinnedChild = state.isSubagent === true;
  }

  applyPreemptiveSkip(
    {
      sessionId,
      agentName,
      output,
      snapshot,
      fallbackOnClaudeDegraded,
      pinnedChild,
    },
    ctx.store,
    ctx.chains,
    ctx.config,
    ctx.logger,
    ctx.blocked,
    familyVeto,
  );

  // Record the accepted selection after preflight and preemptive routing.
  // V2 switchModel selects subsequent requests; an already prepared request can
  // still reach the old model. A rejected switch retains the original selection.
  const servedModel = output.message.model;
  if (servedModel) {
    const servedKey =
      `${servedModel.providerID}/${servedModel.modelID}` as ModelKey;
    let redirectFailed = false;
    if (applyRedirect && hookModel && servedKey !== hookModelKey) {
      try {
        await applyRedirect(hookModelKey as ModelKey, servedKey);
      } catch (err) {
        redirectFailed = true;
        output.message.model = {
          providerID: hookModel.providerID,
          modelID: hookModel.modelID,
        };
        ctx.logger.warn("routing.redirect_apply_failed", {
          sessionId,
          from: hookModelKey,
          to: servedKey,
          err: errorSummary(err),
        });
      }
    }
    const finalModel = output.message.model;
    if (finalModel) {
      if (
        mayRetainHostPreference &&
        !redirectFailed &&
        !state.intendedModel &&
        hookModelKey
      ) {
        state.intendedModel = hookModelKey;
      }
      state.lastServedModel =
        `${finalModel.providerID}/${finalModel.modelID}` as ModelKey;
      // Persist the routing marker so a restarted process can tell a stale
      // fallback pin from a deliberate selection. `served` is the
      // model this dispatch will persist on the user message; `original` is
      // the session's recorded pre-fallback model (equal on ordinary turns,
      // which keeps a deliberate user pick safe from the resume return).
      // Fire-and-forget with internal fail-open logging: writeMarker never
      // throws, and a lost write only costs one resumed turn on the fallback
      // rung — never a wrong redirect.
      if (state.originalModel && ctx.store.routing) {
        void ctx.store.routing.writeMarker(
          sessionId,
          state.lastServedModel,
          state.originalModel,
        );
      }
      if (state.intendedModel && ctx.store.intent) {
        void ctx.store.intent.writeMarker(
          sessionId,
          state.lastServedModel,
          state.intendedModel,
        );
      }
    }
  }
}

function armTtft(
  ctx: PluginContext,
  client: OrchestratorClient,
  sessionId: string,
  agentName: string | null,
): void {
  ctx.ttft.arm(sessionId, ctx.config.ttftMs, () => {
    void handleTtftTimeout(ctx, client, sessionId, agentName);
  });
}

// chat.message admits context-only/noReply and native-subtask messages too;
// it does not prove a model call will follow. The first conversation request
// consumes the pending round; later tool-loop requests never re-arm TTFT.
export function handleChatParams(
  ctx: PluginContext,
  client: OrchestratorClient,
  input: unknown,
): void {
  confirmOpenCallFromChatParams(ctx, input);
  const chatInput = normalizeChatMessageInput(input);
  if (!chatInput) return;
  const sessionId = chatInput.sessionID ?? chatInput.sessionId ?? "";
  if (!sessionId) return;
  const agentName = ctx.store.sessions.get(sessionId).agentName;
  if (chatInput.agent && agentName && chatInput.agent !== agentName) return;
  if (!ctx.ttftPending.delete(sessionId)) return;
  armTtft(ctx, client, sessionId, chatInput.agent ?? agentName);
}

// Carries the facts a parent needs to judge whether to relaunch a helper.
interface SubagentHandoff {
  agent: string | null;
  reason: string;
  cause: string;
  failedModel: ModelKey | null;
  cooldownMs?: number;
  nextModel: ModelKey | null;
}

// A sequence distinguishes handoffs of the same child within one millisecond.
let handoffSequence = 0;

// Hands a subagent session back to its parent by aborting it. Used when the
// child cannot be re-served in place (subagent skip, exhausted chain, or a
// suppressed replay whose current rung is dead): without the abort the child
// can sit in the host's retry loop with nothing left to serve, and the parent
// Task wait never regains control. Abort on an already-dead session errors
// and is logged, never thrown.
async function abortSubagentSession(
  ctx: PluginContext,
  client: OrchestratorClient,
  sessionId: string,
  eventPrefix: string,
  handoff: SubagentHandoff,
): Promise<void> {
  const parent = ctx.store.sessions.get(sessionId).parentSessionId;
  if (parent && client.session.synthetic) {
    const agent = handoff.agent ?? "unknown";
    const minutes = Math.ceil((handoff.cooldownMs ?? 0) / 60_000);
    const cooldown =
      handoff.cooldownMs === undefined || handoff.cooldownMs <= 0
        ? ""
        : handoff.cooldownMs < 60_000
          ? ", avoided for under a minute"
          : `, avoided for about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    const text = [
      `OpenCode Model Routing is requesting cancellation of subagent session ${sessionId} (${agent}).`,
      'This is an automatic routing handoff, not an operator request. If a subsequent native "Subagent cancelled" report appears, this notice explains the reason for OMR\'s cancellation request.',
      `Cause: ${handoff.cause}`,
      `Failed model: ${handoff.failedModel ?? "unknown"}${cooldown}.`,
      handoff.nextModel
        ? `This handoff selected fallback candidate ${handoff.nextModel}; a fresh launch may route differently.`
        : "This handoff selected no fallback candidate.",
    ].join("\n");
    try {
      await client.session.synthetic({
        path: { id: parent },
        body: {
          id: `msg_omr_handoff_${sessionId}_${Date.now()}-${++handoffSequence}`,
          text,
          description: `Routing handoff: requesting cancellation of ${agent} helper`,
          resume: false,
          metadata: {
            source: "opencode-model-routing",
            childID: sessionId,
            agent,
            reason: handoff.reason,
            failedModel: handoff.failedModel,
            nextModel: handoff.nextModel,
          },
        },
      });
      ctx.logger.info("fallback.subagent_notice", {
        sessionId,
        parentSessionId: parent,
        reason: handoff.reason,
        nextModel: handoff.nextModel,
      });
    } catch (err) {
      ctx.logger.error("fallback.subagent_notice_failed", {
        sessionId,
        reason: handoff.reason,
        err: String(err),
      });
    }
  }
  try {
    await client.session.abort({ path: { id: sessionId } } as never);
  } catch (err) {
    ctx.logger.error(`${eventPrefix}.subagent_abort_failed`, {
      sessionId,
      err: errorSummary(err),
    });
  }
}

/**
 * TTFT replay entrance. The centralized exhaustion guard runs synchronously
 * before the first await: confirmed mid-task Claude exhaustion suppresses
 * the replay with zero SDK calls (AC4/AC5).
 */
export async function handleTtftTimeout(
  ctx: PluginContext,
  client: OrchestratorClient,
  sessionId: string,
  agentName: string | null,
): Promise<void> {
  if (shouldSuppressReplay(sessionId, ctx)) return;
  const chain = agentName ? (ctx.chains.get(agentName) ?? []) : [];
  // Blocklist follows agent identity: unresolved identity leaves it inactive.
  const blocked = agentName ? ctx.blocked.get(agentName) : undefined;
  // Subagent-aware routing (Part 2): mirror the pattern at lines 463 and 499
  // in handleEvent's session.error/session.status paths. detectSubagent
  // already try/catch-defaults to false on session.get failure (EC5).
  const isSubagent = await detectSubagent(sessionId, client, ctx.store);
  const familyVeto = await buildFamilyVeto(ctx, client, sessionId, agentName);
  try {
    const result = await attemptFallback({
      sessionId,
      reason: "ttft_timeout",
      chain,
      client,
      store: ctx.store,
      config: ctx.config,
      logger: ctx.logger,
      isSubagent,
      blocked,
      unavailableVeto:
        claudeUnavailableVeto(
          readAvailabilitySnapshot(),
          agentName ? ctx.claudeDegraded.has(agentName) : false,
        ) ?? undefined,
      familyVeto,
      replayTail: ctx.replayTail,
    });
    if (isSubagent && result.success && result.subagentSkipped) {
      // Unlike session.error, a TTFT timeout has no provider error to
      // terminate the child. Abort only this stalled-child path so the parent
      // Task wait observes a terminal cancellation and regains control.
      // A lone timeout cools the model for this child only, so the notice
      // reports avoidance only when a relaunched child would also meet it.
      const failedModel = result.cooldownTarget ?? null;
      const shared =
        failedModel !== null && ctx.store.health.isInCooldown(failedModel);
      await abortSubagentSession(ctx, client, sessionId, "ttft", {
        agent: agentName,
        reason: "ttft_timeout",
        cause: `no first token within ${ctx.config.ttftMs} ms (ttft_timeout)`,
        failedModel,
        cooldownMs: shared
          ? ctx.store.health.get(failedModel).cooldownUntil - Date.now()
          : undefined,
        nextModel: result.fallbackModel ?? null,
      });
    }
  } catch (err) {
    ctx.logger.error("ttft.callback_failed", {
      sessionId,
      err: errorSummary(err),
    });
  }
}

export interface EventInputShape {
  type?: string;
  properties?: {
    sessionID?: string;
    sessionId?: string;
    // message.removed carries the removed row's id — closes the in-flight
    // call record for a message that no longer exists. message.part.delta
    // carries its owning row's id plus the streamed delta text at the
    // properties level.
    messageID?: string;
    // Streamed delta text of a message.part.delta event.
    delta?: string;
    // Real OpenCode session.error payload shape — see classifier.ts
    // SessionErrorLike for the nested {name, data:{...}} contract.
    error?: {
      name?: string;
      data?: SessionErrorData;
    };
    // session.status retry shape per packages/opencode/src/session/status.ts:8-30.
    // action.reason is the typed structural signal (P33: prefer over message text).
    status?: {
      type?: "idle" | "busy" | "retry";
      message?: string;
      action?: {
        reason?: string;
        provider?: string;
        title?: string;
        message?: string;
        label?: string;
        link?: string;
      };
    };
    part?: {
      type?: string;
      text?: string;
      sessionID?: string;
      sessionId?: string;
      // The part's owning message row. The TTFT clear verifies it against
      // the AssistantProvenance registry before treating the part as
      // assistant-generated output.
      messageID?: string;
      // Internal marker: normalizeV2Event sets it on V2 stream events that
      // are assistant-generated output by event type (text/reasoning
      // deltas, tool events). Real V1 hosts never send it; only events this
      // plugin synthesized from those event types carry it.
      assistantVerified?: boolean;
    };
    info?: {
      id?: string;
      sessionID?: string;
      sessionId?: string;
      role?: "user" | "assistant";
      // Agent named on the persisted row. The host persists agent+model
      // before processing a request (the main loop and compaction alike),
      // so an incomplete assistant row's agent + providerID/modelID mark
      // the call that is currently in flight.
      agent?: string;
      // Assistant messages carry the model that produced them
      // (@opencode-ai/sdk AssistantMessage.modelID/providerID). Present on
      // message.updated; used to attribute the failure cooldown to the
      // message's own model.
      modelID?: string;
      providerID?: string;
      // AssistantMessage.time — `completed` present means the call behind
      // the row finished and its in-flight record closes.
      time?: { created?: unknown; completed?: unknown };
      error?: SessionErrorLike;
    };
  };
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

// Structural action.reason → ErrorCategory mapping. Keys mirror the OpenCode
// RetryReason union (packages/opencode/src/session/retry.ts) — the
// `(string & {})` open-ended form means unknown reasons gracefully fall
// through to text-pattern classification. Co-locating the map here keeps
// the single source of truth next to the EventInputShape definition.
const REASON_TO_CATEGORY: Record<string, ErrorCategory> = {
  account_rate_limit: "rate_limit",
  free_tier_limit: "quota_exhausted",
};

function isActionShape(action: unknown): boolean {
  if (!isRecord(action)) return false;
  const a = action as Record<string, unknown>;
  return (
    isOptionalString(a.reason) &&
    isOptionalString(a.provider) &&
    isOptionalString(a.title) &&
    isOptionalString(a.message) &&
    isOptionalString(a.label) &&
    isOptionalString(a.link)
  );
}

function isEventInputShape(event: unknown): event is EventInputShape {
  if (!isRecord(event)) return false;
  if (!isOptionalString(event.type)) return false;
  if (event.properties === undefined) return true;
  if (!isRecord(event.properties)) return false;

  const props = event.properties;
  if (!isOptionalString(props.sessionID) || !isOptionalString(props.sessionId))
    return false;
  if (!isOptionalString(props.messageID)) return false;
  if (!isOptionalString(props.delta)) return false;
  if (props.error !== undefined) {
    if (!isRecord(props.error)) return false;
    const error = props.error;
    if (!isOptionalString(error.name)) return false;
    if (error.data !== undefined && !isRecord(error.data)) return false;
  }
  if (props.status !== undefined) {
    if (!isRecord(props.status)) return false;
    if (!isOptionalString(props.status.type)) return false;
    if (!isOptionalString(props.status.message)) return false;
    if (
      props.status.action !== undefined &&
      !isActionShape(props.status.action)
    )
      return false;
  }
  if (props.part !== undefined) {
    if (!isRecord(props.part)) return false;
    if (
      !isOptionalString(props.part.type) ||
      !isOptionalString(props.part.text)
    )
      return false;
    if (
      !isOptionalString(props.part.sessionID) ||
      !isOptionalString(props.part.sessionId)
    )
      return false;
    if (!isOptionalString(props.part.messageID)) return false;
    if (
      props.part.assistantVerified !== undefined &&
      typeof props.part.assistantVerified !== "boolean"
    )
      return false;
  }
  if (props.info !== undefined) {
    if (!isRecord(props.info)) return false;
    const info = props.info;
    if (!isOptionalString(info.id)) return false;
    if (!isOptionalString(info.sessionID) || !isOptionalString(info.sessionId))
      return false;
    if (!isOptionalString(info.agent)) return false;
    if (
      info.role !== undefined &&
      info.role !== "user" &&
      info.role !== "assistant"
    )
      return false;
    if (info.error !== undefined) {
      if (!isRecord(info.error)) return false;
      if (!isOptionalString(info.error.name)) return false;
      if (info.error.data !== undefined && !isRecord(info.error.data))
        return false;
    }
    if (!isOptionalString(info.modelID) || !isOptionalString(info.providerID))
      return false;
    if (info.time !== undefined && !isRecord(info.time)) return false;
  }
  return true;
}

export function normalizeEventInput(
  input: unknown,
): EventInputShape | undefined {
  // OpenCode's event hook passes `{ event }`; undefined registration probes
  // are treated as no-op compatibility inputs.
  if (!isRecord(input)) return undefined;
  return isEventInputShape(input.event) ? input.event : undefined;
}

// Generated assistant content on a part: streamed text or reasoning with a
// nonempty payload, or a tool part — a call or its output, either of which
// proves the model did work. step-start/step-finish/snapshot/patch and the
// other metadata part types carry no generated content and never qualify.
function isAssistantOutputPart(part: {
  type?: string;
  text?: string;
}): boolean {
  if (part.type === "tool") return true;
  return (
    (part.type === "text" || part.type === "reasoning") &&
    typeof part.text === "string" &&
    part.text.length > 0
  );
}

// Provenance gate for the V1 TTFT clear. A part clears the timer only when
// its message row was identified by an earlier message.updated as an
// assistant row of the same session — or when the event was synthesized by
// normalizeV2Event from a V2 stream event type that is assistant-generated
// by definition (text/reasoning deltas, tool events).
function isVerifiedAssistantPart(
  ctx: PluginContext,
  part: { messageID?: string; assistantVerified?: boolean },
  sessionId: string,
): boolean {
  if (part.assistantVerified === true) return true;
  return (
    part.messageID !== undefined &&
    ctx.assistantProvenance.verified(part.messageID, sessionId)
  );
}

type TypedFailureSource =
  | "session_error"
  | "message_updated"
  | "session_status"
  // OpenCode 2 retry-hook entrance — the single classified failure path
  // under the V2 runtime (session.error / session.status events are not
  // fed into the pipeline there, so dedup never sees two V2 copies).
  | "v2_retry";

function bounded(value: unknown, max: number): string | null {
  return typeof value === "string" ? value.slice(0, max) : null;
}

/**
 * Stable failure fingerprint across error representations.
 *
 * One provider failure reaches the plugin twice: as the transient
 * session.error payload and again on the persisted message.updated copy.
 * The two copies can disagree on isRetryable (true while the provider still
 * reports the failure retryable, false once the turn terminates) and on
 * whether responseBody survived serialization, so only the identity-bearing
 * fields both copies carry take part: the error name (case-folded and
 * trimmed — NamedError spelling has drifted across OpenCode versions), the
 * status code, and the bounded message text. Both representations of one
 * failure therefore dedup to a single dispatch regardless of which copy
 * arrives first.
 */
export function failureFingerprint(error: SessionErrorLike): string {
  const data = error.data ?? {};
  return JSON.stringify({
    name: (error.name ?? "").trim().toLowerCase() || null,
    statusCode: typeof data.statusCode === "number" ? data.statusCode : null,
    message: bounded(data.message, 256)?.trim() ?? null,
  });
}

// Bounded error text for the message-parsed reset boundary: provider message
// first, then responseBody — the same scan order the classifier uses. Both
// segments are bounded so a large body cannot bloat the signal payload.
function buildErrorText(error: SessionErrorLike): string | undefined {
  const data = error.data ?? {};
  const message = bounded(data.message, 1024);
  const body = bounded(data.responseBody, 2048);
  const text = [message, body]
    .filter((segment): segment is string => !!segment)
    .join("\n");
  return text.length > 0 ? text : undefined;
}

interface TypedFailureInput {
  source: TypedFailureSource;
  sessionId: string;
  messageId?: string;
  category: ErrorCategory;
  fingerprint: string;
  // Model identity carried by the signal itself (message.updated info
  // providerID/modelID). attemptFallback attributes the cooldown to it
  // instead of state.currentModel — see AttemptFallbackArgs.failedModel.
  failedModel?: ModelKey;
  // Provider token from a model-less signal (session.status
  // action.provider, session.error data.providerID). Never a ModelKey
  // source on its own — only a filter over open in-flight call records.
  providerHint?: string;
  // Agent named by the signal itself (message.updated info.agent). When it
  // differs from the session's tracked agent, the failure is isolated: the
  // failing model is cooled but the parent session is not rotated.
  attributedAgent?: string | null;
  // Bounded failure text supplies a reset boundary without changing attribution.
  errorText?: string;
  retryAttempt?: number;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function hasV2ChildLadder(ctx: PluginContext, state: SessionState): boolean {
  return Boolean(
    ctx.replayTail &&
    state.isSubagent &&
    state.agentName &&
    ctx.chains.get(state.agentName)?.length,
  );
}

// Suppressed-entrance recovery: the guard fired because the session's
// current rung is Anthropic and the availability snapshot says that provider
// is dead. Returning here (the pre-fix behavior) pinned the session to the
// dead rung forever — every later failure signal was suppressed before
// attemptFallback could advance the chain, and subagents were never handed
// back to their parents. Instead: advance the bookkeeping past the dead
// rung (a pure state move — no replay, no SDK prompt path) and abort the
// session when it is a subagent so the parent Task wait regains control.
async function advancePastUnavailableRung(
  ctx: PluginContext,
  client: OrchestratorClient,
  sessionId: string,
): Promise<void> {
  const state = ctx.store.sessions.get(sessionId);
  const failedModel = state.currentModel;
  const agentName = state.agentName ?? null;
  const chain = agentName ? (ctx.chains.get(agentName) ?? []) : [];
  const blocked = agentName ? ctx.blocked.get(agentName) : undefined;
  const familyVeto = await buildFamilyVeto(ctx, client, sessionId, agentName);
  const next = resolveFallbackModel(
    state.currentModel,
    chain,
    state.fallbackDepth,
    ctx.store.health.forSession(sessionId),
    ctx.config.maxDepth,
    blocked,
    claudeUnavailableVeto(
      readAvailabilitySnapshot(),
      agentName ? ctx.claudeDegraded.has(agentName) : false,
    ) ?? undefined,
    familyVeto,
  );
  if (next) {
    if (!state.originalModel && state.currentModel) {
      state.originalModel = state.currentModel;
    }
    const from = state.currentModel;
    state.currentModel = next;
    state.fallbackDepth += 1;
    state.lastFallbackAt = Date.now();
    ctx.logger.info("availability.advanced_past_unavailable", {
      sessionId,
      from,
      to: next,
      agent: agentName,
    });
  }
  const isSubagent = await detectSubagent(sessionId, client, ctx.store);
  if (isSubagent) {
    await abortSubagentSession(ctx, client, sessionId, "failure", {
      agent: agentName,
      reason: "availability",
      cause: "the availability snapshot marks the current model unavailable",
      failedModel: failedModel ?? null,
      nextModel: next ?? null,
    });
  }
}

async function handleFailureSignal(
  ctx: PluginContext,
  client: OrchestratorClient,
  input: TypedFailureInput,
): Promise<ReplayResult | undefined> {
  const state = ctx.store.sessions.get(input.sessionId);
  const v2Retry = input.source === "v2_retry";
  // A confirmed V2 child can move off Claude before a host retry. Let the
  // normal availability veto select its next rung instead of aborting it.
  if (
    !(v2Retry && hasV2ChildLadder(ctx, state)) &&
    shouldSuppressReplay(input.sessionId, ctx)
  ) {
    await advancePastUnavailableRung(ctx, client, input.sessionId);
    return undefined;
  }

  // Attribution. Identity-carrying signals (message.updated info
  // providerID/modelID, the V2 retry event model) name the failing model
  // directly. Model-less signals (session.status retry, session.error)
  // attribute through the open in-flight call records: a provider token on
  // the signal must match the unique open call on that provider, or — with
  // no token — exactly one open call must exist. Anything else is
  // unattributed: log it and stop, with NO cooldown and NO rotation.
  // Falling back to the session's last-served model here is exactly the
  // 2026-10-07 misattribution (a pinned-compaction quota failure benching
  // the healthy model serving the parent session). A provider token alone
  // never becomes a ModelKey.
  let failedModel = input.failedModel;
  let messageId = input.messageId;
  let attributedAgent = input.attributedAgent ?? null;
  if (!failedModel) {
    const attributed = ctx.calls.attribute(input.sessionId, input.providerHint);
    if (!attributed) {
      ctx.logger.warn("failure.unattributed", {
        sessionId: input.sessionId,
        source: input.source,
        category: input.category,
        providerHint: input.providerHint ?? null,
        openCalls: ctx.calls.openCalls(input.sessionId).length,
      });
      return undefined;
    }
    failedModel = `${attributed.providerID}/${attributed.modelID}` as ModelKey;
    messageId ??= attributed.messageId;
    attributedAgent ??= attributed.agent;
  }

  // Scope both V2 keys to the failed model: even the same error and attempt
  // can come from a second model after a switch. V1 still correlates its
  // transient and persisted copies by category and available message ID.
  const isSubagent = v2Retry ? state.isSubagent === true : undefined;
  const scopedChildRetry =
    isSubagent && input.failedModel && input.retryAttempt !== undefined;
  const familyKey = scopedChildRetry
    ? JSON.stringify([input.sessionId, failedModel, input.retryAttempt])
    : v2Retry && !isSubagent
      ? JSON.stringify([
          input.sessionId,
          failedModel,
          input.category,
          messageId,
        ])
      : `${input.sessionId}\u0000${input.category}\u0000${messageId ?? ""}`;
  const identity = {
    sessionId: input.sessionId,
    messageId,
    fingerprint:
      scopedChildRetry || (v2Retry && !isSubagent)
        ? JSON.stringify([input.fingerprint, failedModel])
        : input.fingerprint,
    familyKey,
  };
  let duplicate = false;
  try {
    duplicate = ctx.store.failures.begin(identity) === "duplicate";
  } catch (err) {
    ctx.logger.warn("failure.dedup_failed", {
      sessionId: input.sessionId,
      source: input.source,
      err: errorSummary(err),
    });
  }

  ctx.logger.debug("failure.signal", {
    sessionId: input.sessionId,
    messageId,
    source: input.source,
    category: input.category,
    failedModel,
    duplicate,
  });
  // A concurrent request can reuse the same model and attempt. Let it
  // retry on a healthy rung already selected, without replaying side effects.
  if (
    duplicate &&
    !(
      scopedChildRetry &&
      state.currentModel &&
      state.currentModel !== failedModel
    )
  ) {
    return undefined;
  }

  const agentName = await resolveAgentName(input.sessionId, client, ctx.store);

  // Cross-agent isolation (the compaction case): the failing call belongs
  // to a different agent inside this session than the tracked conversation
  // agent. Cool the failing model under existing category rules and leave
  // everything else untouched — no chain resolution, no replay tail
  // (abort/prompt), no parent state mutation, and the TTFT timer
  // keeps running for the conversation's own call. The next use of the
  // cooled model is handled by the existing preemptive redirect.
  if (attributedAgent && agentName && attributedAgent !== agentName) {
    ctx.logger.info("failure.isolated_cooldown", {
      sessionId: input.sessionId,
      agent: attributedAgent,
      sessionAgent: agentName,
      model: failedModel,
      messageId: messageId ?? null,
      reason: input.category,
      source: input.source,
    });
    return await attemptFallback({
      sessionId: input.sessionId,
      reason: input.category,
      chain: [],
      client,
      store: ctx.store,
      config: ctx.config,
      logger: ctx.logger,
      failedModel,
      cooldownOnly: true,
      quotaBoundary: ctx.quotaBoundary,
      errorText: input.errorText,
    });
  }

  // The session's own call terminated; clear the TTFT timer it armed.
  if (!duplicate && ctx.ttft.has(input.sessionId)) {
    ctx.ttft.clear(input.sessionId);
  }
  const chain = agentName ? (ctx.chains.get(agentName) ?? []) : [];
  // Blocklist follows agent identity: unresolved identity leaves it inactive.
  const blocked = agentName ? ctx.blocked.get(agentName) : undefined;
  const child =
    isSubagent ?? (await detectSubagent(input.sessionId, client, ctx.store));
  const familyVeto = await buildFamilyVeto(
    ctx,
    client,
    input.sessionId,
    agentName,
  );
  const result = await attemptFallback({
    sessionId: input.sessionId,
    reason: input.category,
    chain,
    client,
    store: ctx.store,
    config: ctx.config,
    logger: ctx.logger,
    isSubagent: child,
    keepSelectedOnly: duplicate,
    failedModelPinned:
      child &&
      agentName !== null &&
      ctx.primaryAgents.has(agentName) &&
      !chain.includes(failedModel),
    failedModel,
    errorText: input.errorText,
    blocked,
    unavailableVeto:
      claudeUnavailableVeto(
        readAvailabilitySnapshot(),
        agentName ? ctx.claudeDegraded.has(agentName) : false,
      ) ?? undefined,
    familyVeto,
    replayTail: ctx.replayTail,
    // Classified-failure dispatch is the only entrance that carries the
    // provider-reported boundary consumer: once per dedup-collapsed
    // quota_exhausted / rate_limit failure, never on a routing decision.
    quotaBoundary: ctx.quotaBoundary,
  });
  // Give the parent a terminal report when the child cannot use its ladder
  // or has exhausted it. A continuing child needs neither notice nor abort.
  if (
    child &&
    (result.subagentSkipped || result.error === "exhausted") &&
    !(v2Retry && state.v2ChildHandedBack)
  ) {
    if (v2Retry) state.v2ChildHandedBack = true;
    // The notice reaches the parent as user-role input, so it carries the
    // classified category only, never provider-supplied error text.
    await abortSubagentSession(ctx, client, input.sessionId, "failure", {
      agent: agentName,
      reason: input.category,
      cause: `provider error classified as ${input.category}`,
      failedModel: result.cooldownTarget ?? null,
      cooldownMs: result.cooldownMs,
      nextModel: result.subagentSkipped ? (result.fallbackModel ?? null) : null,
    });
  }
  // OpenCode may deliver an event before the Hooks.config callback has
  // populated chains. Preserve the existing lifecycle behavior: the same
  // signal may retry after config becomes available. Other failures remain
  // deduped to prevent repeated recovery churn.
  if (!result.success && result.error === "no chain") {
    ctx.store.failures.forget(identity);
  }
  return result;
}

export function sanitizeChatParamsOutput(output: unknown): void {
  if (!isRecord(output) || !isRecord(output.options)) return;
  delete output.options.fallback_models;
}

/**
 * chat.params fires once per LLM request — compaction included — carrying
 * {sessionID, agent, model}. Confirm the matching open in-flight call
 * record: refresh its recency and let an agent-less record adopt the
 * request's agent. Rows (message.updated) are the identity authority; this
 * only confirms and enriches. Exported for direct unit testing.
 */
export function confirmOpenCallFromChatParams(
  ctx: PluginContext,
  input: unknown,
): void {
  if (!isRecord(input)) return;
  const sessionId =
    nonEmptyString(input.sessionID) ?? nonEmptyString(input.sessionId);
  if (!sessionId) return;
  const modelRaw = isRecord(input.model) ? input.model : undefined;
  const providerID = nonEmptyString(modelRaw?.providerID);
  // The Model type spells the id field `id`; `modelID` accepted as a
  // defensive alias (chat.message uses that spelling).
  const modelID =
    nonEmptyString(modelRaw?.id) ?? nonEmptyString(modelRaw?.modelID);
  if (!providerID || !modelID) return;
  const agent = nonEmptyString(input.agent);
  ctx.calls.confirm(sessionId, { agent, providerID, modelID });
}

export async function handleEvent(
  ctx: PluginContext,
  client: OrchestratorClient,
  event: EventInputShape | undefined,
): Promise<void> {
  // Defensive: OpenCode may invoke event with undefined during registration.
  if (!event) return;
  const props = event.properties ?? {};

  switch (event.type) {
    case "session.error": {
      const sessionId = props.sessionID ?? props.sessionId ?? "";
      if (!sessionId) return;
      if (!props.error) return;
      const category = classifySessionError(props.error);
      if (!category) {
        ctx.ttft.clear(sessionId);
        ctx.ttftPending.delete(sessionId);
        return;
      }
      await handleFailureSignal(ctx, client, {
        source: "session_error",
        sessionId,
        category,
        fingerprint: failureFingerprint(props.error),
        // data.providerID is the session.error equivalent of
        // status.action.provider: a provider token to match against open
        // call records, never a ModelKey source on its own.
        providerHint: nonEmptyString(props.error.data?.providerID),
        errorText: buildErrorText(props.error),
      });
      return;
    }
    case "session.status": {
      const sessionId = props.sessionID ?? props.sessionId ?? "";
      if (!sessionId) return;
      // Structural first (P33): typed action.reason on retry status events is
      // an Effect Schema field; prefer it over lossy text-pattern matching.
      // Map definition lives at REASON_TO_CATEGORY near the top of this file.
      const status = props.status;
      let category: ReturnType<typeof classifyRetryStatusText> = null;
      const reason = status?.action?.reason;
      if (status?.type === "retry" && reason) {
        // Open-ended (string & {}) future reasons fall through to text scan.
        category = REASON_TO_CATEGORY[reason] ?? null;
      }
      if (!category) {
        category = classifyRetryStatusText(status?.message);
      }
      if (!category) return;
      await handleFailureSignal(ctx, client, {
        source: "session_status",
        sessionId,
        category,
        fingerprint: JSON.stringify({
          reason: status?.action?.reason ?? null,
          provider: status?.action?.provider ?? null,
          message: bounded(status?.message, 256),
        }),
        // action.provider is a provider token for attributing the model-less
        // signal to the unique open call on that provider — never a ModelKey
        // source on its own.
        providerHint: nonEmptyString(status?.action?.provider),
        errorText: bounded(status?.message, 1024) ?? undefined,
      });
      return;
    }
    case "message.updated": {
      const info = props.info;
      // In-flight call tracking: the host persists the assistant row
      // (agent + model) before processing the request, so an incomplete
      // assistant row's arrival marks the call as open; the row's terminal
      // updates (error persisted or time.completed set) close it.
      if (info && info.role === "assistant" && info.id) {
        const trackSessionId =
          props.sessionID ??
          props.sessionId ??
          info.sessionID ??
          info.sessionId ??
          "";
        if (trackSessionId) {
          // Provenance for the TTFT clear: this row identifies info.id as
          // an assistant message of this session. Recorded for terminal and
          // in-flight rows alike — a tool output part can arrive after the
          // call record closed but still proves generated output.
          ctx.assistantProvenance.record(info.id, trackSessionId);
          const completed = info.time?.completed !== undefined;
          if (info.error || completed) {
            ctx.calls.closeMessage(trackSessionId, info.id);
          } else {
            const providerID = nonEmptyString(info.providerID);
            const modelID = nonEmptyString(info.modelID);
            if (providerID && modelID) {
              ctx.calls.open({
                sessionId: trackSessionId,
                messageId: info.id,
                agent: nonEmptyString(info.agent) ?? null,
                providerID,
                modelID,
              });
            }
          }
        }
      }
      if (!info || info.role !== "assistant" || !info.error) return;
      const sessionId =
        props.sessionID ??
        props.sessionId ??
        info.sessionID ??
        info.sessionId ??
        "";
      if (!sessionId) return;
      const category = classifySessionError(info.error);
      if (!category) {
        ctx.ttft.clear(sessionId);
        ctx.ttftPending.delete(sessionId);
        return;
      }
      // The persisted assistant message names the model that actually
      // served the failing request. Attribute the failure to it so the
      // cooldown lands on the failing model even when session state has
      // already advanced past it (subagent short-circuit advance).
      const failedModel =
        typeof info.providerID === "string" &&
        info.providerID.length > 0 &&
        typeof info.modelID === "string" &&
        info.modelID.length > 0
          ? (`${info.providerID}/${info.modelID}` as ModelKey)
          : undefined;
      await handleFailureSignal(ctx, client, {
        source: "message_updated",
        sessionId,
        messageId: info.id,
        category,
        fingerprint: failureFingerprint(info.error),
        failedModel,
        attributedAgent: nonEmptyString(info.agent) ?? null,
        errorText: buildErrorText(info.error),
      });
      return;
    }
    case "message.removed": {
      // A removed row's call is over (revert, cleanup): its record closes
      // so a later model-less signal cannot attribute to a call that no
      // longer exists.
      const sessionId = props.sessionID ?? props.sessionId ?? "";
      const messageId = props.messageID;
      if (sessionId && messageId) {
        ctx.calls.closeMessage(sessionId, messageId);
      }
      return;
    }
    case "message.part.updated":
    case "session.step.first-token": {
      // First verified assistant output or the V2 host's first-token signal.
      const part = props.part;
      const sessionId =
        part?.sessionID ??
        part?.sessionId ??
        props.sessionID ??
        props.sessionId ??
        "";
      if (!sessionId) return;
      if (event.type === "message.part.updated") {
        if (!part || !isAssistantOutputPart(part)) return;
        if (!isVerifiedAssistantPart(ctx, part, sessionId)) return;
      }
      if (ctx.ttft.has(sessionId)) {
        ctx.ttft.clear(sessionId);
        ctx.logger.debug("ttft.cleared_on_token", { sessionId });
      }
      return;
    }
    case "message.part.delta": {
      // Streamed form of the same rule: a nonempty delta clears only for a
      // message row identified as an assistant row of this session. Empty
      // deltas carry no tokens.
      const sessionId = props.sessionID ?? props.sessionId ?? "";
      const messageID = props.messageID;
      if (!sessionId || !messageID) return;
      const delta = props.delta;
      if (typeof delta !== "string" || delta.length === 0) return;
      if (!ctx.assistantProvenance.verified(messageID, sessionId)) return;
      if (ctx.ttft.has(sessionId)) {
        ctx.ttft.clear(sessionId);
        ctx.logger.debug("ttft.cleared_on_token", {
          sessionId,
          messageId: messageID,
        });
      }
      return;
    }
    case "session.idle":
      // The round ended: the session loop drained, no call can still be in
      // flight, and the request the TTFT timer watched can no longer
      // produce a first token. Close the session's open records so a
      // missed terminal row update cannot poison later attribution, and
      // drop the timer. Under V2 this case is reached through
      // normalizeV2Event's round-end mapping.
      {
        const sessionId = props.sessionID ?? props.sessionId ?? "";
        if (sessionId) {
          ctx.calls.completeSession(sessionId);
          ctx.ttft.clear(sessionId);
        }
      }
      return;
    case "session.compacted": {
      // Compaction finished: its agent's open rows close even if the
      // terminal row update never surfaced.
      const sessionId = props.sessionID ?? props.sessionId ?? "";
      if (sessionId) ctx.calls.completeAgent(sessionId, "compaction");
      return;
    }
    case "session.deleted": {
      // The session is gone: nothing can serve its armed request, so the
      // TTFT timer goes with the rest of its state.
      const sessionId = props.sessionID ?? props.sessionId ?? "";
      if (sessionId) {
        ctx.store.failures.clearSession(sessionId);
        ctx.calls.completeSession(sessionId);
        ctx.ttft.clear(sessionId);
        ctx.ttftPending.delete(sessionId);
        ctx.assistantProvenance.dropSession(sessionId);
        // The session cannot be resumed; drop its routing marker so it ages
        // out immediately instead of at the TTL prune. Fail-open.
        if (ctx.store.routing) {
          void ctx.store.routing.clearMarker(sessionId);
        }
        if (ctx.store.intent) {
          void ctx.store.intent.clearMarker(sessionId);
        }
      }
      return;
    }
    default:
      return;
  }
}

// Production quota-boundary consumer, named as an export so the wiring is
// assertable: createPluginHooks installs it unless a deps override supplies
// a resolver (test seam).
export const PRODUCTION_QUOTA_BOUNDARY: QuotaBoundaryResolver =
  resolveProviderReportedBoundary;

export interface PluginHookDeps {
  // Test seam for the quota-boundary consumer. Production omits it and
  // gets PRODUCTION_QUOTA_BOUNDARY.
  quotaBoundary?: QuotaBoundaryResolver;
}

/**
 * applyLoadedChains installs one loadFallbackChains result into the context
 * maps. Mutation is in-place (clear + set) to preserve Map identity for
 * handler closures that hold ctx by reference. Shared by the V1 config hook
 * and the V2 setup so both runtimes keep one reload lifecycle: a re-delivery
 * cannot leave a stale blocklist behind for an agent whose entry disappeared.
 */
export function applyLoadedChains(
  ctx: PluginContext,
  loaded: ReturnType<typeof loadFallbackChains>,
): void {
  ctx.chains.clear();
  for (const [name, chain] of loaded.chains) ctx.chains.set(name, chain);
  ctx.primaryAgents.clear();
  for (const name of loaded.primaryAgents) ctx.primaryAgents.add(name);
  ctx.blocked.clear();
  for (const [name, set] of loaded.blocked) ctx.blocked.set(name, set);
  ctx.families.clear();
  for (const [key, family] of loaded.families) ctx.families.set(key, family);
  ctx.familyDisjoint.clear();
  for (const name of loaded.familyDisjoint) ctx.familyDisjoint.add(name);
  ctx.claudeDegraded.clear();
  for (const name of loaded.claudeDegraded) ctx.claudeDegraded.add(name);
  for (const w of loaded.warnings)
    ctx.logger.warn("loader.warning", { message: w });
  ctx.logger.info("config.loaded", { agentCount: ctx.chains.size });
}

/**
 * createPluginHooks wires the closure-held context into the OpenCode hook
 * signatures. The runtime entry point wraps this in a V1 PluginModule object,
 * while hook payloads remain `unknown` and are narrowed inside handlers because
 * plugin types are not stable across versions per agreement.
 *
 * Tuple-option hot-reload caveat: `pluginOptions` is captured ONCE at plugin
 * initialization. The config-hook reload path fires on OpenCode Config changes
 * but is not guaranteed to re-invoke `pluginModule.server(input, pluginOptions)`
 * with new tuple options; users observing cooldown changes not taking effect
 * should restart OpenCode.
 */
export async function createPluginHooks(
  opts: PluginInput,
  pluginOptions?: unknown,
  deps: PluginHookDeps = {},
): Promise<PluginHooks> {
  const logger = createLogger();
  const ctx = createPluginContext({
    pluginOptions,
    logger,
    quotaBoundary: deps.quotaBoundary ?? PRODUCTION_QUOTA_BOUNDARY,
  });

  // Registration marker: the V1 entry has no other init-time log (its
  // config.loaded waits for the config hook, which OpenCode 2 never calls).
  logger.info("plugin.registered", { runtime: "v1" });

  return {
    "chat.message": async (input: unknown, output: unknown) => {
      const chatInput = normalizeChatMessageInput(input);
      const chatOutput = isChatMessageOutputShape(output) ? output : undefined;
      await handleChatMessage(ctx, opts.client, chatInput, chatOutput);
    },
    event: async (input: unknown) => {
      await handleEvent(ctx, opts.client, normalizeEventInput(input));
    },
    "chat.params": async (input: unknown, output: unknown) => {
      handleChatParams(ctx, opts.client, input);
      sanitizeChatParamsOutput(output);
    },
    // OpenCode calls this hook after plugin init and BEFORE bus.subscribeAll(),
    // so chains are guaranteed populated before any session.status event fires.
    // Ordering proof: packages/opencode/src/plugin/index.ts:217-237 @ 7fe7b9f
    //   for (const hook of hooks) yield* (hook.config?.(cfg))  // awaited
    //   yield* (yield* bus.subscribeAll()).pipe(...)            // then subscribe
    // If OpenCode ever reorders this, the ordering-violation regression test
    // in plugin.test.ts ("event before config") will catch it: chains stay
    // empty, attemptFallback short-circuits with "no chain", no crash.
    // Mutation is in-place (clear + set) to preserve Map identity for handler
    // closures that hold ctx by reference. The blocked map follows the same
    // lifecycle so a re-delivery cannot leave a stale blocklist behind for an
    // agent whose tuple entry disappeared.
    config: async (input: unknown) => {
      applyLoadedChains(
        ctx,
        loadFallbackChains(input, ctx.logger, ctx.pluginOptions),
      );
    },
  };
}

// ---------------------------------------------------------------------------
// OpenCode 2 (V2) integration
//
// OpenCode 2 decodes a package plugin's default export as { id, setup } (or
// { id, effect }) and ignores V1-only members such as server(); V1 loaders
// call server() and ignore setup(). The shared routing policy — chains,
// cooldowns, dedup, family vetoes, replay orchestration — is unchanged; only
// the integration boundary differs:
//
//   - Chains load once from ctx.options (the native `plugins` object
//     options). There is no config hook under V2, so the legacy
//     agent.<name>.options.fallback_models migration scan has nothing to
//     read; the native options path is the only V2 source.
//   - ctx.session.hook("context") replaces chat.message: same bookkeeping
//     (turn-guard clear, preemptive skip) over a synthesized V1
//     output envelope. A preemptive redirect cannot mutate the readonly
//     context-hook model, so the adapter applies it with switchModel().
//   - ctx.session.hook("retry") is the single classified failure entrance,
//     replacing the session.error / session.status / message.updated event
//     paths. One failure passes through the shared dedup and chain selection.
//     After an advance, OMR approves the host retry on the switched model;
//     subagent handoff vetoes that retry.
//   - ctx.event.subscribe maps V2 stream output events (text/reasoning
//     deltas, tool input start/called, step first-token) to the TTFT clear,
//     an execution-terminal event to the round-end TTFT clear, and handles
//     session.deleted cleanup. Feeding session.error /
//     session.status in as well would create a second fingerprint for the
//     same failure and bypass dedup.
//   - A classified failure switches the model and lets the host retry without
//     interrupting. A TTFT timeout switches the model and interrupts the
//     stalled request, ending that turn. V2 has no revert; re-prompting would
//     duplicate the user turn.
// ---------------------------------------------------------------------------

/** Stable plugin id shared by the V1 module and the V2 definition. */
export const PLUGIN_ID = "@sharper-flow/opencode-model-routing-plugin";

/**
 * The V2 half of the dual default export. Kept structural (no
 * `@opencode/plugin` import): the V1 loader must be able to load this same
 * entry without the V2 SDK present, and the V2 loader decodes the default
 * export structurally as { id, setup }.
 */
export interface V2PluginDefinition {
  id: string;
  setup: (ctx: unknown) => Promise<void | (() => void)>;
}

/**
 * Narrow structural surface of the V2 plugin ctx.session domain. Input shapes
 * mirror the installed @opencode/plugin contract (SessionDomain =
 * Pick<SessionApi, ...> + hook): sessionID-first flat parameters and
 * interrupt({ sessionID, resume }). A TTFT interrupt aborts the stalled
 * request; resume:true does not re-drive that turn (observed on OpenCode
 * 2.0.14 and 2.3.2).
 */
export interface V2SessionDomain {
  get(input: Record<string, unknown>): Promise<unknown>;
  context(input: Record<string, unknown>): Promise<unknown>;
  switchModel(input: Record<string, unknown>): Promise<unknown>;
  interrupt(input: Record<string, unknown>): Promise<unknown>;
  synthetic?(input: Record<string, unknown>): Promise<unknown>;
  prompt(input: Record<string, unknown>): Promise<unknown>;
  hook(
    name: string,
    callback: (event: unknown) => unknown,
    options?: unknown,
  ): Promise<unknown>;
}

/** Narrow structural surface of the V2 plugin ctx the setup requires. */
export interface V2PluginHost {
  options?: unknown;
  session: V2SessionDomain;
  agent?: { get(input: { agentID: string }): Promise<unknown> };
  event?: {
    subscribe(options?: Record<string, unknown>): AsyncIterable<unknown>;
  };
}

export function isV2PluginHost(host: unknown): host is V2PluginHost {
  if (!isRecord(host)) return false;
  const session = host.session;
  if (!isRecord(session)) return false;
  return ["get", "context", "switchModel", "interrupt", "prompt", "hook"].every(
    (key) => hasFunction(session, key),
  );
}

// v2SessionId reads the V1-envelope { path: { id } } shape the shared
// orchestrator code uses, so every adapter method extracts its target the
// same way.
function v2SessionId(args: unknown): string {
  if (
    isRecord(args) &&
    isRecord(args.path) &&
    typeof args.path.id === "string"
  ) {
    return args.path.id;
  }
  return "";
}

/**
 * createV2OrchestratorClient adapts the V2 session domain onto the shared
 * OrchestratorClient envelope. The V2 ctx methods take flat parameters and
 * return bare domain objects, so reads are wrapped in the `{ data }`
 * envelope unwrapSdkData expects.
 */
export function createV2OrchestratorClient(
  session: V2SessionDomain,
): OrchestratorClient {
  const synthetic = session.synthetic?.bind(session);
  return {
    session: {
      messages: async (args) => ({
        data: await session.context({ sessionID: v2SessionId(args) }),
      }),
      abort: async (args) =>
        session.interrupt({ sessionID: v2SessionId(args), resume: false }),
      ...(synthetic
        ? {
            synthetic: async (args: unknown) =>
              synthetic({
                sessionID: v2SessionId(args),
                ...(isRecord(args) && isRecord(args.body) ? args.body : {}),
              }),
          }
        : {}),
      prompt: async () => {
        // V2 retries the existing turn; a V1 recovery prompt would duplicate it.
        throw new Error("omr: V2 replay tail owns recovery; cannot re-prompt");
      },
      get: async (args) => ({
        data: await session.get({ sessionID: v2SessionId(args) }),
      }),
    },
  };
}

/**
 * createV2ReplayTail builds the V2 replay tail: move the session onto `next`
 * with switchModel. Under V2 the replay itself is the HOST retry — the retry
 * hook approves one rescheduled attempt (decision {retry:true}), and the
 * host re-drives the agent loop on the session's switched model (verified
 * live against v2.0.14 and v2.3.2). Verified against opencode v2.0.14:
 * interrupt({resume:true}) does not re-drive a settled turn, so a
 * classified-failure tail never interrupts.
 *
 * A TTFT timeout is the opposite situation: the failed request is still IN
 * FLIGHT, the retry hook never fires for it, and a bare switchModel would
 * leave the session waiting on the stalled request forever while the
 * fallback bookkeeping claims success (verified live against v2.0.14).
 * For that entrance the tail additionally interrupts with
 * resume:true, aborting the stalled request. Verified live against v2.0.14
 * and v2.3.2: that abort ENDS the hung turn — it does not re-drive it
 * in-run. On v2.0.14, no supported continuation surface re-drives a stalled
 * turn without duplicating the user message (contract research, TTFT
 * continuation-route investigation). The session stays anchored on the
 * switched model, so the next turn serves the healthy rung. A rejection
 * from either call propagates: attemptFallback records
 * fallback.replay_failed and leaves the bookkeeping unadvanced — a TTFT
 * recovery that did not happen is never reported as success.
 */
export function createV2ReplayTail(session: V2SessionDomain): ReplayTail {
  return async ({ sessionId, next, reason }) => {
    const { providerID, modelID } = parseModelKey(next);
    await session.switchModel({
      sessionID: sessionId,
      model: { providerID, id: modelID },
    });
    if (reason === "ttft_timeout") {
      await session.interrupt({ sessionID: sessionId, resume: true });
    }
  };
}

interface V2ContextEventShape {
  sessionID: string;
  agent?: string;
  model?: { providerID: string; modelID: string };
}

/**
 * narrowV2ContextEvent narrows the V2 "context" hook event. The event model
 * is `{ providerID, id, variant? }` under V2; `modelID` is accepted as a
 * defensive alias. Undefined when the event carries no usable session or
 * model identity — the handler then leaves routing untouched.
 */
export function narrowV2ContextEvent(
  raw: unknown,
): V2ContextEventShape | undefined {
  if (!isRecord(raw)) return undefined;
  const sessionID =
    typeof raw.sessionID === "string" && raw.sessionID.length > 0
      ? raw.sessionID
      : undefined;
  if (!sessionID) return undefined;
  const agent =
    typeof raw.agent === "string" && raw.agent.trim().length > 0
      ? raw.agent
      : undefined;
  const modelRaw = isRecord(raw.model) ? raw.model : undefined;
  const providerID =
    typeof modelRaw?.providerID === "string" && modelRaw.providerID.length > 0
      ? modelRaw.providerID
      : undefined;
  const modelID =
    typeof modelRaw?.id === "string" && modelRaw.id.length > 0
      ? modelRaw.id
      : typeof modelRaw?.modelID === "string" && modelRaw.modelID.length > 0
        ? modelRaw.modelID
        : undefined;
  const model = providerID && modelID ? { providerID, modelID } : undefined;
  return { sessionID, agent, model };
}

function resetV2ChildRetryState(ctx: PluginContext, sessionId: string): void {
  const state = ctx.store.sessions.get(sessionId);
  if (state.isSubagent !== true) return;
  ctx.store.failures.clearSession(sessionId);
  delete state.v2ChildHandedBack;
  delete state.v2ChildVetoOverrides;
}

/**
 * handleV2Context adapts the V2 "context" hook (fires immediately before
 * each agent-loop model request) onto the shared chat.message pipeline:
 * turn-guard clear, availability preflight, preemptive skip, and
 * served-model capture all run through handleChatMessage over a synthesized
 * V1 output envelope. The context hook's model is readonly, so a preemptive
 * redirect is applied with switchModel() through the applyRedirect callback —
 * which handleChatMessage invokes BEFORE it records the served model, and
 * rolls back if the switch fails. The context hook is a model-request
 * boundary, so it arms TTFT after routing settles.
 */
export async function handleV2Context(
  ctx: PluginContext,
  client: OrchestratorClient,
  session: V2SessionDomain,
  raw: unknown,
): Promise<void> {
  const event = narrowV2ContextEvent(raw);
  if (!event) return;
  // The next conversation request can reuse a model and attempt number.
  resetV2ChildRetryState(ctx, event.sessionID);
  const output = {
    message: {
      model: event.model
        ? { providerID: event.model.providerID, modelID: event.model.modelID }
        : undefined,
    },
  };
  await handleChatMessage(
    ctx,
    client,
    { sessionID: event.sessionID, agent: event.agent },
    output,
    async (_from, to) => {
      const { providerID, modelID } = parseModelKey(to);
      await session.switchModel({
        sessionID: event.sessionID,
        model: { providerID, id: modelID },
      });
    },
  );
  ctx.ttftPending.delete(event.sessionID);
  armTtft(
    ctx,
    client,
    event.sessionID,
    event.agent ?? ctx.store.sessions.get(event.sessionID).agentName,
  );
}

/**
 * classifyV2RetryError maps the V2 retry hook's typed error onto the shared
 * session.error classifier by reshaping { type, status, message } into the
 * { name, data: { statusCode, message } } NamedError envelope. One
 * classification policy serves both runtimes; returning null leaves the
 * host's retry decision untouched.
 */
export function classifyV2RetryError(error: unknown): ErrorCategory | null {
  if (!isRecord(error)) return null;
  const name = typeof error.type === "string" ? error.type : undefined;
  const status = typeof error.status === "number" ? error.status : undefined;
  if (name === undefined && status === undefined) return null;
  const category = classifySessionError({
    name,
    data: {
      statusCode: status,
      message: typeof error.message === "string" ? error.message : undefined,
    },
  });
  // A statusless transport failure is as likely a local network fault as a
  // provider fault, so unless its message names a classified model error it
  // must not cool the model; the host keeps its own retry decision.
  if (
    name === "provider.transport" &&
    status === undefined &&
    category === "unknown"
  )
    return null;
  return category;
}

/**
 * handleV2RetrySignal is the V2 failure entrance. Sequence: classify the
 * typed error; run the shared handleFailureSignal (cooldowns, dedup,
 * child handoff, and the switchModel replay tail); then decide the
 * host retry from the outcome:
 *
 *   - chain advanced: approve one host retry on the session's switched model.
 *   - already-selected healthy child: preserve an approved delay, or override
 *     vetoes for one attempt per left-behind model until the next execution
 *     start or context hook.
 *   - child handed back after a skip or exhaustion: veto the host retry.
 *   - anything else: leave the host's decision intact. In particular, if
 *     switchModel rejects and the host vetoed the retry, the host ends the
 *     child's turn with its own error instead of OMR cancelling the child.
 */
export async function handleV2RetrySignal(
  ctx: PluginContext,
  client: OrchestratorClient,
  raw: unknown,
): Promise<void> {
  if (!isRecord(raw)) return;
  const sessionId =
    typeof raw.sessionID === "string" && raw.sessionID.length > 0
      ? raw.sessionID
      : undefined;
  if (!sessionId) return;
  const state = ctx.store.sessions.get(sessionId);
  if (state.v2ChildHandedBack) {
    raw.decision = { retry: false };
    return;
  }
  const errorRaw = isRecord(raw.error) ? raw.error : undefined;
  const category = classifyV2RetryError(errorRaw);
  if (!category) {
    if (
      typeof errorRaw?.type === "string" ||
      typeof errorRaw?.status === "number"
    ) {
      ctx.ttft.clear(sessionId);
      ctx.ttftPending.delete(sessionId);
    }
    return;
  }

  const agent =
    typeof raw.agent === "string" && raw.agent.trim().length > 0
      ? raw.agent
      : undefined;
  if (agent) state.agentName = agent;
  await detectSubagent(sessionId, client, ctx.store);
  const ownsRecovery =
    hasV2ChildLadder(ctx, state) ||
    (agent &&
      ctx.chains.get(agent)?.length &&
      !shouldSuppressReplay(sessionId, ctx));

  // The retry event names the model that failed — attribute the cooldown to
  // it directly instead of falling back to session state. The attempt
  // number joins the fingerprint so consecutive host retries of the same
  // category classify as distinct failures and each can advance the chain.
  const modelRaw = isRecord(raw.model) ? raw.model : undefined;
  const failedModel =
    typeof modelRaw?.providerID === "string" &&
    modelRaw.providerID.length > 0 &&
    typeof modelRaw?.id === "string" &&
    modelRaw.id.length > 0
      ? (`${modelRaw.providerID}/${modelRaw.id}` as ModelKey)
      : undefined;
  const retryAttempt =
    Number.isSafeInteger(raw.attempt) && (raw.attempt as number) > 0
      ? (raw.attempt as number)
      : undefined;

  const fingerprint = JSON.stringify({
    type: typeof errorRaw?.type === "string" ? errorRaw.type : null,
    status: typeof errorRaw?.status === "number" ? errorRaw.status : null,
    message: bounded(errorRaw?.message, 256),
    attempt: typeof raw.attempt === "number" ? raw.attempt : null,
  });
  ctx.logger.debug("v2.retry_event", { sessionId, fingerprint });
  const result = await handleFailureSignal(ctx, client, {
    source: "v2_retry",
    sessionId,
    category,
    fingerprint,
    failedModel,
    errorText: bounded(errorRaw?.message, 1024) ?? undefined,
    retryAttempt,
  });

  if (state.v2ChildHandedBack) {
    raw.decision = { retry: false };
    return;
  }
  if (!ownsRecovery || !result?.success) return;
  if (result.subagentKept) {
    if (isRecord(raw.decision) && raw.decision.retry === true) return;
    // Compaction may retry its prepared request without a context hook or
    // model switch. Another request may reuse that attempt number, but
    // do not override vetoes for any later attempt on the old model.
    const oldModel = result.cooldownTarget;
    if (!oldModel || retryAttempt === undefined) return;
    const overridden = (state.v2ChildVetoOverrides ??= new Map());
    const allowedAttempt = overridden.get(oldModel);
    if (allowedAttempt !== undefined && allowedAttempt !== retryAttempt) return;
    overridden.set(oldModel, retryAttempt);
  }
  raw.decision = { retry: true, delay: 250 };
}

// V2 stream events that end a round, each carrying data.sessionID: the
// execution succeeded, was interrupted, or failed. The host streams no
// session.idle to a plugin, so these are the only round-end signals.
const V2_ROUND_END_EVENTS = new Set([
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
]);

/**
 * normalizeV2Event narrows one event-stream record onto the internal V1
 * event shape. Three encodings are accepted:
 *
 *   1. the V1 envelope ({type, properties}) — pass-through;
 *   2. the live V2 flat envelope ({type, data}) — verified against
 *      opencode v2.0.14 and v2.3.2, where generated output streams as
 *      session.* deltas and tool events (data: {sessionID, delta | id, ...}); V1 names like
 *      message.part.updated do not exist on the V2 stream. Only the events
 *      OMR consumes are mapped: session.text.delta /
 *      session.reasoning.delta / session.tool.input.started /
 *      session.tool.called → TTFT clear (assistant-generated by event type,
 *      so the synthesized parts carry the verification marker);
 *      session.step.first-token → TTFT clear as its own event type, with
 *      no synthesized part (verified on v2.4.1: the host emits it when the
 *      first content block opens, including hidden reasoning that streams
 *      no deltas, and not for message_start or ping);
 *      session.execution.succeeded / session.execution.interrupted /
 *      session.execution.failed → session.idle (the round-end TTFT clear;
 *      only the session id is forwarded, never a failed execution's error,
 *      because the retry hook is the single V2 classified-failure
 *      entrance); and
 *      session.deleted → cleanup;
 *   3. a flat V1-style encoding ({type, part}) as a defensive fallback.
 *
 * Anything else is dropped — the V2 event stream carries no failure signals
 * (the retry hook owns those).
 */
export function normalizeV2Event(raw: unknown): EventInputShape | undefined {
  if (!isRecord(raw)) return undefined;
  if (isRecord(raw.properties) && isEventInputShape(raw)) {
    return raw as EventInputShape;
  }
  if (typeof raw.type === "string" && isRecord(raw.data)) {
    const data = raw.data;
    if (
      raw.type === "session.step.first-token" &&
      typeof data.sessionID === "string" &&
      data.sessionID.length > 0
    ) {
      return {
        type: "session.step.first-token",
        properties: { sessionID: data.sessionID },
      };
    }
    // Text and reasoning deltas are assistant-generated output by event
    // type; an empty delta carries no tokens and must not clear TTFT.
    if (
      (raw.type === "session.text.delta" ||
        raw.type === "session.reasoning.delta") &&
      typeof data.sessionID === "string" &&
      data.sessionID.length > 0 &&
      typeof data.delta === "string" &&
      data.delta.length > 0
    ) {
      return {
        type: "message.part.updated",
        properties: {
          part: {
            type: raw.type === "session.text.delta" ? "text" : "reasoning",
            text: data.delta,
            sessionID: data.sessionID,
            assistantVerified: true,
          },
        },
      };
    }
    // Tool events are assistant work by event type: the model started
    // composing a tool input or invoked a tool.
    if (
      (raw.type === "session.tool.input.started" ||
        raw.type === "session.tool.called") &&
      typeof data.sessionID === "string" &&
      data.sessionID.length > 0
    ) {
      return {
        type: "message.part.updated",
        properties: {
          part: {
            type: "tool",
            sessionID: data.sessionID,
            assistantVerified: true,
          },
        },
      };
    }
    if (
      raw.type === "session.deleted" &&
      typeof data.sessionID === "string" &&
      data.sessionID.length > 0
    ) {
      return {
        type: "session.deleted",
        properties: { sessionID: data.sessionID },
      };
    }
    if (
      V2_ROUND_END_EVENTS.has(raw.type) &&
      typeof data.sessionID === "string" &&
      data.sessionID.length > 0
    ) {
      return {
        type: "session.idle",
        properties: { sessionID: data.sessionID },
      };
    }
    return undefined;
  }
  const { type, ...properties } = raw;
  const shaped = { type, properties } as unknown;
  return isEventInputShape(shaped) ? (shaped as EventInputShape) : undefined;
}

async function consumeV2Events(
  ctx: PluginContext,
  client: OrchestratorClient,
  host: V2PluginHost,
  signal: AbortSignal,
): Promise<void> {
  const stream = host.event?.subscribe({ signal });
  if (
    !stream ||
    typeof (stream as AsyncIterable<unknown>)[Symbol.asyncIterator] !==
      "function"
  ) {
    return;
  }
  try {
    for await (const raw of stream as AsyncIterable<unknown>) {
      if (
        isRecord(raw) &&
        raw.type === "session.execution.started" &&
        isRecord(raw.data) &&
        typeof raw.data.sessionID === "string" &&
        raw.data.sessionID.length > 0
      ) {
        // A new execution can start with compaction before any context hook.
        resetV2ChildRetryState(ctx, raw.data.sessionID);
        continue;
      }
      const event = normalizeV2Event(raw);
      if (!event) continue;
      // TTFT clear (first assistant output, round end, deletion) and
      // session cleanup only. session.error / session.status are
      // deliberately not fed into the failure pipeline: the retry hook is
      // the single V2 classified entrance, and a second entrance would
      // bypass failure dedup and duplicate replay.
      if (
        event.type === "message.part.updated" ||
        event.type === "session.step.first-token" ||
        event.type === "session.idle" ||
        event.type === "session.deleted"
      ) {
        await handleEvent(ctx, client, event);
      }
    }
  } catch {
    // Stream ended (host shutdown or cleanup abort). The controller abort in
    // the setup cleanup handles resource teardown; nothing to recover.
  }
}

/**
 * setupV2Plugin is the OpenCode 2 setup() implementation: build the shared
 * context from ctx.options, load chains, register the context and retry
 * hooks, subscribe the event stream, and return the cleanup the host runs
 * when it replaces the plugin instance. The cleanup disposes the TTFT
 * registry, so neither an armed timer nor a context hook still awaiting
 * session identity can fire ttft_timeout afterwards, then aborts the event
 * stream.
 */
export async function setupV2Plugin(
  host: unknown,
  deps: PluginHookDeps = {},
): Promise<(() => void) | undefined> {
  if (!isV2PluginHost(host)) {
    throw new Error(
      "opencode-model-routing plugin: invalid OpenCode 2 plugin context",
    );
  }
  const logger = createLogger();
  const ctx = createPluginContext({
    pluginOptions: host.options,
    logger,
    quotaBoundary: deps.quotaBoundary ?? PRODUCTION_QUOTA_BOUNDARY,
  });
  logger.info("plugin.registered", { runtime: "v2" });
  applyLoadedChains(ctx, loadFallbackChains(undefined, logger, host.options));
  const client = createV2OrchestratorClient(host.session);
  const agentDomain = host.agent;
  ctx.replayTail = createV2ReplayTail(host.session);

  async function contextForEvent(event: unknown): Promise<PluginContext> {
    if (!isRecord(event)) return ctx;
    const sessionId = nonEmptyString(event.sessionID);
    let agent =
      nonEmptyString(event.agent) ??
      (sessionId ? ctx.store.sessions.get(sessionId).agentName : undefined);
    if (!agent && sessionId && ctx.chains.size > 0) {
      await readSessionIdentity(sessionId, client, ctx.store);
      agent = await resolveAgentName(sessionId, client, ctx.store);
    }
    if (!agent) return ctx;
    const fallbacks = ctx.chains.get(agent);
    if (!fallbacks?.length) return ctx;

    let primary: unknown;
    if (typeof agentDomain?.get === "function") {
      try {
        const response = await agentDomain.get({ agentID: agent });
        const data =
          isRecord(response) && isRecord(response.data)
            ? response.data
            : undefined;
        const model = data && isRecord(data.model) ? data.model : undefined;
        if (
          typeof model?.providerID === "string" &&
          typeof model.id === "string"
        ) {
          primary = `${model.providerID}/${model.id}`;
        }
      } catch (err) {
        logger.warn("v2.agent_read_failed", { agent, err: errorSummary(err) });
      }
    }
    const chains = new Map(ctx.chains);
    chains.set(agent, withConfiguredPrimary(fallbacks, primary));
    const primaryAgents = new Set(ctx.primaryAgents);
    primaryAgents.delete(agent);
    if (
      typeof primary === "string" &&
      withConfiguredPrimary(fallbacks, primary)[0] === primary
    ) {
      primaryAgents.add(agent);
    }
    return { ...ctx, chains, primaryAgents };
  }

  await host.session.hook("context", async (event: unknown) =>
    handleV2Context(await contextForEvent(event), client, host.session, event),
  );
  await host.session.hook("retry", async (event: unknown) =>
    handleV2RetrySignal(await contextForEvent(event), client, event),
  );

  const controller = new AbortController();
  void consumeV2Events(ctx, client, host, controller.signal);
  return () => {
    ctx.ttft.dispose();
    controller.abort();
  };
}

/**
 * createV2PluginDefinition builds the V2 half of the dual default export.
 * deps mirrors PluginHookDeps (test seam for the quota-boundary consumer).
 */
export function createV2PluginDefinition(
  deps: PluginHookDeps = {},
): V2PluginDefinition {
  return {
    id: PLUGIN_ID,
    setup: (host: unknown) => setupV2Plugin(host, deps),
  };
}
