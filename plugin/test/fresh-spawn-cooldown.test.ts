import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createPluginContext,
  handleChatMessage,
} from "../src/plugin-internal.ts";
import { createLogger } from "../src/logging/logger.ts";
import type { ModelKey } from "../src/types.ts";
import { MockClient } from "./helpers/mock-client.ts";

const silentLogger = createLogger({ minLevel: "error", write: () => {} });
const AGENT = "adv-engineer";
const PRIMARY = "a/one" as ModelKey;
const FALLBACK = "b/two" as ModelKey;
const CHAIN: ModelKey[] = [PRIMARY, FALLBACK, "c/three"];

let dir: string;
let cooldownPath: string;
let originalCooldownPath: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "omr-fresh-spawn-"));
  cooldownPath = path.join(dir, "cooldown.json");
  originalCooldownPath = process.env.OPENCODE_MODEL_ROUTING_COOLDOWN;
  process.env.OPENCODE_MODEL_ROUTING_COOLDOWN = cooldownPath;
});

afterEach(() => {
  if (originalCooldownPath === undefined) {
    delete process.env.OPENCODE_MODEL_ROUTING_COOLDOWN;
  } else {
    process.env.OPENCODE_MODEL_ROUTING_COOLDOWN = originalCooldownPath;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function freshChildClient(sessionId: string) {
  return new MockClient({
    // Deliberately empty: first-hook production timing has no committed user
    // message, so this regression must never use messagesWithAgent(AGENT).
    messages: [],
    sessionInfo: { id: sessionId, parentID: "ses_parent", agent: AGENT },
  });
}

function primaryOutput() {
  return { message: { model: { providerID: "a", modelID: "one" } } };
}

async function routeFreshChild(
  ctx: ReturnType<typeof createPluginContext>,
  sessionId: string,
) {
  const client = freshChildClient(sessionId);
  const output = primaryOutput();
  await handleChatMessage(
    ctx,
    client,
    { sessionID: sessionId, agent: AGENT },
    output,
  );
  return { client, output };
}

describe("fresh sub-agent cooldown redirect through createPluginContext", () => {
  test("retains an off-ladder child pin in cooldown on repeated turns and restart", async () => {
    const sessionId = "ses_pinned_child";
    const client = freshChildClient(sessionId);
    const ctx = createPluginContext({ logger: silentLogger });
    ctx.chains.set(AGENT, CHAIN);
    ctx.primaryAgents.add(AGENT);
    await ctx.store.health.cooldown("p/pin" as ModelKey, 60_000, "unknown");

    for (const context of [
      ctx,
      ctx,
      createPluginContext({ logger: silentLogger }),
    ]) {
      context.chains.set(AGENT, CHAIN);
      context.primaryAgents.add(AGENT);
      const output = {
        message: { model: { providerID: "p", modelID: "pin" } },
      };
      await handleChatMessage(
        context,
        client,
        { sessionID: sessionId, agent: AGENT },
        output,
      );
      expect(output.message.model).toEqual({ providerID: "p", modelID: "pin" });
      expect(context.store.sessions.get(sessionId).currentModel).toBe("p/pin");
      expect(context.store.sessions.get(sessionId).originalModel).toBe("p/pin");
    }
  });

  test.each([
    {
      name: "in-ladder child",
      model: PRIMARY,
      primary: true,
      identity: "child",
      blocked: false,
      expected: FALLBACK,
    },
    {
      name: "child without configured primary",
      model: "p/pin" as ModelKey,
      primary: false,
      identity: "child",
      blocked: false,
      expected: PRIMARY,
    },
    {
      name: "unverifiable identity",
      model: "p/pin" as ModelKey,
      primary: true,
      identity: "error",
      blocked: false,
      expected: PRIMARY,
    },
    {
      name: "blocked child pin",
      model: "p/pin" as ModelKey,
      primary: true,
      identity: "child",
      blocked: true,
      expected: PRIMARY,
    },
  ])(
    "$name still redirects",
    async ({ model, primary, identity, blocked, expected }) => {
      const ctx = createPluginContext({ logger: silentLogger });
      ctx.chains.set(AGENT, CHAIN);
      if (primary) ctx.primaryAgents.add(AGENT);
      if (blocked) ctx.blocked.set(AGENT, new Set([model]));
      await ctx.store.health.cooldown(model, 60_000, "unknown");
      const sessionId = "ses_cooldown_child";
      const client =
        identity === "error"
          ? new MockClient({ getError: new Error("unavailable") })
          : freshChildClient(sessionId);
      const [providerID, modelID] = model.split("/");
      const output = {
        message: { model: { providerID: providerID!, modelID: modelID! } },
      };
      await handleChatMessage(
        ctx,
        client,
        { sessionID: sessionId, agent: AGENT },
        output,
      );
      expect(
        `${output.message.model.providerID}/${output.message.model.modelID}`,
      ).toBe(expected);
    },
  );

  test("session metadata alone redirects a cooled fresh child before dispatch", async () => {
    const ctx = createPluginContext({ logger: silentLogger });
    ctx.chains.set(AGENT, CHAIN);
    await ctx.store.health.cooldown(PRIMARY, 60_000, "quota_exhausted");
    const sessionId = "ses_fresh_session_metadata";
    const client = freshChildClient(sessionId);
    const output = primaryOutput();

    // Deliberately omit hook input.agent: session.get().agent is the
    // authoritative structural fallback for this first empty-history hook.
    await handleChatMessage(ctx, client, { sessionID: sessionId }, output);

    expect(output.message.model).toEqual({ providerID: "b", modelID: "two" });
    expect(client.callsTo("session.get")).toHaveLength(1);
    expect(client.callsTo("session.messages")).toHaveLength(0);
    expect(client.callsTo("session.prompt")).toHaveLength(0);
    ctx.ttft.clear(sessionId);
  });

  test("same-process active cooldown redirects before first provider dispatch", async () => {
    const ctx = createPluginContext({ logger: silentLogger });
    ctx.chains.set(AGENT, CHAIN);
    await ctx.store.health.cooldown(PRIMARY, 60_000, "quota_exhausted");

    const { client, output } = await routeFreshChild(
      ctx,
      "ses_fresh_same_process",
    );

    expect(output.message.model).toEqual({ providerID: "b", modelID: "two" });
    expect(client.callsTo("session.messages")).toHaveLength(0);
    expect(client.callsTo("session.prompt")).toHaveLength(0);
    expect(client.callsTo("session.abort")).toHaveLength(0);
    ctx.ttft.clear("ses_fresh_same_process");
  });

  test("fresh context reads persisted cooldown before first provider dispatch", async () => {
    const writer = createPluginContext({ logger: silentLogger });
    writer.chains.set(AGENT, CHAIN);
    await writer.store.health.cooldown(PRIMARY, 60_000, "quota_exhausted");
    expect(fs.existsSync(cooldownPath)).toBe(true);

    const reader = createPluginContext({ logger: silentLogger });
    reader.chains.set(AGENT, CHAIN);

    const { client, output } = await routeFreshChild(
      reader,
      "ses_fresh_readthrough",
    );

    expect(output.message.model).toEqual({ providerID: "b", modelID: "two" });
    expect(reader.store.health.isInCooldown(PRIMARY)).toBe(true);
    expect(client.callsTo("session.messages")).toHaveLength(0);
    expect(client.callsTo("session.prompt")).toHaveLength(0);
    reader.ttft.clear("ses_fresh_readthrough");
  });

  test("resumed-child-shaped first hook retains structural agent redirect", async () => {
    const ctx = createPluginContext({ logger: silentLogger });
    ctx.chains.set(AGENT, CHAIN);
    await ctx.store.health.cooldown(PRIMARY, 60_000, "quota_exhausted");

    const { client, output } = await routeFreshChild(ctx, "ses_task_id_resume");

    expect(output.message.model).toEqual({ providerID: "b", modelID: "two" });
    expect(client.callsTo("session.messages")).toHaveLength(0);
    ctx.ttft.clear("ses_task_id_resume");
  });
});
