// v2-plugin.test.ts — OpenCode 2 integration fixture tests.
//
// Drives the V2 setup + adapters against a mock V2 plugin ctx (structural
// { options, session, event } host, flat session parameters, hook
// registration, event subscription). Covers the approved end-state checks:
// the V2 entrypoint loads and registers hooks, a classified failure advances
// the chain exactly once through the switchModel + interrupt(resume) tail
// with no duplicate replay, the context hook applies preemptive redirects
// via switchModel, and cleanup aborts the event subscription.

import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/logging/logger.ts";
import {
  applyLoadedChains,
  classifyV2RetryError,
  createPluginContext,
  createPluginHooks,
  createV2OrchestratorClient,
  createV2PluginDefinition,
  createV2ReplayTail,
  handleTtftTimeout,
  handleV2Context,
  isV2PluginHost,
  normalizeV2Event,
  PLUGIN_ID,
  setupV2Plugin,
} from "../src/plugin-internal.ts";
import { loadFallbackChains } from "../src/config/loader.ts";
import { RoutingMarkerStore } from "../src/state/routing-marker-store.ts";
import { FallbackStore } from "../src/state/store.ts";
import type { V2SessionDomain } from "../src/plugin-internal.ts";
import type { ModelKey } from "../src/types.ts";

const silentLogger = createLogger({ minLevel: "error", write: () => {} });

interface RecordedCall {
  method: string;
  args: unknown;
}

const CHAIN: ModelKey[] = [
  "anthropic/claude-opus-4-1",
  "openai/gpt-5.2",
] as ModelKey[];

function createMockV2Session() {
  const calls: RecordedCall[] = [];
  const registeredHooks = new Map<string, (event: unknown) => unknown>();
  const sessions = new Map<string, Record<string, unknown>>();
  let contextMessages: unknown[] = [];
  const session: V2SessionDomain = {
    get: async (input) => {
      calls.push({ method: "session.get", args: input });
      const id = input.sessionID as string;
      return sessions.get(id) ?? { id };
    },
    context: async (input) => {
      calls.push({ method: "session.context", args: input });
      return contextMessages;
    },
    switchModel: async (input) => {
      calls.push({ method: "session.switchModel", args: input });
    },
    interrupt: async (input) => {
      calls.push({ method: "session.interrupt", args: input });
    },
    prompt: async (input) => {
      calls.push({ method: "session.prompt", args: input });
    },
    hook: async (name, callback) => {
      registeredHooks.set(name, callback);
      return { dispose: async () => {} };
    },
  };
  return {
    session,
    calls,
    registeredHooks,
    sessions,
    setContextMessages(messages: unknown[]) {
      contextMessages = messages;
    },
    callsTo(method: string): unknown[] {
      return calls.filter((c) => c.method === method).map((c) => c.args);
    },
  };
}

function createMockV2Host(options: unknown) {
  const mock = createMockV2Session();
  let subscriptionSignal: AbortSignal | undefined;
  const events: unknown[] = [];
  const host = {
    options,
    session: mock.session,
    event: {
      subscribe: (opts?: { signal?: AbortSignal }) => {
        subscriptionSignal = opts?.signal;
        const source = events.slice();
        return (async function* () {
          for (const event of source) {
            yield event;
          }
          // Hang after replaying recorded events, like a live stream would.
          await new Promise<void>(() => {});
        })();
      },
    },
  };
  return {
    host,
    mock,
    getSignal: () => subscriptionSignal,
    recordEvent(event: unknown) {
      events.push(event);
    },
  };
}

function retryEvent(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    sessionID: "s1",
    agent: "general",
    model: { providerID: "anthropic", id: "claude-opus-4-1" },
    error: { type: "APIError", status: 500, message: "upstream exploded" },
    attempt: 1,
    decision: { retry: true, delay: 1000 },
    ...overrides,
  };
}

describe("isV2PluginHost", () => {
  test("accepts the structural ctx and rejects anything missing the session domain", () => {
    const { host } = createMockV2Host({});
    expect(isV2PluginHost(host)).toBe(true);
    expect(isV2PluginHost({})).toBe(false);
    expect(isV2PluginHost({ session: {} })).toBe(false);
    expect(isV2PluginHost(null)).toBe(false);
    expect(isV2PluginHost({ session: { hook: () => {} } })).toBe(false);
  });
});

describe("setupV2Plugin — lifecycle", () => {
  test("each entry path logs its runtime at registration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omr-runtime-log-"));
    const logPath = join(dir, "omr.log");
    const previous = process.env.OMR_LOG_FILE;
    process.env.OMR_LOG_FILE = logPath;
    try {
      // The V1 marker must not depend on the config hook: OpenCode 2 never
      // calls it, so a V1 entry registered there would otherwise log nothing.
      await createPluginHooks({ client: {} as never });
      const cleanup = await setupV2Plugin(createMockV2Host({}).host);
      cleanup?.();
      const runtimes = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event?: string; runtime?: string })
        .filter((entry) => entry.event === "plugin.registered")
        .map((entry) => entry.runtime);
      expect(runtimes).toEqual(["v1", "v2"]);
    } finally {
      if (previous === undefined) delete process.env.OMR_LOG_FILE;
      else process.env.OMR_LOG_FILE = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("registers context + retry hooks, loads chains from ctx.options, and cleanup aborts the event subscription", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
      model_families: { "openai/gpt-5.2": "gpt" },
    });
    fixture.recordEvent({
      type: "message.part.updated",
      properties: { part: { type: "text", text: "hi", sessionID: "s1" } },
    });
    const cleanup = await setupV2Plugin(fixture.host);
    expect(typeof cleanup).toBe("function");
    expect(fixture.mock.registeredHooks.has("context")).toBe(true);
    expect(fixture.mock.registeredHooks.has("retry")).toBe(true);
    expect(fixture.getSignal()?.aborted).toBe(false);
    cleanup?.();
    expect(fixture.getSignal()?.aborted).toBe(true);
  });

  test("rejects a host without the session domain", async () => {
    await expect(setupV2Plugin({ options: {} })).rejects.toThrow(
      "invalid OpenCode 2 plugin context",
    );
  });

  test("classified failure advances through the V2 tail and never the V1 revert/prompt path", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    await setupV2Plugin(fixture.host);
    // Fire the context hook so the session state has a current model.
    await fixture.mock.registeredHooks.get("context")?.({
      sessionID: "s1",
      agent: "general",
      model: { providerID: "anthropic", id: "claude-opus-4-1" },
    });
    await fixture.mock.registeredHooks.get("retry")?.(retryEvent());
    const switches = fixture.mock.callsTo("session.switchModel");
    expect(switches.length).toBe(1);
    expect(switches[0]).toMatchObject({
      sessionID: "s1",
      model: { providerID: "openai", id: "gpt-5.2" },
    });
    // The replay tail switches the model; the rescheduled host retry is the
    // replay, so the tail never interrupts under V2, and the V1-only
    // revert/prompt surfaces must never fire.
    expect(fixture.mock.callsTo("session.interrupt").length).toBe(0);
    expect(fixture.mock.callsTo("session.prompt").length).toBe(0);
  });
});

describe("V2 retry hook — fallback once, no duplicate replay", () => {
  test("statusless transport retry leaves both sessions on their model", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    const cleanup = await setupV2Plugin(fixture.host);
    try {
      const event = retryEvent({
        error: {
          type: "provider.transport",
          status: null,
          message: "WebSocket closed with code 1000",
        },
        attempt: 2,
        decision: { retry: true },
      });
      await fixture.mock.registeredHooks.get("retry")?.(event);
      expect(event.decision).toEqual({ retry: true });
      await fixture.mock.registeredHooks.get("context")?.({
        sessionID: "other",
        agent: "general",
        model: { providerID: "anthropic", id: "claude-opus-4-1" },
      });
      expect(fixture.mock.callsTo("session.switchModel")).toEqual([]);
      expect(fixture.mock.callsTo("session.interrupt")).toEqual([]);
      expect(fixture.mock.callsTo("session.prompt")).toEqual([]);
    } finally {
      cleanup?.();
    }
  });

  test("typed content refusal stays on the root request and does not redirect another session", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    const cleanup = await setupV2Plugin(fixture.host);
    try {
      const event = retryEvent({
        error: {
          type: "provider.content-filter",
          status: null,
          message: "Provider blocked the response",
        },
        attempt: 2,
        decision: { retry: false },
      });
      await fixture.mock.registeredHooks.get("retry")?.(event);
      expect(event.decision).toEqual({ retry: false });
      expect(event.error).toEqual({
        type: "provider.content-filter",
        status: null,
        message: "Provider blocked the response",
      });
      await fixture.mock.registeredHooks.get("context")?.({
        sessionID: "other",
        agent: "general",
        model: { providerID: "anthropic", id: "claude-opus-4-1" },
      });
      expect(fixture.mock.callsTo("session.switchModel")).toEqual([]);
      expect(fixture.mock.callsTo("session.interrupt")).toEqual([]);
      expect(fixture.mock.callsTo("session.prompt")).toEqual([]);
    } finally {
      cleanup?.();
    }
  });

  test("manual last fallback failure recovers to the configured primary", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: ["anthropic/claude-opus-4-1"] } },
    });
    const reads: unknown[] = [];
    const host = {
      ...fixture.host,
      agent: {
        get: async (input: unknown) => {
          reads.push(input);
          return {
            location: {},
            data: { model: { providerID: "openai", id: "sol" } },
          };
        },
      },
    };
    const cleanup = await setupV2Plugin(host);
    expect(reads).toEqual([]);
    await fixture.mock.registeredHooks.get("retry")?.(retryEvent());
    expect(fixture.mock.callsTo("session.switchModel")).toEqual([
      { sessionID: "s1", model: { providerID: "openai", id: "sol" } },
    ]);
    expect(reads).toEqual([{ agentID: "general" }]);
    cleanup?.();
  });

  test("classified failure advances the chain and approves exactly one switched host retry", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    const cleanup = await setupV2Plugin(fixture.host);
    const retry = fixture.mock.registeredHooks.get("retry")!;
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      const first = retryEvent();
      await retry(first);
      expect(fixture.mock.callsTo("session.switchModel").length).toBe(1);
      expect(first.decision).toEqual({ retry: true, delay: 250 });

      // A duplicate stays suppressed after the short fallback window expires.
      clock.mockReturnValue(start + 3500);
      const duplicate = retryEvent({ decision: { retry: false } });
      await retry(duplicate);
      expect(duplicate.decision).toEqual({ retry: false });
      expect(fixture.mock.callsTo("session.switchModel").length).toBe(1);
      expect(fixture.mock.callsTo("session.interrupt")).toEqual([]);
      expect(fixture.mock.callsTo("session.prompt")).toEqual([]);
    } finally {
      clock.mockRestore();
      cleanup?.();
    }
  });

  test("a later attempt of the same category is a distinct failure and advances again", async () => {
    const fixture = createMockV2Host({
      agents: {
        general: { fallback_models: ["openai/gpt-5.2", "google/gemini-3-pro"] },
      },
    });
    await setupV2Plugin(fixture.host);
    const retry = fixture.mock.registeredHooks.get("retry")!;
    // The context hook settles the session on the second chain entry so the
    // first retry advances from there.
    await fixture.mock.registeredHooks.get("context")?.({
      sessionID: "s1",
      agent: "general",
      model: { providerID: "openai", id: "gpt-5.2" },
    });
    await retry(retryEvent({ model: { providerID: "openai", id: "gpt-5.2" } }));
    expect(fixture.mock.callsTo("session.switchModel").length).toBe(1);
    expect(fixture.mock.callsTo("session.switchModel")[0]).toMatchObject({
      model: { providerID: "google", id: "gemini-3-pro" },
    });
  });

  test("unclassified errors leave the host retry decision untouched", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    await setupV2Plugin(fixture.host);
    const event = retryEvent({
      error: { type: "MessageAbortedError", message: "user aborted" },
    });
    await fixture.mock.registeredHooks.get("retry")?.(event);
    expect((event.decision as { retry: boolean }).retry).toBe(true);
    expect(fixture.mock.callsTo("session.switchModel").length).toBe(0);
  });

  test("no chain for the agent → no veto, no replay", async () => {
    const fixture = createMockV2Host({ agents: {} });
    await setupV2Plugin(fixture.host);
    const event = retryEvent({ agent: "scout" });
    await fixture.mock.registeredHooks.get("retry")?.(event);
    expect((event.decision as { retry: boolean }).retry).toBe(true);
    expect(fixture.mock.callsTo("session.switchModel").length).toBe(0);
    expect(fixture.mock.callsTo("session.interrupt").length).toBe(0);
  });

  test("a root retry switches and approves fallback when session.get rejects", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    const get = spyOn(fixture.mock.session, "get").mockRejectedValue(
      new Error("session unavailable"),
    );
    const cleanup = await setupV2Plugin(fixture.host);
    try {
      const event = retryEvent({ decision: { retry: false } });
      await fixture.mock.registeredHooks.get("retry")?.(event);
      expect(get).toHaveBeenCalledWith({ sessionID: "s1" });
      expect(event.decision).toEqual({ retry: true, delay: 250 });
      expect(fixture.mock.callsTo("session.switchModel")).toEqual([
        { sessionID: "s1", model: { providerID: "openai", id: "gpt-5.2" } },
      ]);
      expect(fixture.mock.callsTo("session.interrupt")).toEqual([]);
    } finally {
      get.mockRestore();
      cleanup?.();
    }
  });

  test("a late failure from the old root model cannot spend the next rung", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: [...CHAIN, "google/gemini"] } },
    });
    const cleanup = await setupV2Plugin(fixture.host);
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const retry = fixture.mock.registeredHooks.get("retry")!;
    try {
      const first = retryEvent();
      await retry(first);
      expect(first.decision).toEqual({ retry: true, delay: 250 });

      clock.mockReturnValue(start + 250);
      const second = retryEvent({
        error: { type: "APIError", status: 401, message: "Unauthorized" },
        attempt: 2,
        decision: { retry: false },
      });
      await retry(second);
      expect(second.decision).toEqual({ retry: false });
      expect(fixture.mock.callsTo("session.switchModel")).toEqual([
        { sessionID: "s1", model: { providerID: "openai", id: "gpt-5.2" } },
      ]);
    } finally {
      clock.mockRestore();
      cleanup?.();
    }
  });

  for (const sameCategory of [true, false]) {
    test(`immediate failure on the newly selected root model advances (${sameCategory ? "same" : "different"} category)`, async () => {
      const fixture = createMockV2Host({
        agents: { general: { fallback_models: [...CHAIN, "google/gemini"] } },
      });
      const cleanup = await setupV2Plugin(fixture.host, {
        quotaBoundary: async () => null,
      });
      const start = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(start);
      const retry = fixture.mock.registeredHooks.get("retry")!;
      const quota = {
        type: "APIError",
        status: 429,
        message: "The usage limit has been reached",
      };
      try {
        const first = retryEvent({ error: quota, decision: { retry: false } });
        await retry(first);
        expect(first.decision).toEqual({ retry: true, delay: 250 });

        clock.mockReturnValue(start + 250);
        const second = retryEvent({
          model: { providerID: "openai", id: "gpt-5.2" },
          error: sameCategory
            ? quota
            : { type: "APIError", status: 401, message: "Unauthorized" },
          decision: { retry: false },
        });
        await retry(second);
        expect(second.decision).toEqual({ retry: true, delay: 250 });

        const last = retryEvent({
          model: { providerID: "google", id: "gemini" },
          error: quota,
          decision: { retry: false },
        });
        await retry(last);
        expect(last.decision).toEqual({ retry: false });
        expect(fixture.mock.callsTo("session.switchModel")).toEqual([
          { sessionID: "s1", model: { providerID: "openai", id: "gpt-5.2" } },
          { sessionID: "s1", model: { providerID: "google", id: "gemini" } },
        ]);
      } finally {
        clock.mockRestore();
        cleanup?.();
      }
    });
  }

  for (const [status, message] of [
    [429, "Too many requests"],
    [429, "The usage limit has been reached"],
    [500, "upstream exploded"],
  ] as const) {
    test(`a provider failure (${message}) cools the model for another session`, async () => {
      const fixture = createMockV2Host({
        agents: { general: { fallback_models: CHAIN } },
      });
      const cleanup = await setupV2Plugin(fixture.host, {
        quotaBoundary: async () => null,
      });
      try {
        await fixture.mock.registeredHooks.get("retry")?.(
          retryEvent({ error: { type: "APIError", status, message } }),
        );
        await fixture.mock.registeredHooks.get("context")?.({
          sessionID: "other",
          agent: "general",
          model: { providerID: "anthropic", id: "claude-opus-4-1" },
        });
        expect(fixture.mock.callsTo("session.switchModel")).toEqual([
          { sessionID: "s1", model: { providerID: "openai", id: "gpt-5.2" } },
          {
            sessionID: "other",
            model: { providerID: "openai", id: "gpt-5.2" },
          },
        ]);
      } finally {
        cleanup?.();
      }
    });
  }

  for (const [category, error] of [
    [
      "quota_exhausted",
      {
        type: "APIError",
        status: 429,
        message: "The usage limit has been reached",
      },
    ],
    ["auth_error", { type: "APIError", status: 401, message: "Unauthorized" }],
    [
      "server_error",
      { type: "APIError", status: 500, message: "upstream exploded" },
    ],
    ["unknown", { type: "provider.unknown", message: "Unspecified failure" }],
  ] as const) {
    test(`subagent continues on its fallback after ${category} despite a host veto`, async () => {
      const fixture = createMockV2Host({
        agents: { general: { fallback_models: CHAIN } },
      });
      fixture.mock.sessions.set("child", {
        id: "child",
        parentID: "parent",
        agent: "general",
      });
      const cleanup = await setupV2Plugin(fixture.host);
      try {
        await fixture.mock.registeredHooks.get("context")?.({
          sessionID: "child",
          agent: "general",
          model: { providerID: "anthropic", id: "claude-opus-4-1" },
        });
        const event = retryEvent({
          sessionID: "child",
          error,
          decision: { retry: false },
        });
        await fixture.mock.registeredHooks.get("retry")?.(event);

        expect(event.decision).toEqual({ retry: true, delay: 250 });
        expect(fixture.mock.callsTo("session.switchModel")).toEqual([
          {
            sessionID: "child",
            model: { providerID: "openai", id: "gpt-5.2" },
          },
        ]);
        expect(fixture.mock.callsTo("session.interrupt")).toEqual([]);
        expect(fixture.mock.callsTo("session.prompt")).toEqual([]);
      } finally {
        cleanup?.();
      }
    });
  }
});

describe("V2 configured primary at routing boundaries", () => {
  const fallback = "anthropic/claude-opus-4-1";
  const event = (sessionID: string) => ({
    sessionID,
    agent: "general",
    model: { providerID: "anthropic", id: "claude-opus-4-1" },
  });

  test("cooled last fallback redirects but a healthy manual choice stays", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: [fallback] } },
    });
    const host = {
      ...fixture.host,
      agent: {
        get: async () => ({
          location: {},
          data: { model: { providerID: "openai", id: "sol" } },
        }),
      },
    };
    const cleanup = await setupV2Plugin(host);
    const context = fixture.mock.registeredHooks.get("context")!;
    await context(event("healthy"));
    expect(fixture.mock.callsTo("session.switchModel")).toEqual([]);
    await fixture.mock.registeredHooks.get("retry")?.(
      retryEvent({ sessionID: "failed" }),
    );
    await context(event("cooled"));
    expect(fixture.mock.callsTo("session.switchModel")).toEqual([
      { sessionID: "failed", model: { providerID: "openai", id: "sol" } },
      { sessionID: "cooled", model: { providerID: "openai", id: "sol" } },
    ]);
    cleanup?.();
  });

  test("changed and removed primary never retains a stale head", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: [fallback] } },
    });
    let response: unknown = {
      location: {},
      data: { model: { providerID: "openai", id: "sol" } },
    };
    const host = { ...fixture.host, agent: { get: async () => response } };
    const cleanup = await setupV2Plugin(host);
    const retry = fixture.mock.registeredHooks.get("retry")!;
    const context = fixture.mock.registeredHooks.get("context")!;
    await retry(retryEvent({ sessionID: "failed" }));
    response = {
      location: {},
      data: { model: { providerID: "google", id: "new" } },
    };
    await context(event("changed"));
    response = { location: {}, data: {} };
    await context(event("removed"));
    expect(fixture.mock.callsTo("session.switchModel")).toEqual([
      { sessionID: "failed", model: { providerID: "openai", id: "sol" } },
      { sessionID: "changed", model: { providerID: "google", id: "new" } },
    ]);
    cleanup?.();
  });

  test("missing, malformed and failed agent reads keep fallback-only routing", async () => {
    for (const kind of ["missing", "malformed", "failed"] as const) {
      const fixture = createMockV2Host({
        agents: { general: { fallback_models: [fallback, "openai/gpt-5.2"] } },
      });
      const host =
        kind === "missing"
          ? fixture.host
          : {
              ...fixture.host,
              agent: {
                get: async () => {
                  if (kind === "failed") throw new Error("unavailable");
                  return {
                    location: {},
                    data: {
                      model: { providerID: "bad provider", id: "broken" },
                    },
                  };
                },
              },
            };
      const cleanup = await setupV2Plugin(host);
      await fixture.mock.registeredHooks.get("retry")?.(retryEvent());
      expect(fixture.mock.callsTo("session.switchModel")).toEqual([
        { sessionID: "s1", model: { providerID: "openai", id: "gpt-5.2" } },
      ]);
      cleanup?.();
    }
  });

  test("an empty fallback list does not enable routing from the primary", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: [] } },
    });
    let reads = 0;
    const host = {
      ...fixture.host,
      agent: {
        get: async () => {
          reads++;
          return {
            location: {},
            data: { model: { providerID: "openai", id: "sol" } },
          };
        },
      },
    };
    const cleanup = await setupV2Plugin(host);
    await fixture.mock.registeredHooks.get("retry")?.(retryEvent());
    expect(fixture.mock.callsTo("session.switchModel")).toEqual([]);
    expect(reads).toBe(0);
    cleanup?.();
  });
});

describe("V2 context hook — preemptive redirect via switchModel", () => {
  for (const primary of ["valid", "missing", "failed", "invalid"] as const) {
    test(`off-ladder root preference ${primary === "valid" ? "returns" : "does not return"} after ${primary} primary lookup`, async () => {
      const fixture = createMockV2Host({
        agents: { general: { fallback_models: CHAIN } },
      });
      const host =
        primary === "missing"
          ? fixture.host
          : {
              ...fixture.host,
              agent: {
                get: async () => {
                  if (primary === "failed") throw new Error("unavailable");
                  return {
                    location: {},
                    data: {
                      model:
                        primary === "valid"
                          ? { providerID: "anthropic", id: "claude-opus-4-1" }
                          : { providerID: "bad provider", id: "broken" },
                    },
                  };
                },
              },
            };
      const now = Date.now();
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      const cleanup = await setupV2Plugin(host);
      try {
        const context = fixture.mock.registeredHooks.get("context")!;
        const retry = fixture.mock.registeredHooks.get("retry")!;
        const picked = { providerID: "other", id: "picked" };
        await context({ sessionID: "root", agent: "general", model: picked });
        await retry(retryEvent({ sessionID: "root", model: picked }));
        expect(fixture.mock.callsTo("session.switchModel")).toEqual([
          {
            sessionID: "root",
            model: { providerID: "anthropic", id: "claude-opus-4-1" },
          },
        ]);
        clock.mockImplementation(() => now + 24 * 60 * 60 * 1000);
        await context({
          sessionID: "root",
          agent: "general",
          model: { providerID: "anthropic", id: "claude-opus-4-1" },
        });
        expect(fixture.mock.callsTo("session.switchModel")).toEqual(
          primary === "valid"
            ? [
                {
                  sessionID: "root",
                  model: { providerID: "anthropic", id: "claude-opus-4-1" },
                },
                { sessionID: "root", model: picked },
              ]
            : [
                {
                  sessionID: "root",
                  model: { providerID: "anthropic", id: "claude-opus-4-1" },
                },
              ],
        );
      } finally {
        cleanup?.();
        clock.mockRestore();
      }
    });
  }

  test("a root pick switched for cooldown is selected again when admissible", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omr-v2-pick-"));
    try {
      const routing = new RoutingMarkerStore(join(dir, "routing.json"));
      const intent = new RoutingMarkerStore(join(dir, "intent.json"));
      let now = 1000;
      const ctx = createPluginContext({ logger: silentLogger });
      ctx.store = new FallbackStore(() => now, undefined, routing, intent);
      ctx.chains.set("general", CHAIN);
      ctx.primaryAgents.add("general");
      const fixture = createMockV2Host({});
      const client = createV2OrchestratorClient(fixture.mock.session);
      await handleV2Context(ctx, client, fixture.mock.session, {
        sessionID: "root",
        agent: "general",
        model: { providerID: "other", id: "picked" },
      });
      await ctx.store.health.cooldown("other/picked", 5000);
      await handleV2Context(ctx, client, fixture.mock.session, {
        sessionID: "root",
        agent: "general",
        model: { providerID: "other", id: "picked" },
      });
      expect(fixture.mock.callsTo("session.switchModel")).toEqual([
        {
          sessionID: "root",
          model: { providerID: "anthropic", id: "claude-opus-4-1" },
        },
      ]);
      now += 5001;
      await handleV2Context(ctx, client, fixture.mock.session, {
        sessionID: "root",
        agent: "general",
        model: { providerID: "anthropic", id: "claude-opus-4-1" },
      });
      expect(fixture.mock.callsTo("session.switchModel")).toEqual([
        {
          sessionID: "root",
          model: { providerID: "anthropic", id: "claude-opus-4-1" },
        },
        {
          sessionID: "root",
          model: { providerID: "other", id: "picked" },
        },
      ]);
      ctx.ttft.clear("root");
      await routing.flush();
      await intent.flush();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a cooled manual pick switches to a rung then returns when healthy", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    const ctx = createPluginContext({ logger: silentLogger });
    ctx.chains.set("general", CHAIN);
    const client = createV2OrchestratorClient(fixture.mock.session);
    const context = (providerID: string, id: string) => ({
      sessionID: "manual",
      agent: "general",
      model: { providerID, id },
    });
    await handleV2Context(
      ctx,
      client,
      fixture.mock.session,
      context("openai", "gpt-5.2"),
    );
    await ctx.store.health.cooldown("anthropic/claude-opus-4-1", 60_000);
    await handleV2Context(
      ctx,
      client,
      fixture.mock.session,
      context("anthropic", "claude-opus-4-1"),
    );
    ctx.store.health.set("anthropic/claude-opus-4-1", {
      state: "healthy",
      cooldownUntil: 0,
    });
    await handleV2Context(
      ctx,
      client,
      fixture.mock.session,
      context("openai", "gpt-5.2"),
    );
    expect(fixture.mock.callsTo("session.switchModel")).toEqual([
      { sessionID: "manual", model: { providerID: "openai", id: "gpt-5.2" } },
      {
        sessionID: "manual",
        model: { providerID: "anthropic", id: "claude-opus-4-1" },
      },
    ]);
    ctx.ttft.clear("manual");
  });

  test("cooled current model redirects to the first healthy chain entry", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    await setupV2Plugin(fixture.host);
    // The setup does not expose ctx, so the test rebuilds the same shared
    // context (identical options → identical chains) to cool a model and
    // drive handleV2Context directly. The cooldown store path is unwritable
    // under the test preload, so the cooldown stays in-process.
    const ctx = createPluginContext({
      logger: silentLogger,
      pluginOptions: { agents: { general: { fallback_models: CHAIN } } },
    });
    applyLoadedChains(
      ctx,
      loadFallbackChains(undefined, silentLogger, ctx.pluginOptions),
    );
    await ctx.store.health.cooldown(
      "anthropic/claude-opus-4-1",
      60_000,
      "rate_limit",
    );
    await handleV2Context(
      ctx,
      createV2OrchestratorClient(fixture.mock.session),
      fixture.mock.session,
      {
        sessionID: "s2",
        agent: "general",
        model: { providerID: "anthropic", id: "claude-opus-4-1" },
      },
    );
    const switches = fixture.mock.callsTo("session.switchModel");
    expect(switches.length).toBe(1);
    expect(switches[0]).toMatchObject({
      sessionID: "s2",
      model: { providerID: "openai", id: "gpt-5.2" },
    });
  });

  test("healthy model leaves routing untouched", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    await setupV2Plugin(fixture.host);
    await fixture.mock.registeredHooks.get("context")?.({
      sessionID: "s3",
      agent: "general",
      model: { providerID: "anthropic", id: "claude-opus-4-1" },
    });
    expect(fixture.mock.callsTo("session.switchModel").length).toBe(0);
  });

  test("redirect applies to the session BEFORE the served model is recorded", async () => {
    const ctx = createPluginContext({
      logger: silentLogger,
      pluginOptions: { agents: { general: { fallback_models: CHAIN } } },
    });
    applyLoadedChains(
      ctx,
      loadFallbackChains(undefined, silentLogger, ctx.pluginOptions),
    );
    await ctx.store.health.cooldown(
      "anthropic/claude-opus-4-1",
      60_000,
      "rate_limit",
    );
    const mock = createMockV2Session();
    const seenAtSwitch: Array<string | null | undefined> = [];
    const originalSwitch = mock.session.switchModel;
    mock.session.switchModel = async (input) => {
      // At switch time the bookkeeping must not yet claim the redirect
      // target is serving — the request has not moved yet.
      seenAtSwitch.push(ctx.store.sessions.get("s9").lastServedModel);
      return originalSwitch(input);
    };
    await handleV2Context(
      ctx,
      createV2OrchestratorClient(mock.session),
      mock.session,
      {
        sessionID: "s9",
        agent: "general",
        model: { providerID: "anthropic", id: "claude-opus-4-1" },
      },
    );
    // The switch observed the pre-redirect state (no served-model record of
    // the target yet), and only after it did the record land.
    expect(seenAtSwitch.length).toBe(1);
    expect(seenAtSwitch[0]).not.toBe("openai/gpt-5.2");
    expect(ctx.store.sessions.get("s9").lastServedModel).toBe("openai/gpt-5.2");
  });

  test("failed redirect rolls the served-model record back to the model that will serve", async () => {
    const ctx = createPluginContext({
      logger: silentLogger,
      pluginOptions: { agents: { general: { fallback_models: CHAIN } } },
    });
    applyLoadedChains(
      ctx,
      loadFallbackChains(undefined, silentLogger, ctx.pluginOptions),
    );
    await ctx.store.health.cooldown(
      "anthropic/claude-opus-4-1",
      60_000,
      "rate_limit",
    );
    const mock = createMockV2Session();
    mock.session.switchModel = async () => {
      throw new Error("host refused the switch");
    };
    await handleV2Context(
      ctx,
      createV2OrchestratorClient(mock.session),
      mock.session,
      {
        sessionID: "s10",
        agent: "general",
        model: { providerID: "anthropic", id: "claude-opus-4-1" },
      },
    );
    // The request still runs on the original model, so the record must name
    // the original model — never the redirect target that was not applied.
    expect(ctx.store.sessions.get("s10").lastServedModel).toBe(
      "anthropic/claude-opus-4-1",
    );
  });
});

describe("V2 adapters", () => {
  test("rejects a V1 recovery prompt instead of duplicating the V2 user turn", async () => {
    const mock = createMockV2Session();
    const client = createV2OrchestratorClient(mock.session);
    await expect(
      client.session.prompt({
        path: { id: "s1" },
        body: { parts: [{ type: "text", text: "replayed user prompt" }] },
      }),
    ).rejects.toThrow("V2 replay tail owns recovery");
    expect(mock.callsTo("session.prompt")).toHaveLength(0);
  });

  test("wraps V2 reads in the { data } envelope the shared code unwraps", async () => {
    const mock = createMockV2Session();
    mock.sessions.set("s1", { id: "s1", parentID: "p1" });
    const client = createV2OrchestratorClient(mock.session);
    const info = await client.session.get({ path: { id: "s1" } });
    expect(info).toEqual({ data: { id: "s1", parentID: "p1" } });
    mock.setContextMessages([
      { info: { id: "m1", role: "user", agent: "general" }, parts: [] },
    ]);
    const messages = await client.session.messages({ path: { id: "s1" } });
    expect(messages).toEqual({
      data: [{ info: { id: "m1", role: "user", agent: "general" }, parts: [] }],
    });
  });

  test("replay tail maps model keys onto V2 { providerID, id } and switches without interrupting", async () => {
    const mock = createMockV2Session();
    const tail = createV2ReplayTail(mock.session);
    await tail({ sessionId: "s1", next: "openai/gpt-5.2" as ModelKey });
    expect(mock.callsTo("session.switchModel")[0]).toMatchObject({
      sessionID: "s1",
      model: { providerID: "openai", id: "gpt-5.2" },
    });
    // The rescheduled host retry re-drives the loop; the tail never
    // interrupts a settled turn.
    expect(mock.callsTo("session.interrupt").length).toBe(0);
  });

  test("a TTFT-timeout replay switches the model AND interrupts with resume:true", async () => {
    const mock = createMockV2Session();
    const tail = createV2ReplayTail(mock.session);
    await tail({
      sessionId: "s1",
      next: "openai/gpt-5.2" as ModelKey,
      reason: "ttft_timeout",
    });
    expect(mock.callsTo("session.switchModel")[0]).toMatchObject({
      sessionID: "s1",
      model: { providerID: "openai", id: "gpt-5.2" },
    });
    // The stalled request never reaches the retry hook, so nothing else
    // re-drives the loop: the tail aborts it and resumes on the new model.
    expect(mock.callsTo("session.interrupt")).toEqual([
      { sessionID: "s1", resume: true },
    ]);
    expect(mock.callsTo("session.prompt").length).toBe(0);
  });
});

describe("V2 TTFT cooldown at the registered hooks", () => {
  for (const [name, stalledSessions] of [
    ["one timeout stays local", ["s1"]],
    ["two distinct sessions start a shared cooldown", ["s1", "s2"]],
  ] as const) {
    test(name, async () => {
      const fixture = createMockV2Host({
        agents: { general: { fallback_models: CHAIN } },
        ttftMs: 10,
      });
      const interrupted = Promise.withResolvers<void>();
      let remaining: number = stalledSessions.length;
      spyOn(fixture.mock.session, "interrupt").mockImplementation(async () => {
        if (--remaining === 0) interrupted.resolve();
      });
      const cleanup = await setupV2Plugin(fixture.host);
      const context = fixture.mock.registeredHooks.get("context")!;
      const contextEvent = (sessionID: string) => ({
        sessionID,
        agent: "general",
        model: { providerID: "anthropic", id: "claude-opus-4-1" },
      });
      const switched = (sessionID: string) => ({
        sessionID,
        model: { providerID: "openai", id: "gpt-5.2" },
      });
      try {
        for (const sessionID of stalledSessions) {
          await context(contextEvent(sessionID));
        }
        await interrupted.promise;
        expect(fixture.mock.callsTo("session.switchModel")).toEqual(
          expect.arrayContaining(stalledSessions.map(switched)),
        );
        expect(fixture.mock.callsTo("session.switchModel")).toHaveLength(
          stalledSessions.length,
        );
        await context(contextEvent("other"));
        const otherSwitches = fixture.mock
          .callsTo("session.switchModel")
          .slice(stalledSessions.length);
        expect(otherSwitches).toEqual(
          stalledSessions.length === 1 ? [] : [switched("other")],
        );
        if (stalledSessions.length === 1) {
          await context(contextEvent("s1"));
          expect(fixture.mock.callsTo("session.switchModel")).toEqual([
            switched("s1"),
            switched("s1"),
          ]);
        }
      } finally {
        cleanup?.();
      }
    });
  }
});

describe("V2 TTFT recovery — end-to-end through the timer entrance", () => {
  // Builds the same shared context setupV2Plugin builds (identical options →
  // identical chains), wires the real V2 replay tail, settles the session on
  // the failing head model via the context hook, then drives the TTFT
  // entrance directly (the real timer fires at ttftMs=60s; the entrance is
  // what the timer invokes).
  async function ttftFixture(mock = createMockV2Session()) {
    const ctx = createPluginContext({
      logger: silentLogger,
      pluginOptions: { agents: { general: { fallback_models: CHAIN } } },
    });
    applyLoadedChains(
      ctx,
      loadFallbackChains(undefined, silentLogger, ctx.pluginOptions),
    );
    ctx.replayTail = createV2ReplayTail(mock.session);
    const client = createV2OrchestratorClient(mock.session);
    await handleV2Context(ctx, client, mock.session, {
      sessionID: "s1",
      agent: "general",
      model: { providerID: "anthropic", id: "claude-opus-4-1" },
    });
    return { ctx, client, mock };
  }

  test("TTFT timeout advances the chain via switchModel and aborts the stalled request with interrupt(resume:true)", async () => {
    const { ctx, client, mock } = await ttftFixture();
    await handleTtftTimeout(ctx, client, "s1", "general");
    expect(mock.callsTo("session.switchModel")[0]).toMatchObject({
      sessionID: "s1",
      model: { providerID: "openai", id: "gpt-5.2" },
    });
    // The stalled request never reaches the retry hook, so the tail itself
    // must free it: interrupt(resume:true) aborts the in-flight request.
    // Verified live (v2.0.14 and v2.3.2): this ends the hung turn and
    // anchors the session on the switched model; the host does NOT re-drive
    // the turn in-run (upstream limitation, documented in the contract
    // research).
    expect(mock.callsTo("session.interrupt")).toEqual([
      { sessionID: "s1", resume: true },
    ]);
    // The fallback bookkeeping committed only because the tail succeeded.
    expect(ctx.store.sessions.get("s1").currentModel).toBe("openai/gpt-5.2");
    expect(ctx.store.sessions.get("s1").fallbackDepth).toBe(1);
    ctx.ttft.clear("s1");
  });

  test("a failed TTFT recovery leaves the bookkeeping unadvanced — no false success", async () => {
    const mock = createMockV2Session();
    mock.session.interrupt = async () => {
      throw new Error("host refused the resume");
    };
    const { ctx, client } = await ttftFixture(mock);
    await handleTtftTimeout(ctx, client, "s1", "general");
    // switchModel landed but the resume was refused, so the session never
    // moved: the bookkeeping must still name the original model and depth 0.
    expect(mock.callsTo("session.switchModel").length).toBe(1);
    expect(ctx.store.sessions.get("s1").currentModel).toBe(
      "anthropic/claude-opus-4-1",
    );
    expect(ctx.store.sessions.get("s1").fallbackDepth).toBe(0);
    ctx.ttft.clear("s1");
  });
});

describe("V2 classification and event narrowing", () => {
  test("statusless transport failures do not mask classified model errors", () => {
    expect(
      classifyV2RetryError({
        type: "provider.transport",
        status: null,
        message: "WebSocket closed with code 1000",
      }),
    ).toBeNull();
    expect(
      classifyV2RetryError({
        type: "provider.transport",
        status: null,
        message: "usage limit reached",
      }),
    ).toBe("quota_exhausted");
    expect(
      classifyV2RetryError({
        type: "provider.transport",
        status: 503,
        message: "service unavailable",
      }),
    ).toBe("server_error");
  });

  test("classifyV2RetryError reuses the shared session.error policy", () => {
    expect(
      classifyV2RetryError({
        type: "APIError",
        status: 429,
        message: "slow down",
      }),
    ).toBe("rate_limit");
    expect(
      classifyV2RetryError({
        type: "APIError",
        status: 429,
        message: "The usage limit has been reached",
      }),
    ).toBe("quota_exhausted");
    expect(classifyV2RetryError({ type: "MessageAbortedError" })).toBeNull();
    expect(classifyV2RetryError(undefined)).toBeNull();
    expect(classifyV2RetryError("nope")).toBeNull();
  });

  test("normalizeV2Event accepts the V1 envelope shape and a flat encoding", () => {
    const enveloped = normalizeV2Event({
      type: "message.part.updated",
      properties: { part: { type: "text", text: "x", sessionID: "s1" } },
    });
    expect(enveloped?.type).toBe("message.part.updated");
    const flat = normalizeV2Event({
      type: "message.part.updated",
      part: { type: "text", text: "x", sessionID: "s1" },
    });
    expect(flat?.type).toBe("message.part.updated");
    expect(normalizeV2Event("junk")).toBeUndefined();
  });

  test("normalizeV2Event maps the live V2 flat envelope onto the internal shapes", () => {
    // Verified live payload: {type, location, data: {sessionID, delta, ...}}.
    const delta = normalizeV2Event({
      id: "evt_1",
      created: 1790131523479,
      type: "session.text.delta",
      location: { directory: "/tmp" },
      data: {
        sessionID: "ses_x",
        assistantMessageID: "msg_1",
        ordinal: 0,
        delta: "PONG",
      },
    });
    expect(delta).toEqual({
      type: "message.part.updated",
      properties: {
        part: {
          type: "text",
          text: "PONG",
          sessionID: "ses_x",
          assistantVerified: true,
        },
      },
    });
    // Empty deltas carry no tokens and must not clear TTFT.
    expect(
      normalizeV2Event({
        type: "session.text.delta",
        data: { sessionID: "ses_x", delta: "" },
      }),
    ).toBeUndefined();
    expect(
      normalizeV2Event({
        type: "session.reasoning.delta",
        data: { sessionID: "ses_x", delta: "" },
      }),
    ).toBeUndefined();
    // V1 names do not exist on the live V2 stream; unmapped V2 events are
    // dropped so they can never enter the failure pipeline.
    expect(
      normalizeV2Event({
        type: "session.retry.scheduled",
        data: { sessionID: "ses_x", attempt: 2 },
      }),
    ).toBeUndefined();
    expect(
      normalizeV2Event({
        type: "session.step.started",
        data: { sessionID: "ses_x" },
      }),
    ).toBeUndefined();
    const removed = normalizeV2Event({
      type: "session.deleted",
      data: { sessionID: "ses_x" },
    });
    expect(removed?.type).toBe("session.deleted");
  });

  test("normalizeV2Event maps reasoning deltas and tool events onto verified assistant parts", () => {
    const reasoning = normalizeV2Event({
      type: "session.reasoning.delta",
      data: {
        sessionID: "ses_x",
        assistantMessageID: "msg_1",
        ordinal: 0,
        delta: "think",
      },
    });
    expect(reasoning).toEqual({
      type: "message.part.updated",
      properties: {
        part: {
          type: "reasoning",
          text: "think",
          sessionID: "ses_x",
          assistantVerified: true,
        },
      },
    });
    const inputStarted = normalizeV2Event({
      type: "session.tool.input.started",
      data: { sessionID: "ses_x", id: "call_1", name: "read" },
    });
    expect(inputStarted).toEqual({
      type: "message.part.updated",
      properties: {
        part: { type: "tool", sessionID: "ses_x", assistantVerified: true },
      },
    });
    const called = normalizeV2Event({
      type: "session.tool.called",
      data: { sessionID: "ses_x", id: "call_1", input: {}, executed: true },
    });
    expect(called).toEqual({
      type: "message.part.updated",
      properties: {
        part: { type: "tool", sessionID: "ses_x", assistantVerified: true },
      },
    });
  });

  test("event stream drives the TTFT clear + cleanup handlers without touching failures", async () => {
    const fixture = createMockV2Host({
      agents: { general: { fallback_models: CHAIN } },
    });
    fixture.recordEvent({
      type: "session.error",
      properties: {
        sessionID: "s1",
        error: { name: "APIError", data: { statusCode: 500, message: "x" } },
      },
    });
    fixture.recordEvent({
      type: "session.deleted",
      properties: { sessionID: "s1" },
    });
    await setupV2Plugin(fixture.host);
    // Give the subscription loop a tick to drain the recorded events.
    await new Promise((r) => setTimeout(r, 20));
    // The session.error copy must NOT have produced a replay.
    expect(fixture.mock.callsTo("session.switchModel").length).toBe(0);
  });
});

describe("createV2PluginDefinition", () => {
  test("exposes the shared plugin id and a setup function", () => {
    const def = createV2PluginDefinition();
    expect(def.id).toBe(PLUGIN_ID);
    expect(typeof def.setup).toBe("function");
  });
});
