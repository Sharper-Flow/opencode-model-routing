import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFallbackChains } from "../src/config/loader.ts";
import { createLogger } from "../src/logging/logger.ts";
import {
  applyLoadedChains,
  createPluginContext,
  createPluginHooks,
  handleChatMessage,
} from "../src/plugin-internal.ts";
import { applyLiveReturn, applyPreemptiveSkip } from "../src/preemptive.ts";
import { attemptFallback } from "../src/replay/orchestrator.ts";
import { resolveFallbackModel } from "../src/resolution/fallback-resolver.ts";
import { ModelHealthMap } from "../src/state/model-health.ts";
import { RoutingMarkerStore } from "../src/state/routing-marker-store.ts";
import { FallbackStore } from "../src/state/store.ts";
import { defaultConfig, type ModelKey } from "../src/types.ts";
import { MockClient } from "./helpers/mock-client.ts";

const sol: ModelKey = "openai/gpt-6.1-sol";
const opus: ModelKey = "anthropic/claude-opus-5-5";
const third: ModelKey = "other/third";
const logger = createLogger({ minLevel: "error", write: () => {} });
const options = { agents: { build: { fallback_models: [opus] } } };

describe("configured priority ladder", () => {
  for (const { name, primary, retained } of [
    { name: "configured", primary: sol, retained: true },
    { name: "already the fallback head", primary: opus, retained: true },
    { name: "absent", primary: undefined, retained: false },
    { name: "invalid", primary: "not-a-model", retained: false },
  ]) {
    test(`V1 ${name} primary controls fresh preference retention`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "omr-v1-primary-"));
      try {
        const routing = new RoutingMarkerStore(join(dir, "routing.json"));
        const intent = new RoutingMarkerStore(join(dir, "intent.json"));
        const ctx = createPluginContext({ logger });
        ctx.store = new FallbackStore(Date.now, undefined, routing, intent);
        applyLoadedChains(
          ctx,
          loadFallbackChains(
            { agent: { build: { model: primary } } },
            logger,
            options,
          ),
        );
        const selected = {
          message: { model: { providerID: "other", modelID: "third" } },
        };
        await handleChatMessage(
          ctx,
          new MockClient({ sessionInfo: { id: name } }),
          { sessionID: name, agent: "build" },
          selected,
        );
        expect(selected.message.model).toEqual({
          providerID: "other",
          modelID: "third",
        });
        await intent.flush();
        if (retained) {
          expect(intent.readMarker(name)).toMatchObject({
            served: third,
            original: third,
          });
        } else {
          expect(intent.readMarker(name)).toBeNull();
        }
        ctx.ttft.clear(name);
        await routing.flush();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("a fresh off-ladder pick returns after its own failure", async () => {
    let now = 1000;
    const ctx = createPluginContext({ logger });
    const dir = mkdtempSync(join(tmpdir(), "omr-fresh-pick-"));
    const routing = new RoutingMarkerStore(join(dir, "routing.json"));
    const intent = new RoutingMarkerStore(join(dir, "intent.json"));
    ctx.store = new FallbackStore(() => now, undefined, routing, intent);
    ctx.chains.set("build", [sol, opus]);
    ctx.primaryAgents.add("build");
    const client = new MockClient({ sessionInfo: { id: "reactive-pick" } });
    const input = { sessionID: "reactive-pick", agent: "build" };
    await handleChatMessage(ctx, client, input, {
      message: { model: { providerID: "other", modelID: "third" } },
    });
    const result = await attemptFallback({
      sessionId: "reactive-pick",
      reason: "unknown",
      failedModel: third,
      chain: [sol, opus],
      client,
      store: ctx.store,
      config: { ...defaultConfig, cooldownMs: 5000, dedupWindowMs: 0 },
      logger,
      replayTail: async () => {},
    });
    expect(result.fallbackModel).toBe(sol);
    now += 5001;
    const later = {
      message: { model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
    };
    await handleChatMessage(ctx, client, input, later);
    expect(later.message.model).toEqual({
      providerID: "other",
      modelID: "third",
    });
    ctx.ttft.clear("reactive-pick");
    await routing.flush();
    await intent.flush();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a fresh off-ladder pick returns after another session cools it", async () => {
    let now = 1000;
    const ctx = createPluginContext({ logger });
    const dir = mkdtempSync(join(tmpdir(), "omr-shared-pick-"));
    const routing = new RoutingMarkerStore(join(dir, "routing.json"));
    const intent = new RoutingMarkerStore(join(dir, "intent.json"));
    ctx.store = new FallbackStore(() => now, undefined, routing, intent);
    ctx.chains.set("build", [sol, opus]);
    ctx.primaryAgents.add("build");
    const client = new MockClient({ sessionInfo: { id: "live-off-ladder" } });
    const input = { sessionID: "live-off-ladder", agent: "build" };
    const picked = () => ({
      message: { model: { providerID: "other", modelID: "third" } },
    });
    await handleChatMessage(ctx, client, input, picked());
    await ctx.store.health.cooldown(third, 5000);
    const redirected = picked();
    await handleChatMessage(ctx, client, input, redirected);
    expect(redirected.message.model).toEqual({
      providerID: "openai",
      modelID: "gpt-6.1-sol",
    });
    now += 5001;
    const later = {
      message: { model: { ...redirected.message.model } },
    };
    await handleChatMessage(ctx, client, input, later);
    expect(later.message.model).toEqual({
      providerID: "other",
      modelID: "third",
    });
    ctx.ttft.clear("live-off-ladder");
    await routing.flush();
    await intent.flush();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a cooled manual pick is recorded before redirect", async () => {
    const store = new FallbackStore();
    const state = store.sessions.get("deferred");
    state.currentModel = sol;
    state.originalModel = sol;
    await store.health.cooldown(opus, 5000);
    const output = {
      message: {
        model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
      },
    };
    const events: string[] = [];
    const observed = createLogger({
      minLevel: "info",
      write: (line) => events.push(line),
    });
    applyPreemptiveSkip(
      { sessionId: "deferred", agentName: "build", output },
      store,
      new Map([["build", [sol, opus]]]),
      defaultConfig,
      observed,
    );
    expect(state.intendedModel).toBe(opus);
    expect(state.originalModel).toBe(opus);
    expect(output.message.model.providerID).toBe("openai");
    expect(events.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        event: "manual_model_change.deferred_by_cooldown",
        sessionId: "deferred",
        agent: "build",
        model: opus,
      }),
    );
  });

  test("cooled arrivals do not record intent for fresh, repeated, locked, blocked or exhausted routing", async () => {
    for (const kind of [
      "fresh",
      "repeated",
      "locked",
      "blocked",
      "exhausted",
    ]) {
      const store = new FallbackStore();
      const state = store.sessions.get(kind);
      if (kind !== "fresh") state.currentModel = sol;
      if (kind === "repeated") state.intendedModel = opus;
      if (kind === "locked") store.acquireLock(kind);
      await store.health.cooldown(opus, 5000);
      if (kind === "exhausted") await store.health.cooldown(sol, 5000);
      const events: string[] = [];
      const observed = createLogger({
        minLevel: "info",
        write: (line) => events.push(line),
      });
      const output = {
        message: {
          model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
        },
      };
      applyPreemptiveSkip(
        { sessionId: kind, agentName: "build", output },
        store,
        new Map([["build", [sol, opus]]]),
        defaultConfig,
        observed,
        kind === "blocked" ? new Map([["build", new Set([opus])]]) : undefined,
      );
      expect(state.intendedModel).toBe(kind === "repeated" ? opus : null);
      expect(state.originalModel).toBeNull();
      expect(events.join("\n")).not.toContain(
        "manual_model_change.deferred_by_cooldown",
      );
    }
  });

  test("live return respects cooldown, blocklist, family and in-flight vetoes", async () => {
    let now = 1000;
    const store = new FallbackStore(() => now);
    const state = store.sessions.get("guards");
    state.currentModel = sol;
    state.intendedModel = opus;
    const output = {
      message: { model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
    };
    const input = { sessionId: "guards", agentName: "build", output };
    await store.health.cooldown(opus, 5000);
    expect(applyLiveReturn(input, store, logger)).toBe(false);
    now += 5001;
    expect(
      applyLiveReturn(
        input,
        store,
        logger,
        new Map([["build", new Set([opus])]]),
      ),
    ).toBe(false);
    expect(
      applyLiveReturn(input, store, logger, undefined, (key) => key === opus),
    ).toBe(false);
    expect(
      applyLiveReturn(
        {
          ...input,
          snapshot: {
            schema: "opencode-claude-max/availability@1",
            version: 1,
            generated_at: new Date().toISOString(),
            state: "unavailable",
            accounts: { configured: 1, enabled: 1, usable: 0 },
            retry_at: 12345,
            marker: "CLAUDE_MAX_UNAVAILABLE",
          },
        },
        store,
        logger,
      ),
    ).toBe(false);
    store.acquireLock("guards");
    expect(applyLiveReturn(input, store, logger)).toBe(false);
    store.releaseLock("guards");
    const events: string[] = [];
    const observed = createLogger({
      minLevel: "info",
      write: (line) => events.push(line),
    });
    expect(applyLiveReturn(input, store, observed)).toBe(true);
    expect(output.message.model).toEqual({
      providerID: "anthropic",
      modelID: "claude-opus-5-5",
    });
    expect(events.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        event: "fallback.recovered",
        sessionId: "guards",
        agent: "build",
        from: sol,
        to: opus,
        via: "live",
      }),
    );
  });

  test("a deferred manual pick returns on a later live turn", async () => {
    let now = 1000;
    const ctx = createPluginContext({ logger });
    ctx.store = new FallbackStore(() => now);
    ctx.chains.set("build", [sol, opus]);
    const client = new MockClient();
    const input = { sessionID: "live", agent: "build" };
    await handleChatMessage(ctx, client, input, {
      message: { model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
    });
    await ctx.store.health.cooldown(opus, 5000);
    await handleChatMessage(ctx, client, input, {
      message: {
        model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
      },
    });
    now += 5001;
    const resumed = {
      message: { model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
    };
    await handleChatMessage(ctx, client, input, resumed);
    expect(resumed.message.model).toEqual({
      providerID: "anthropic",
      modelID: "claude-opus-5-5",
    });
    ctx.ttft.clear("live");
  });

  test("a repeat of the last served model after a rejected switch is not a pick", async () => {
    for (const cooled of [true, false]) {
      let now = 1000;
      const ctx = createPluginContext({ logger });
      ctx.store = new FallbackStore(() => now);
      ctx.chains.set("build", [sol, opus]);
      const client = new MockClient();
      const input = { sessionID: "rejected", agent: "build" };
      const primary = () => ({
        message: { model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
      });
      let rejectSwitch = true;
      const applyRedirect = async () => {
        if (rejectSwitch) throw new Error("switch rejected");
      };
      await handleChatMessage(ctx, client, input, primary(), applyRedirect);
      await ctx.store.health.cooldown(sol, 5000);
      await handleChatMessage(ctx, client, input, primary(), applyRedirect);
      if (!cooled) now += 5001;
      rejectSwitch = false;
      await handleChatMessage(ctx, client, input, primary(), applyRedirect);
      expect(ctx.store.sessions.get("rejected").intendedModel).toBeNull();
      if (!cooled) {
        await attemptFallback({
          sessionId: "rejected",
          reason: "rate_limit",
          chain: [sol, opus],
          client,
          store: ctx.store,
          config: defaultConfig,
          logger,
          replayTail: async () => {},
        });
      }
      now += 3_600_000;
      const later = {
        message: {
          model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
        },
      };
      await handleChatMessage(ctx, client, input, later, applyRedirect);
      expect(later.message.model).toEqual({
        providerID: "anthropic",
        modelID: "claude-opus-5-5",
      });
      ctx.ttft.clear("rejected");
    }
  });

  test("an out-of-chain pick returns live unless a healthy manual pick supersedes it", async () => {
    for (const supersede of [false, true]) {
      const ctx = createPluginContext({ logger });
      ctx.store = new FallbackStore();
      ctx.chains.set("build", [sol, opus]);
      const client = new MockClient();
      const input = { sessionID: "outside", agent: "build" };
      await handleChatMessage(ctx, client, input, {
        message: { model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
      });
      await ctx.store.health.cooldown(third, 60_000);
      await handleChatMessage(ctx, client, input, {
        message: { model: { providerID: "other", modelID: "third" } },
      });
      if (supersede) {
        await handleChatMessage(ctx, client, input, {
          message: {
            model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
          },
        });
      }
      ctx.store.health.set(third, { state: "healthy", cooldownUntil: 0 });
      const later = {
        message: {
          model: supersede
            ? { providerID: "anthropic", modelID: "claude-opus-5-5" }
            : { providerID: "openai", modelID: "gpt-6.1-sol" },
        },
      };
      await handleChatMessage(ctx, client, input, later);
      expect(later.message.model).toEqual(
        supersede
          ? { providerID: "anthropic", modelID: "claude-opus-5-5" }
          : { providerID: "other", modelID: "third" },
      );
      ctx.ttft.clear("outside");
    }
  });
  test("loads the primary before fallbacks without requiring it in options", () => {
    const { chains } = loadFallbackChains(
      { agent: { build: { model: sol } } },
      logger,
      options,
    );
    expect(chains.get("build")).toEqual([sol, opus]);
  });

  test("deduplicates the primary and keeps the eight-fallback allowance", () => {
    const fallbacks = Array.from(
      { length: 8 },
      (_, i): ModelKey => `other/model-${i}`,
    );
    expect(
      loadFallbackChains({ agent: { build: { model: sol } } }, logger, {
        agents: { build: { fallback_models: fallbacks } },
      }).chains.get("build"),
    ).toEqual([sol, ...fallbacks]);
    expect(
      loadFallbackChains({ agent: { build: { model: sol } } }, logger, {
        agents: { build: { fallback_models: [opus, sol, opus] } },
      }).chains.get("build"),
    ).toEqual([sol, opus]);
  });

  test("includes primary with both legacy chain sources", () => {
    for (const source of [
      { options: { fallback_models: [opus] } },
      { fallback_models: [opus] },
    ]) {
      expect(
        loadFallbackChains({
          agent: { build: { model: sol, ...source } },
        }).chains.get("build"),
      ).toEqual([sol, opus]);
    }
  });

  test("does not enable routing for primary-only or empty fallback agents", () => {
    expect(
      loadFallbackChains({ agent: { build: { model: sol } } }).chains.size,
    ).toBe(0);
    expect(
      loadFallbackChains({ agent: { build: { model: sol } } }, logger, {
        agents: { build: { fallback_models: [] } },
      }).chains.size,
    ).toBe(0);
  });

  test("ignores malformed configured models", () => {
    for (const model of [null, 12, {}, "invalid", "a/../b"]) {
      expect(
        loadFallbackChains(
          { agent: { build: { model } } },
          logger,
          options,
        ).chains.get("build"),
      ).toEqual([opus]);
    }
  });

  test("V1 hooks recover a manual last rung and refresh the primary on config reload", async () => {
    const client = new MockClient({
      messages: [
        {
          info: { id: "u1", role: "user", agent: "build" },
          parts: [{ type: "text", text: "continue" }],
        },
      ],
    });
    const hooks = await createPluginHooks(
      { client },
      { ...options, abortWaitMs: 0 },
    );
    await hooks.config?.({ agent: { build: { model: sol } } });
    const output = {
      message: {
        model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
      },
    };
    await hooks["chat.message"]?.({ sessionID: "v1", agent: "build" }, output);
    expect(output.message.model.providerID).toBe("anthropic");
    await hooks.event?.({
      event: {
        type: "message.updated",
        properties: {
          info: {
            id: "a1",
            role: "assistant",
            sessionID: "v1",
            agent: "build",
            providerID: "anthropic",
            modelID: "claude-opus-5-5",
            error: {
              name: "APIError",
              data: { statusCode: 500, message: "upstream failed" },
            },
          },
        },
      },
    });
    expect(client.callsTo("session.prompt")).toHaveLength(1);
    expect(client.callsTo("session.prompt")[0]?.args).toMatchObject({
      body: { model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
    });
    await hooks.config?.({ agent: { build: { model: third } } });
    await hooks["chat.message"]?.(
      { sessionID: "v1-reload", agent: "build" },
      output,
    );
    expect(output.message.model).toEqual({
      providerID: "other",
      modelID: "third",
    });
  });

  test("lower and off-ladder failures pick the highest eligible rung", () => {
    const health = new ModelHealthMap();
    for (const failed of [opus, third, "manual/other" as ModelKey]) {
      expect(
        resolveFallbackModel(failed, [sol, opus, third], 0, health, 3),
      ).toBe(sol);
    }
  });

  test("excludes the failed key even with zero cooldown or duplicate entries", () => {
    expect(
      resolveFallbackModel(opus, [opus, opus], 0, new ModelHealthMap(), 3),
    ).toBeNull();
  });

  test("all eligibility vetoes apply to higher rungs; depth still terminates", () => {
    const health = new ModelHealthMap(() => 1000);
    const ladder = [sol, third, opus];
    expect(
      resolveFallbackModel(opus, ladder, 0, health, 3, new Set([sol])),
    ).toBe(third);
    expect(
      resolveFallbackModel(
        opus,
        ladder,
        0,
        health,
        3,
        undefined,
        (m) => m === sol,
      ),
    ).toBe(third);
    expect(
      resolveFallbackModel(
        opus,
        ladder,
        0,
        health,
        3,
        undefined,
        undefined,
        (m) => m === sol,
      ),
    ).toBe(third);
    health.cooldown(sol, 5000);
    health.cooldown(third, 5000);
    expect(resolveFallbackModel(opus, ladder, 0, health, 3)).toBeNull();
    expect(resolveFallbackModel(opus, [sol, opus], 3, health, 3)).toBeNull();
  });

  test("preemptive handling preserves healthy manual selection and skips cooled last rung", async () => {
    const store = new FallbackStore();
    const chains = new Map<string, ModelKey[]>([["build", [sol, opus]]]);
    const output = {
      message: {
        model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
      },
    };
    const input = { sessionId: "priority", agentName: "build", output };
    applyPreemptiveSkip(input, store, chains, defaultConfig, logger);
    expect(output.message.model.providerID).toBe("anthropic");
    await store.health.cooldown(opus, 5000);
    applyPreemptiveSkip(input, store, chains, defaultConfig, logger);
    expect(output.message.model).toEqual({
      providerID: "openai",
      modelID: "gpt-6.1-sol",
    });
  });

  test("recovery cools the served failure and selects primary, then stops without oscillation", async () => {
    const store = new FallbackStore();
    const state = store.sessions.get("priority");
    state.currentModel = opus;
    state.lastServedModel = opus;
    const client = new MockClient();
    const switched: ModelKey[] = [];
    const args = {
      sessionId: "priority",
      reason: "quota_exhausted" as const,
      chain: [sol, opus],
      client,
      store,
      config: { ...defaultConfig, dedupWindowMs: 0 },
      logger,
      replayTail: async ({ next }: { next: ModelKey }) => {
        expect(store.health.isInCooldown(opus)).toBe(true);
        switched.push(next);
      },
    };
    expect(
      (await attemptFallback({ ...args, failedModel: opus })).fallbackModel,
    ).toBe(sol);
    expect(store.health.isInCooldown(sol)).toBe(false);
    expect((await attemptFallback({ ...args, failedModel: sol })).error).toBe(
      "exhausted",
    );
    expect(switched).toEqual([sol]);
  });

  test("recovery excludes attributed failure instead of bookkeeping-advanced current", async () => {
    const store = new FallbackStore();
    const state = store.sessions.get("attribution");
    state.currentModel = sol;
    state.lastServedModel = opus;
    const result = await attemptFallback({
      sessionId: "attribution",
      reason: "unknown",
      chain: [sol, opus, third],
      client: new MockClient(),
      store,
      config: { ...defaultConfig, cooldownMs: 0 },
      logger,
      failedModel: opus,
      replayTail: async () => {},
    });
    expect(result.fallbackModel).toBe(sol);
  });
});
