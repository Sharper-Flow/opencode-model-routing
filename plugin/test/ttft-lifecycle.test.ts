// ttft-lifecycle.test.ts — the first-request TTFT timer ends with the request
// it watches.
//
// A timer that outlives its request fires `ttft_timeout` for work that has
// already ended: a healthy model is cooled, and a helper is cancelled and
// handed back to its parent. Three boundaries end a request without a
// token: the round ends (V1: session.idle; V2: an execution-terminal stream
// event, because the V2 host streams no session.idle), the session is
// deleted, and the host replaces the plugin instance. A genuine stall is
// still handed off.

import { afterEach, describe, expect, test } from "bun:test";
import { createLogger } from "../src/logging/logger.ts";
import {
  createPluginContext,
  handleChatMessage,
  handleChatParams,
  handleEvent,
  normalizeEventInput,
  normalizeV2Event,
  setupV2Plugin,
  type PluginContext,
  type V2SessionDomain,
} from "../src/plugin-internal.ts";
import type { ModelKey } from "../src/types.ts";
import { MockClient } from "./helpers/mock-client.ts";

const logger = createLogger({ minLevel: "error", write: () => {} });
const CHILD = "child";
const PARENT = "parent";
const TTFT_MS = 40;
const chain: ModelKey[] = ["a/one", "b/two"];

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// V1: createPluginContext plus the exported handlers, driven through
// normalizeEventInput.
// ---------------------------------------------------------------------------

const contexts: PluginContext[] = [];

afterEach(() => {
  for (const ctx of contexts.splice(0)) ctx.ttft.clear(CHILD);
});

// A child whose first model request has dispatched and produced no output
// yet: the TTFT timer is armed for a/one.
async function armedChild(): Promise<{
  ctx: PluginContext;
  client: MockClient;
}> {
  const ctx = createPluginContext({ logger, config: { ttftMs: TTFT_MS } });
  contexts.push(ctx);
  ctx.chains.set("scout", chain);
  ctx.store.sessions.get(CHILD).currentModel = "a/one";
  ctx.store.sessions.get(CHILD).agentName = "scout";
  const client = new MockClient({ sessionInfo: { parentID: PARENT } });
  await handleChatMessage(
    ctx,
    client,
    { sessionID: CHILD, agent: "scout" },
    { message: { model: { providerID: "a", modelID: "one" } } },
  );
  handleChatParams(ctx, client, {
    sessionID: CHILD,
    agent: "scout",
    model: { providerID: "a", id: "one" },
  });
  expect(ctx.ttft.has(CHILD)).toBe(true);
  return { ctx, client };
}

async function deliver(
  ctx: PluginContext,
  client: MockClient,
  event: unknown,
): Promise<void> {
  await handleEvent(ctx, client, normalizeEventInput({ event }));
}

// ---------------------------------------------------------------------------
// V2: setupV2Plugin on a host whose event stream yields only what the test
// pushes, with every session call recorded.
// ---------------------------------------------------------------------------

interface RecordedCall {
  method: string;
  args: unknown;
}

interface RecordingHostInput {
  // Session records by id; a parentID makes the session a child.
  sessions?: Record<string, Record<string, unknown>>;
  // session.get holds its response until this promise settles.
  getSession?: Promise<void>;
}

function recordingV2Host(input: RecordingHostInput = {}) {
  const hooks = new Map<string, (event: unknown) => unknown>();
  const calls: RecordedCall[] = [];
  const record =
    (method: string) =>
    async (args: unknown): Promise<void> => {
      calls.push({ method, args });
    };
  const session: V2SessionDomain = {
    get: async (args) => {
      calls.push({ method: "get", args });
      await input.getSession;
      const id = String(args.sessionID);
      return { id, ...(input.sessions?.[id] ?? {}) };
    },
    context: async () => [],
    switchModel: record("switchModel"),
    interrupt: record("interrupt"),
    synthetic: record("synthetic"),
    prompt: async () => {},
    hook: async (name, callback) => {
      hooks.set(name, callback);
      return { dispose: async () => {} };
    },
  };
  const pending: unknown[] = [];
  let wake: (() => void) | undefined;
  const host = {
    options: {
      ttftMs: TTFT_MS,
      agents: { scout: { fallback_models: chain } },
    },
    session,
    event: {
      subscribe: () =>
        (async function* () {
          for (;;) {
            while (pending.length > 0) yield pending.shift();
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        })(),
    },
  };
  return {
    host,
    hooks,
    callsTo: (method: string) => calls.filter((call) => call.method === method),
    // Everything a TTFT timeout does to the host: the cancellation notice
    // to the parent, the interrupt that ends the stalled request, and, for
    // a primary session, the model switch that precedes the interrupt.
    handoff: () =>
      calls.filter((call) =>
        ["synthetic", "interrupt", "switchModel"].includes(call.method),
      ),
    async push(event: unknown): Promise<void> {
      pending.push(event);
      wake?.();
      await wait(10);
    },
  };
}

async function startV2(input?: RecordingHostInput) {
  const fixture = recordingV2Host(input);
  const cleanup = await setupV2Plugin(fixture.host);
  return { fixture, cleanup: () => cleanup?.() };
}

// A model request for the head of the chain, about to dispatch.
const contextEvent = (sessionID = CHILD) => ({
  sessionID,
  agent: "scout",
  model: { providerID: "a", id: "one" },
});

const child = { parentID: PARENT };

// The V2 stream events that end a round, as the host emits them.
const ROUND_END: Array<[string, Record<string, unknown>]> = [
  ["session.execution.succeeded", {}],
  ["session.execution.interrupted", { reason: "user" }],
  [
    "session.execution.failed",
    { error: { type: "APIError", status: 500, message: "upstream exploded" } },
  ],
];

const interrupted = (sessionID = CHILD) => ({
  type: "session.execution.interrupted",
  data: { sessionID, reason: "user" },
});

describe("V1 — session.idle is the round end", () => {
  test("the round's timer is dropped: no cooldown, no abort, no notice", async () => {
    const { ctx, client } = await armedChild();
    await deliver(ctx, client, {
      type: "session.idle",
      properties: { sessionID: CHILD },
    });
    expect(ctx.ttft.has(CHILD)).toBe(false);
    await wait(150);
    expect(ctx.store.health.isInCooldown("a/one" as ModelKey)).toBe(false);
    expect(client.callsTo("session.abort")).toHaveLength(0);
    expect(client.callsTo("session.synthetic")).toHaveLength(0);
  });
});

describe("V2 — an execution-terminal stream event is the round end", () => {
  for (const [type, data] of ROUND_END) {
    test(`${type} drops the round's timer`, async () => {
      const { fixture, cleanup } = await startV2({
        sessions: { [CHILD]: child },
      });
      try {
        await fixture.hooks.get("context")?.(contextEvent());
        await fixture.push({ type, data: { sessionID: CHILD, ...data } });
        await wait(150);
        expect(fixture.handoff()).toEqual([]);
        // a/one was never cooled, so the next round on it is not redirected.
        await fixture.hooks.get("context")?.(contextEvent());
        expect(fixture.callsTo("switchModel")).toEqual([]);
      } finally {
        cleanup();
      }
    });
  }
});

describe("V2 — the plugin cleanup ends every timer", () => {
  test("an armed timer is dropped and a later round is not redirected", async () => {
    const { fixture, cleanup } = await startV2({
      sessions: { [CHILD]: child },
    });
    try {
      await fixture.hooks.get("context")?.(contextEvent());
      cleanup();
      await wait(150);
      expect(fixture.handoff()).toEqual([]);
      await fixture.hooks.get("context")?.(contextEvent());
      expect(fixture.callsTo("switchModel")).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("a context hook still awaiting session identity cannot arm afterwards", async () => {
    let release: () => void = () => {};
    const getSession = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fixture, cleanup } = await startV2({
      getSession,
      sessions: { [CHILD]: { ...child, agent: "scout" } },
    });
    try {
      // Without an agent the hook reads the session record before it routes
      // and arms, so it is parked inside session.get.
      const hook = fixture.hooks.get("context")?.({
        sessionID: CHILD,
        model: { providerID: "a", id: "one" },
      });
      expect(fixture.callsTo("get")).toHaveLength(1);
      cleanup();
      release();
      await hook;
      await wait(150);
      expect(fixture.handoff()).toEqual([]);
    } finally {
      cleanup();
    }
  });
});

describe("A deleted session's timer is dropped", () => {
  test("V1 session.deleted event", async () => {
    const { ctx, client } = await armedChild();
    await deliver(ctx, client, {
      type: "session.deleted",
      properties: { sessionID: CHILD },
    });
    expect(ctx.ttft.has(CHILD)).toBe(false);
    await wait(150);
    expect(ctx.store.health.isInCooldown("a/one" as ModelKey)).toBe(false);
    expect(client.callsTo("session.abort")).toHaveLength(0);
    expect(client.callsTo("session.synthetic")).toHaveLength(0);
  });

  test("V2 session.deleted stream event", async () => {
    const { fixture, cleanup } = await startV2({
      sessions: { [CHILD]: child },
    });
    try {
      await fixture.hooks.get("context")?.(contextEvent());
      await fixture.push({
        type: "session.deleted",
        data: { sessionID: CHILD },
      });
      await wait(150);
      expect(fixture.handoff()).toEqual([]);
    } finally {
      cleanup();
    }
  });
});

describe("A genuine stall is still handed off", () => {
  test("V2 child with no round-end event: notice to the parent, then the interrupt", async () => {
    const { fixture, cleanup } = await startV2({
      sessions: { [CHILD]: child },
    });
    try {
      await fixture.hooks.get("context")?.(contextEvent());
      await wait(150);
      const handoff = fixture.handoff();
      expect(handoff.map((call) => call.method)).toEqual([
        "synthetic",
        "interrupt",
      ]);
      expect(handoff[0]?.args).toMatchObject({
        sessionID: PARENT,
        resume: false,
        metadata: {
          childID: CHILD,
          agent: "scout",
          reason: "ttft_timeout",
          failedModel: "a/one",
          nextModel: "b/two",
        },
      });
      expect(handoff[1]?.args).toEqual({ sessionID: CHILD, resume: false });
    } finally {
      cleanup();
    }
  });

  test("V2 primary session with no round-end event: switched, then interrupted", async () => {
    const { fixture, cleanup } = await startV2();
    try {
      await fixture.hooks.get("context")?.(contextEvent("primary"));
      await wait(150);
      expect(fixture.handoff()).toEqual([
        {
          method: "switchModel",
          args: {
            sessionID: "primary",
            model: { providerID: "b", id: "two" },
          },
        },
        { method: "interrupt", args: { sessionID: "primary", resume: true } },
      ]);
    } finally {
      cleanup();
    }
  });

  test("a round end for one session leaves another session's timer armed", async () => {
    const { fixture, cleanup } = await startV2({
      sessions: { first: child, second: child },
    });
    try {
      await fixture.hooks.get("context")?.(contextEvent("first"));
      await fixture.hooks.get("context")?.(contextEvent("second"));
      await fixture.push(interrupted("first"));
      await wait(150);
      expect(fixture.callsTo("interrupt")).toEqual([
        { method: "interrupt", args: { sessionID: "second", resume: false } },
      ]);
      expect(fixture.callsTo("synthetic")).toHaveLength(1);
      expect(fixture.callsTo("synthetic")[0]?.args).toMatchObject({
        sessionID: PARENT,
        metadata: { childID: "second", reason: "ttft_timeout" },
      });
    } finally {
      cleanup();
    }
  });

  test("a round end delivered before the arm does not disable the later arm", async () => {
    const { fixture, cleanup } = await startV2({
      sessions: { [CHILD]: child },
    });
    try {
      await fixture.push(interrupted());
      await fixture.hooks.get("context")?.(contextEvent());
      await wait(150);
      expect(fixture.handoff().map((call) => call.method)).toEqual([
        "synthetic",
        "interrupt",
      ]);
    } finally {
      cleanup();
    }
  });
});

describe("normalizeV2Event — round-end mapping", () => {
  for (const [type, data] of ROUND_END) {
    test(`${type} with a sessionID maps onto session.idle`, () => {
      expect(
        normalizeV2Event({ type, data: { sessionID: "ses_x", ...data } }),
      ).toEqual({
        type: "session.idle",
        properties: { sessionID: "ses_x" },
      });
    });

    for (const [shape, sessionID] of [
      ["missing", undefined],
      ["empty", ""],
    ] as const) {
      test(`${type} with a ${shape} sessionID is dropped`, () => {
        const data: Record<string, unknown> = { sessionID };
        expect(normalizeV2Event({ type, data })).toBeUndefined();
      });
    }
  }
});
