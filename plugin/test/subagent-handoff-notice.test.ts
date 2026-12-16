import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/logging/logger.ts";
import {
  createPluginContext,
  createV2OrchestratorClient,
  handleEvent,
  handleTtftTimeout,
  setupV2Plugin,
} from "../src/plugin-internal.ts";
import { MockClient, type MockClientOptions } from "./helpers/mock-client.ts";

const silentLogger = createLogger({ minLevel: "error", write: () => {} });
const message = "Rate limit reached for requests";

function fixture(options: MockClientOptions = {}, chain = ["a/one", "b/two"]) {
  const ctx = createPluginContext({
    logger: silentLogger,
    config: { ttftMs: 1200, cooldownMsByCategory: { rate_limit: 61_000 } },
  });
  ctx.chains.set("scout", chain as `${string}/${string}`[]);
  const state = ctx.store.sessions.get("child");
  state.currentModel = "a/one";
  state.agentName = "scout";
  ctx.calls.open({
    sessionId: "child",
    messageId: "m1",
    agent: "scout",
    providerID: "a",
    modelID: "one",
  });
  const client = new MockClient({
    sessionInfo: { parentID: "parent" },
    ...options,
  });
  return { ctx, client };
}

async function failRequest(
  ctx: ReturnType<typeof fixture>["ctx"],
  client: MockClient,
  providerMessage: string | null = message,
) {
  await handleEvent(ctx, client, {
    type: "session.error",
    properties: {
      sessionID: "child",
      error: {
        name: "APIError",
        data: {
          statusCode: 429,
          ...(providerMessage === null ? {} : { message: providerMessage }),
        },
      },
    },
  });
}

test("availability suppression notifies before abort without a cooldown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omr-notice-"));
  const previous = process.env.OPENCODE_CLAUDE_MAX_AVAILABILITY;
  const path = join(dir, "availability.json");
  try {
    writeFileSync(
      path,
      JSON.stringify({
        schema: "opencode-claude-max/availability@1",
        version: 1,
        generated_at: new Date().toISOString(),
        state: "unavailable",
        accounts: { configured: 2, enabled: 2, usable: 0 },
        retry_at: Date.now() + 300_000,
        marker: "CLAUDE_MAX_UNAVAILABLE",
      }),
      { mode: 0o600 },
    );
    process.env.OPENCODE_CLAUDE_MAX_AVAILABILITY = path;
    const { ctx, client } = fixture();
    ctx.chains.set("scout", ["anthropic/claude", "b/two"]);
    ctx.store.sessions.get("child").currentModel = "anthropic/claude";
    await failRequest(ctx, client);
    const notice = noticeBeforeAbort(client);
    expect(notice.body.text).toContain(
      "Cause: the availability snapshot marks the current model unavailable",
    );
    expect(notice.body.text).not.toContain("avoided for");
    expect(notice.body.metadata).toMatchObject({
      reason: "availability",
      failedModel: "anthropic/claude",
      nextModel: "b/two",
    });
  } finally {
    if (previous === undefined)
      delete process.env.OPENCODE_CLAUDE_MAX_AVAILABILITY;
    else process.env.OPENCODE_CLAUDE_MAX_AVAILABILITY = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [name, input] of [
  ["single line", message],
  ["multiline", "first line\nsecond line"],
  ["missing", null],
] as const) {
  test(`provider error text never reaches the parent: ${name}`, async () => {
    const { ctx, client } = fixture();
    await failRequest(ctx, client, input);
    const notice = noticeBeforeAbort(client);
    expect(
      notice.body.text.split("\n").find((line) => line.startsWith("Cause:")),
    ).toBe("Cause: provider error classified as rate_limit");
    const serialized = JSON.stringify(notice);
    for (const line of (input ?? "").split("\n").filter(Boolean)) {
      expect(serialized).not.toContain(line);
    }
  });
}

type Notice = {
  path: { id: string };
  body: {
    id: string;
    text: string;
    description: string;
    resume: boolean;
    metadata: Record<string, unknown>;
  };
};

function noticeBeforeAbort(client: MockClient): Notice {
  const handoff = client.calls.filter((call) =>
    ["session.synthetic", "session.abort"].includes(call.method),
  );
  expect(handoff.map((call) => call.method)).toEqual([
    "session.synthetic",
    "session.abort",
  ]);
  expect(handoff[1]?.args).toEqual({ path: { id: "child" } });
  expect((handoff[0]?.args as Notice).body.resume).toBe(false);
  return handoff[0]?.args as Notice;
}

test("failed request identifies the routing handoff to the parent before abort", async () => {
  const { ctx, client } = fixture();
  await failRequest(ctx, client);
  const notice = noticeBeforeAbort(client);
  expect(notice.path.id).toBe("parent");
  expect(notice.body.id).toMatch(/^msg_omr_handoff_child_\d+-\d+$/);
  expect(notice.body.description).toBe(
    "Routing handoff: requesting cancellation of scout helper",
  );
  expect(notice.body.metadata).toEqual({
    source: "opencode-model-routing",
    childID: "child",
    agent: "scout",
    reason: "rate_limit",
    failedModel: "a/one",
    nextModel: "b/two",
  });
  const text = notice.body.text;
  expect(
    text.startsWith(
      "OpenCode Model Routing is requesting cancellation of subagent session child (scout).",
    ),
  ).toBe(true);
  expect(text).toMatch(/automatic routing handoff/i);
  expect(text).toMatch(/not an operator request/i);
  expect(text).toContain("Subagent cancelled");
  expect(text).toMatch(/if.*Subagent cancelled/i);
  expect(text).toMatch(/this notice.*reason/i);
  expect(text).toContain("Cause: provider error classified as rate_limit");
  expect(text).toContain("a/one");
  expect(text).toContain("avoided for about 2 minutes");
  expect(
    text.endsWith(
      "This handoff selected fallback candidate b/two; a fresh launch may route differently.",
    ),
  ).toBe(true);
});

test("a rejected abort leaves only a cancellation request, not a claim of completion", async () => {
  const { ctx, client } = fixture({ abortError: new Error("abort rejected") });
  await failRequest(ctx, client);
  const notice = noticeBeforeAbort(client);
  expect(notice.body.text).toContain("is requesting cancellation");
  expect(notice.body.text).toContain(
    'If a subsequent native "Subagent cancelled" report appears',
  );
  expect(notice.body.description).toContain("requesting cancellation");
  expect(notice.body.text).not.toContain("Routing cancelled subagent");
});

test("zero cooldown does not claim avoidance or guarantee fresh routing", async () => {
  const { ctx, client } = fixture();
  ctx.config.cooldownMsByCategory = { rate_limit: 0 };
  await failRequest(ctx, client);
  const notice = noticeBeforeAbort(client);
  expect(notice.body.metadata.nextModel).toBe("b/two");
  expect(notice.body.text).not.toContain("avoided for");
  expect(notice.body.text).toContain(
    "This handoff selected fallback candidate b/two; a fresh launch may route differently.",
  );
});

test("depth cap reports no selected candidate without asserting chain health", async () => {
  const { ctx, client } = fixture();
  ctx.config.maxDepth = 0;
  await failRequest(ctx, client);
  const notice = noticeBeforeAbort(client);
  expect(notice.body.metadata.nextModel).toBeNull();
  expect(notice.body.text).toContain(
    "This handoff selected no fallback candidate.",
  );
  expect(notice.body.text).not.toContain("healthy");
});

for (const [cooldownMs, expected] of [
  [60_000, "avoided for about 1 minute."],
  [30_000, "avoided for under a minute."],
] as const) {
  test(`formats a ${cooldownMs} ms cooldown`, async () => {
    const { ctx, client } = fixture();
    ctx.config.cooldownMsByCategory = { rate_limit: cooldownMs };
    await failRequest(ctx, client);
    expect(noticeBeforeAbort(client).body.text).toContain(expected);
  });
}

test("first-token timeout notices the parent before abort", async () => {
  const { ctx, client } = fixture();
  await handleTtftTimeout(ctx, client, "child", "scout");
  const notice = noticeBeforeAbort(client);
  expect(notice.body.text).toContain(
    "Cause: no first token within 1200 ms (ttft_timeout)",
  );
  expect(notice.body.text).toContain("a/one");
  expect(notice.body.text).toContain("avoided for about 5 minutes");
  expect(notice.body.metadata).toMatchObject({
    reason: "ttft_timeout",
    failedModel: "a/one",
    nextModel: "b/two",
  });
});

test("exhausted chain reports that this handoff selected no fallback", async () => {
  const { ctx, client } = fixture({}, ["a/one"]);
  await failRequest(ctx, client);
  const notice = noticeBeforeAbort(client);
  expect(notice.body.metadata.nextModel).toBeNull();
  expect(
    notice.body.text.endsWith("This handoff selected no fallback candidate."),
  ).toBe(true);
});

test("primary without a fallback chain is neither notified nor aborted", async () => {
  const { ctx, client } = fixture({ sessionInfo: {} }, []);
  await failRequest(ctx, client);
  expect(client.callsTo("session.synthetic")).toHaveLength(0);
  expect(client.callsTo("session.abort")).toHaveLength(0);
});

test("notice success logs the handoff reason", async () => {
  const { ctx, client } = fixture();
  const lines: string[] = [];
  ctx.logger = createLogger({
    minLevel: "info",
    write: (line) => lines.push(line),
  });
  await failRequest(ctx, client);
  const notices = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "fallback.subagent_notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({
    sessionId: "child",
    reason: "rate_limit",
  });
});

test("handoff logs and cools the failed model, not the selected model", async () => {
  const { ctx, client } = fixture();
  ctx.store.sessions.get("child").currentModel = "b/two";
  const lines: string[] = [];
  ctx.logger = createLogger({
    minLevel: "info",
    write: (line) => lines.push(line),
  });
  await failRequest(ctx, client);
  const skip = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((line) => line.event === "fallback.subagent_skip");
  expect(skip).toMatchObject({ from: "a/one", failedModel: "a/one" });
  expect(ctx.store.health.isInCooldown("a/one")).toBe(true);
  expect(ctx.store.health.isInCooldown("b/two")).toBe(false);
});

for (const [name, sessionInfo, expected] of [
  ["child", { parentID: "parent" }, "a/one"],
  ["root", {}, "b/two"],
] as const) {
  test(`exhausted ${name} log attributes its from model`, async () => {
    const { ctx, client } = fixture({ sessionInfo }, ["a/one"]);
    ctx.store.sessions.get("child").currentModel = "b/two";
    const lines: string[] = [];
    ctx.logger = createLogger({
      minLevel: "warn",
      write: (line) => lines.push(line),
    });
    await failRequest(ctx, client);
    const exhausted = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.event === "fallback.exhausted");
    expect(exhausted).toMatchObject({ from: expected });
  });
}

test("notice failure is logged once and does not prevent abort", async () => {
  const { ctx, client } = fixture({
    syntheticError: new Error("notice refused"),
  });
  const lines: string[] = [];
  ctx.logger = createLogger({
    minLevel: "error",
    write: (line) => lines.push(line),
  });
  await failRequest(ctx, client);
  noticeBeforeAbort(client);
  const errors = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "fallback.subagent_notice_failed");
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({
    sessionId: "child",
    reason: "rate_limit",
    err: expect.stringContaining("notice refused"),
  });
});

test("a client without synthetic still aborts", async () => {
  const { ctx, client } = fixture();
  const session = client.session as Partial<typeof client.session>;
  delete session.synthetic;
  await failRequest(ctx, client);
  expect(client.callsTo("session.abort")).toHaveLength(1);
});

test("an unknown parent does not prevent abort", async () => {
  const { ctx, client } = fixture({ sessionInfo: {} });
  ctx.store.sessions.get("child").isSubagent = true;
  await failRequest(ctx, client);
  expect(client.callsTo("session.synthetic")).toHaveLength(0);
  expect(client.callsTo("session.abort")).toHaveLength(1);
});

test("two handoffs of the same child receive distinct ids", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(100_000);
  try {
    const first = fixture();
    await failRequest(first.ctx, first.client);
    const second = fixture();
    await failRequest(second.ctx, second.client);
    expect(noticeBeforeAbort(first.client).body.id).not.toBe(
      noticeBeforeAbort(second.client).body.id,
    );
  } finally {
    clock.mockRestore();
  }
});

function v2Fixture() {
  const calls: Array<{ method: string; args: unknown }> = [];
  const hooks = new Map<string, (event: unknown) => unknown>();
  const session = {
    get: async () => ({ id: "child", parentID: "parent", agent: "scout" }),
    context: async () => [],
    switchModel: async (args: unknown) => {
      calls.push({ method: "switchModel", args });
    },
    interrupt: async (args: unknown) => {
      calls.push({ method: "interrupt", args });
    },
    prompt: async () => {},
    synthetic: async (args: unknown) => {
      calls.push({ method: "synthetic", args });
    },
    hook: async (name: string, callback: (event: unknown) => unknown) => {
      hooks.set(name, callback);
    },
  };
  return { calls, hooks, session };
}

test("V2 adapter maps synthetic envelope to flat host input", async () => {
  const { session, calls } = v2Fixture();
  const client = createV2OrchestratorClient(session);
  const synthetic = (
    client.session as unknown as {
      synthetic?: (args: unknown) => Promise<unknown>;
    }
  ).synthetic;
  expect(typeof synthetic).toBe("function");
  const body = {
    id: "msg_1",
    text: "notice",
    description: "handoff",
    resume: false,
    metadata: { source: "test" },
  };
  await synthetic?.({ path: { id: "parent" }, body });
  expect(calls).toEqual([
    { method: "synthetic", args: { sessionID: "parent", ...body } },
  ]);
});

test("V2 retry hook posts to parent before interrupting child", async () => {
  const { session, calls, hooks } = v2Fixture();
  const cleanup = await setupV2Plugin({
    session,
    options: { agents: { scout: { fallback_models: ["a/one", "b/two"] } } },
  });
  try {
    await hooks.get("context")?.({
      sessionID: "child",
      agent: "scout",
      model: { providerID: "a", id: "one" },
    });
    await hooks.get("retry")?.({
      sessionID: "child",
      agent: "scout",
      model: { providerID: "a", id: "one" },
      error: { type: "APIError", status: 429, message },
      attempt: 1,
      decision: { retry: true, delay: 1000 },
    });
    const handoff = calls.filter((call) =>
      ["synthetic", "interrupt"].includes(call.method),
    );
    expect(handoff.map((call) => call.method)).toEqual([
      "synthetic",
      "interrupt",
    ]);
    expect(handoff[0]?.args).toMatchObject({
      sessionID: "parent",
      resume: false,
      text: expect.stringContaining(
        "OpenCode Model Routing is requesting cancellation of subagent session",
      ),
    });
    expect(JSON.stringify(handoff[0]?.args)).not.toContain(message);
    expect(handoff[1]?.args).toEqual({ sessionID: "child", resume: false });
  } finally {
    cleanup?.();
  }
});

test("V2 transport retry leaves the helper and other sessions on their model", async () => {
  const { session, calls, hooks } = v2Fixture();
  const cleanup = await setupV2Plugin({
    session,
    options: { agents: { scout: { fallback_models: ["a/one", "b/two"] } } },
  });
  try {
    const event = {
      sessionID: "child",
      agent: "scout",
      model: { providerID: "a", id: "one" },
      error: {
        type: "provider.transport",
        status: null,
        message: "WebSocket closed with code 1000",
      },
      attempt: 2,
      decision: { retry: true },
    };
    await hooks.get("retry")?.(event);
    expect(event.decision).toEqual({ retry: true });
    await hooks.get("context")?.({
      sessionID: "other",
      agent: "scout",
      model: { providerID: "a", id: "one" },
    });
    expect(calls).toEqual([]);
  } finally {
    cleanup?.();
  }
});

test("V2 typed content refusal leaves the helper and other sessions on their model", async () => {
  const { session, calls, hooks } = v2Fixture();
  const cleanup = await setupV2Plugin({
    session,
    options: { agents: { scout: { fallback_models: ["a/one", "b/two"] } } },
  });
  try {
    const event = {
      sessionID: "child",
      agent: "scout",
      model: { providerID: "a", id: "one" },
      error: {
        type: "provider.content-filter",
        status: null,
        message: "Provider blocked the response",
      },
      attempt: 2,
      decision: { retry: false },
    };
    await hooks.get("retry")?.(event);
    expect(event.decision).toEqual({ retry: false });
    expect(event.error.message).toBe("Provider blocked the response");
    await hooks.get("context")?.({
      sessionID: "other",
      agent: "scout",
      model: { providerID: "a", id: "one" },
    });
    expect(calls).toEqual([]);
  } finally {
    cleanup?.();
  }
});

test("V2 relaunch keeps the helper when the failure came from a model it was already redirected off", async () => {
  const { session, calls, hooks } = v2Fixture();
  const cleanup = await setupV2Plugin({
    session,
    options: {
      agents: {
        scout: {
          fallback_models: ["zai/glm", "minimax/flash"],
        },
      },
    },
  });
  try {
    // The parent relaunched the helper after its first 429, so the primary is
    // already cooling and the context hook redirects this child to the fallback.
    await hooks.get("retry")?.({
      sessionID: "first",
      agent: "scout",
      model: { providerID: "zai", id: "glm" },
      error: { type: "provider.rate-limit", status: 429, message },
      attempt: 1,
      decision: { retry: true, delay: 1000 },
    });
    await hooks.get("context")?.({
      sessionID: "child",
      agent: "scout",
      model: { providerID: "zai", id: "glm" },
    });
    expect(calls.filter((call) => call.method === "switchModel")).toEqual([
      {
        method: "switchModel",
        args: {
          sessionID: "child",
          model: { providerID: "minimax", id: "flash" },
        },
      },
    ]);
    calls.length = 0;

    // A request prepared before the switch still reached the primary; the
    // retry hook names it despite the session's healthy fallback selection.
    const retry = {
      sessionID: "child",
      agent: "scout",
      model: { providerID: "zai", id: "glm" },
      error: { type: "provider.rate-limit", status: 429, message },
      attempt: 2,
      decision: { retry: true, delay: 1000 },
    };
    await hooks.get("retry")?.(retry);

    expect(retry.decision).toEqual({ retry: true, delay: 1000 });
    expect(calls.filter((call) => call.method === "interrupt")).toEqual([]);
    expect(calls.filter((call) => call.method === "synthetic")).toEqual([]);
  } finally {
    cleanup?.();
  }
});

test("V2 child keeps a cooling parent pin and hands back only on the pin's own failure", async () => {
  const { session, calls, hooks } = v2Fixture();
  const cleanup = await setupV2Plugin({
    session,
    agent: {
      get: async () => ({ data: { model: { providerID: "zai", id: "glm" } } }),
    },
    options: { agents: { scout: { fallback_models: ["minimax/flash"] } } },
  });
  try {
    const error = { type: "provider.rate-limit", status: 429, message };
    // Another session's failure cools the pinned model.
    await hooks.get("retry")?.({
      sessionID: "first",
      agent: "scout",
      model: { providerID: "openai", id: "sol" },
      error,
      attempt: 1,
      decision: { retry: true, delay: 1000 },
    });
    calls.length = 0;

    await hooks.get("context")?.({
      sessionID: "child",
      agent: "scout",
      model: { providerID: "openai", id: "sol" },
    });
    expect(calls.filter((call) => call.method === "switchModel")).toEqual([]);

    await hooks.get("retry")?.({
      sessionID: "child",
      agent: "scout",
      model: { providerID: "openai", id: "sol" },
      error,
      attempt: 1,
      decision: { retry: true, delay: 1000 },
    });
    const notices = calls.filter((call) => call.method === "synthetic");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.args).toMatchObject({
      sessionID: "parent",
      metadata: { failedModel: "openai/sol" },
    });
    expect(calls.filter((call) => call.method === "interrupt")).toEqual([
      { method: "interrupt", args: { sessionID: "child", resume: false } },
    ]);
  } finally {
    cleanup?.();
  }
});

test("V2 child collapses repeated non-rate-limit failures without an event agent", async () => {
  const { session, calls, hooks } = v2Fixture();
  const cleanup = await setupV2Plugin({
    session,
    options: {
      agents: { scout: { fallback_models: ["a/one"] } },
    },
  });
  try {
    const event = {
      sessionID: "child",
      model: { providerID: "a", id: "one" },
      error: { type: "APIError", status: 500, message: "server error" },
      attempt: 1,
      decision: { retry: true, delay: 1000 },
    };
    await hooks.get("retry")?.(event);
    await hooks.get("retry")?.({ ...event, attempt: 2 });
    expect(calls.filter((call) => call.method === "synthetic")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "interrupt")).toHaveLength(1);
  } finally {
    cleanup?.();
  }
});

for (const nextAttempt of [2, 3]) {
  test(`V2 child hands back a rate-limited fallback once on terminal attempt ${nextAttempt}`, async () => {
    const { session, calls, hooks } = v2Fixture();
    const cleanup = await setupV2Plugin({
      session,
      options: {
        agents: {
          scout: {
            fallback_models: ["zai/glm", "minimax/flash", "other/three"],
          },
        },
      },
    });
    try {
      const error = { type: "provider.rate-limit", status: 429, message };
      await hooks.get("retry")?.({
        sessionID: "first",
        agent: "scout",
        model: { providerID: "zai", id: "glm" },
        error,
        attempt: 1,
        decision: { retry: true, delay: 1000 },
      });
      await hooks.get("context")?.({
        sessionID: "child",
        agent: "scout",
        model: { providerID: "zai", id: "glm" },
      });
      await hooks.get("retry")?.({
        sessionID: "child",
        agent: "scout",
        model: { providerID: "zai", id: "glm" },
        error,
        attempt: 2,
        decision: { retry: true, delay: 1000 },
      });
      calls.length = 0;
      const terminal = {
        sessionID: "child",
        agent: "scout",
        model: { providerID: "minimax", id: "flash" },
        error,
        attempt: nextAttempt,
        decision: { retry: false },
      };
      await hooks.get("retry")?.(terminal);
      await hooks.get("retry")?.(terminal);
      expect(calls.filter((call) => call.method === "interrupt")).toEqual([
        { method: "interrupt", args: { sessionID: "child", resume: false } },
      ]);
      const notices = calls.filter((call) => call.method === "synthetic");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.args).toMatchObject({
        sessionID: "parent",
        metadata: {
          failedModel: "minimax/flash",
          nextModel: "other/three",
        },
      });
      calls.length = 0;
      await hooks.get("context")?.({
        sessionID: "replacement",
        agent: "scout",
        model: { providerID: "minimax", id: "flash" },
      });
      expect(calls.filter((call) => call.method === "switchModel")).toEqual([
        {
          method: "switchModel",
          args: {
            sessionID: "replacement",
            model: { providerID: "other", id: "three" },
          },
        },
      ]);
    } finally {
      cleanup?.();
    }
  });
}

for (const failure of ["host veto", "switch rejected"] as const) {
  test(`V2 relaunch still hands back the child on ${failure}`, async () => {
    const { session, calls, hooks } = v2Fixture();
    if (failure === "switch rejected") {
      session.switchModel = async () => {
        throw new Error("switch rejected");
      };
    }
    const cleanup = await setupV2Plugin({
      session,
      options: {
        agents: { scout: { fallback_models: ["zai/glm", "minimax/flash"] } },
      },
    });
    try {
      const error = { type: "provider.rate-limit", status: 429, message };
      await hooks.get("retry")?.({
        sessionID: "first",
        agent: "scout",
        model: { providerID: "zai", id: "glm" },
        error,
        attempt: 1,
        decision: { retry: true, delay: 1000 },
      });
      await hooks.get("context")?.({
        sessionID: "child",
        agent: "scout",
        model: { providerID: "zai", id: "glm" },
      });
      calls.length = 0;
      const retry: {
        sessionID: string;
        agent: string;
        model: { providerID: string; id: string };
        error: typeof error;
        attempt: number;
        decision: { retry: boolean; delay?: number };
      } = {
        sessionID: "child",
        agent: "scout",
        model: { providerID: "zai", id: "glm" },
        error,
        attempt: 2,
        decision: { retry: failure !== "host veto", delay: 1000 },
      };
      await hooks.get("retry")?.(retry);
      expect(retry.decision).toEqual({ retry: false });
      expect(calls.filter((call) => call.method === "interrupt")).toEqual([
        { method: "interrupt", args: { sessionID: "child", resume: false } },
      ]);
    } finally {
      cleanup?.();
    }
  });
}

test("V2 host without synthetic still interrupts the child", async () => {
  const fixture = v2Fixture();
  const { synthetic: _synthetic, ...session } = fixture.session;
  void _synthetic;
  const cleanup = await setupV2Plugin({
    session,
    options: { agents: { scout: { fallback_models: ["a/one", "b/two"] } } },
  });
  try {
    await fixture.hooks.get("context")?.({
      sessionID: "child",
      agent: "scout",
      model: { providerID: "a", id: "one" },
    });
    await fixture.hooks.get("retry")?.({
      sessionID: "child",
      agent: "scout",
      model: { providerID: "a", id: "one" },
      error: { type: "APIError", status: 429, message },
      attempt: 1,
      decision: { retry: true, delay: 1000 },
    });
    expect(fixture.calls.filter((call) => call.method === "synthetic")).toEqual(
      [],
    );
    expect(fixture.calls.filter((call) => call.method === "interrupt")).toEqual(
      [{ method: "interrupt", args: { sessionID: "child", resume: false } }],
    );
  } finally {
    cleanup?.();
  }
});
