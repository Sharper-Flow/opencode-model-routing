# Model Preferences Routing

## Purpose

Define how `omr` resolves and applies model preferences for OpenCode targets.

## Config

Preferences are stored in `omr-preferences.json`:

```json
{
  "target_models": {
    "general": "anthropic/claude-haiku-4"
  },
  "cleared_models": {
    "scout": true
  },
  "adv_providers": {
    "adv-claude": {
      "enabled": true,
      "model": "anthropic/claude-sonnet-4-20250514"
    }
  }
}
```

- `target_models` — maps each target (agent or sub-agent) directly to a model ID.
- `cleared_models` — tracks targets whose model was explicitly cleared by the user.
- `adv_providers` — provider ADV variant configuration. Only `adv-claude`, `adv-gpt`, `adv-glm`, and `adv-kimi` are valid keys.

Fallback chains are applied to OMR plugin options, not to
`agent.<name>.options`. The runtime shape is:

```jsonc
{
  "plugin": [
    [
      "/home/you/.local/share/opencode-model-routing/plugin",
      {
        "agents": {
          "general": {
            "fallback_models": ["anthropic/claude-sonnet-4-5"]
          }
        }
      }
    ]
  ]
}
```

### V2 native plugins target

OpenCode 2 reads the same V1 tuple in memory and normalizes it, and carries a
native `plugins` array of `{package, options}` objects:

```jsonc
{
  "plugins": [
    {
      "package": "/home/you/.local/share/opencode-model-routing/plugin",
      "options": {
        "agents": {
          "general": {
            "fallback_models": ["anthropic/claude-sonnet-4-5"],
            "blocked_models": ["openai/gpt-5-mini"]
          }
        }
      }
    }
  ]
}
```

`omr` keeps an existing OMR registration as the write target:

- An existing native V2 OMR entry is updated in place as a V2 object (a bare
  string entry is upgraded to the object form first).
- An existing V1 OMR tuple retains its package path and all agent options,
  even when an unrelated native V2 `plugins` array also exists.
- A first install into a native V2 `plugins` array appends an OMR object entry.
- Any other config keeps the V1 tuple target: it loads under OpenCode 1 and
  is normalized by OpenCode 2, so the tuple remains the cross-runtime safe
  default.
- Unrelated `plugins`/`plugin` entries, unrelated fields inside the OMR
  entry, and all non-plugin config fields are preserved on every write.

Agent sections follow the same rule: an agent is written where it is already
defined — the V2 native `agents` object or the V1 `agent` key — and an absent
agent is written to the section the config already uses. `omr` discovers,
reads, and reorders agents under both section keys.

Legacy `agent.<name>.options.fallback_models` is read for migration and removed
on the next write. OMR never writes new fallback metadata into `agent.options`
because OpenCode forwards that object as provider/model request options.

Main agents/overlays `build`, `adv`, and `plan` are intentionally excluded from direct mapping. They should follow current session model instead of getting pinned in `opencode.json`.

If stale `build`, `adv`, or `plan` entries already exist in `omr-preferences.json`, `omr` removes them automatically on load/save.

## Resolution

When applying preferences, each target resolves as:

1. If `cleared_models[target]` is true, **delete** the `model` key from `opencode.json` (other fields preserved).
2. If `target_models[target]` is non-empty, write that model to `opencode.json` (V1 `agent.<target>.model`, V2 native `agents.<target>.model`; string form). Under V2 the override's reach follows the official agents contract: a subagent uses its configured model, while a primary agent's session keeps its selected model — selecting a primary agent does not change it.
3. If `target_fallbacks[target]` is non-empty, write it to the existing OMR plugin options (V1 tuple or V2 object), or create an entry for a first install. Remove any legacy `agent.<target>.options.fallback_models`.
4. If `target_fallbacks[target]` is empty and an existing fallback chain exists, remove both plugin-owned and legacy fallback fields.
5. For `adv_providers`, write the agent toggle `!enabled`, addressing the agent where the config defines it: V1 `agent.adv-{provider}.disable`, or the V2 native `agents.adv-{provider}.disabled` (the V2 agents contract spells the toggle `disabled`; `disable` is the legacy V1 field). Write `adv-{provider}.model` in the same section if non-empty.
6. Else leave target unchanged.

## OpenCode Runtime Contracts

One package entrypoint supports both runtimes. OpenCode 1 (1.18.29+) decodes
the default export as `{id, server}` and calls `server()`; OpenCode 2 decodes
it as `{id, setup}` and ignores `server()`. Both halves share one routing
policy (chains, cooldowns, failure dedup, chain resolution, replay
orchestration); only the integration boundary differs.

For agents with nonempty fallback lists, the configured primary and ordered
fallbacks form one deduplicated priority ladder. After cooling the attributed
failed model, recovery selects the highest eligible rung and excludes that
failed model. Preemptive routing uses the same eligibility policy, while healthy
manual selections and empty fallback lists remain unchanged. A manual pick in
cooldown is recorded as the intended model and deferred until admissible.
In a child session whose agent has a configured primary, a model off the
ladder is the parent's pin: cooldown does not redirect it, while the blocklist,
family veto, and availability preflight still apply. A failure of the pin
follows the normal child handoff path only while the child is still on the pin.

A fallback-served turn persists the fallback model on the session's last user
message, and the OpenCode TUI re-imports that message's model whenever the
session is resumed — so a restarted process receives the fallback rung as the
selection with no in-memory state left to recognize it. The plugin counters
this with a persisted per-session routing marker
(`~/.local/share/opencode-model-routing/session-routing.json`; `{served,
original}` per session under the cooldown file's protocol: owner-only,
fail-open, TTL-pruned, cooperatively locked atomic writes):

- Every routed turn records `served` = the model its dispatch persists on the
  user message, and `original` = the session's pre-fallback model (`=== served`
  on ordinary turns, which is what keeps a deliberate user selection safe).
  A successful fallback commit (replay tail or re-prompt) records the fallback
  rung as `served` and the pre-fallback model as `original`. `session.deleted`
  clears the marker.
- On the first message a restarted process sees for a session, when the
  arriving model equals the marker's `served` and differs from an `original`
  that is still a rung of the agent's chain, the resume return serves that turn
  on the `original` instead, shares the common admission predicate (cooldown,
  blocklist, availability veto, family veto), resets the fallback bookkeeping,
  and logs one `fallback.recovered` event. Under V2 the returned model reaches
  the host through the same `switchModel` apply as every redirect.
- While the original is cooling, blocked, vetoed, or no longer on the chain,
  the arriving selection stands and the marker keeps naming the original, so a
  later resume can still return. A mismatched marker (deliberate selection,
  `--model` launch honored by the host) also stands.
- A separate `~/.local/share/opencode-model-routing/session-intent.json` uses
  the same protocol and stores `{served, original}` for sessions with a manual
  intended model. The intent stays out of the routing marker because plugin
  processes reject a marker file with unknown keys. A fresh session state
  seeds the intent only when `served` matches the arrival and clears a
  mismatched entry, so a selection made across restart stands.
  The first subsequent turn on the session's current model returns to that
  intent once cooldown, blocklist, availability and family vetoes permit it.
  A new healthy selection supersedes it. The resume return keeps its chain
  guard; a manual pick outside the chain returns through the live path,
  including on or after restart. Under OpenCode 2, `switchModel` applies the
  return to requests after the hook, as with every redirect.
- On a root session's first observed turn, an off-ladder host model becomes
  the retained preference when neither a routing marker nor an intent exists.
  This does not establish who selected the model. If retained state expired
  or cannot be read and the ladder changed, the plugin retains the current
  host model rather than guessing an older selection. An existing routing
  marker, including an equal legacy marker, is not evidence for this rule.
  Child sessions and sessions whose identity or configured primary cannot be
  verified do not use it. The initial model is not retained when blocked,
  rejected by a family veto, or redirected by provider-availability preflight.
  Cooldown, blocklist, availability and family routing still apply.

The TypeScript runtime targets the OpenCode plugin server API, which passes a
main `@opencode-ai/sdk` client in `PluginInput.client`.

- `session.messages({ path: { id } })` returns `{ info: Message, parts: Part[] }[]`.
- `session.prompt({ path: { id }, body })` and `session.abort({ path: { id } })` use the documented main SDK request envelope.
- V1 recovery aborts, waits, and appends a recovery prompt that repeats the
  last user message's parts, prefixed by the context summary when
  `preserveContext` is on. It must not call
  `session.revert`: snapshot rollback restores working files without restoring
  git HEAD, the index, or external effects. Committed and uncommitted work must
  survive recovery. The failed turn remains visible in conversation history;
  the replacement model must verify current state before continuing.
- Streaming token arrival is `message.part.updated`; the session id is read from `event.properties.part.sessionID`.
- `chat.params.output.options.fallback_models` is deleted before OpenCode calls provider-specific option transforms.

Under OpenCode 2 the plugin context replaces the client argument:

- Fallback lists load once from `ctx.options` (the native plugins object options).
  The legacy `agent.<name>.options` migration scan has no config hook to read
  under V2, so options are the only V2 fallback-list source. The configured
  primary is read through `ctx.agent.get` at context/retry boundaries, after
  host activation has applied agent configuration.
- `ctx.session.hook("context")` replaces `chat.message`: turn-guard clear,
  TTFT arm, availability preflight, and preemptive skip run unchanged. The
  context hook's model is readonly, so a preemptive redirect is applied to
  subsequent requests with `ctx.session.switchModel`.
- `ctx.session.hook("retry")` is the single classified failure entrance,
  replacing the `session.error` / `session.status` / `message.updated` event
  paths. When recovery advances the ladder, OMR approves one host retry at
  250 ms. The host re-drives the agent loop on the switched model in the
  same session and delivers the child's normal report to the parent.
  A confirmed child with a ladder can recover even if Claude becomes
  unavailable mid-request: the availability veto excludes Claude from the
  selection. The root exhaustion guard is unchanged.
  A late error cools the previous model, not the selected fallback. If the
  selected fallback is still admissible, OMR keeps it and preserves an
  approved host delay. OMR overrides a host veto for one attempt number per
  left-behind model. An overlapping request with the same model and attempt
  can retry on the selected fallback without extending the old model's
  cooldown, advancing the ladder, or handing the child back. If the
  selected fallback is no longer admissible, a distinct failure can move
  the child to the next eligible rung or hand it back at exhaustion.
  A child's retry signals deduplicate by model and attempt. OMR clears that
  record, the veto overrides, and the handback flag on a new execution or
  conversation context. A failure from the newly selected fallback can
  advance within the session-wide dedup window. A root session's retry
  signals deduplicate by model and category, and by model and error
  fingerprint. A failure on the model OMR just selected for the root can also
  advance within that window; a failure on any other model cannot. V1 dedup
  is not scoped by model.
  A child also hands back when a parent pin it is still using fails or a
  first-token timeout ends the turn. The V2 retry hook vetoes host retries
  after handback.
  Content refusals and statusless transport failures whose message names no
  classified model error are not model-health signals. They write no
  cooldown, move no session, and leave OpenCode's retry decision standing.
- `ctx.event.subscribe` resets child retry state on `session.execution.started`
  so compaction can recover before a conversation context hook runs. It maps
  V2 `session.text.delta`, `session.reasoning.delta`,
  `session.tool.input.started`, `session.tool.called`, and
  `session.step.first-token` to TTFT clear and handles
  cleanup (`session.deleted`). V2 events are not fed into the failure
  pipeline — a second entrance would bypass failure dedup and duplicate
  replay.
- The replay tail advances once via `ctx.session.switchModel(next)` and never
  interrupts on the classified-failure entrance: verified against
  opencode v2.0.14, `interrupt({resume: true})` does not re-drive a settled
  turn, and the approved host retry re-drives the loop (re-verified live @
  v2.3.2, 2026-11-21). V2 has no revert, and re-prompting would duplicate
  the user turn, so the V1 abort → wait → prompt sequence never runs under
  V2.
  `interrupt({resume: false})` is used only to abort a subagent child for its
  terminal handoff. Before interrupting, OMR enqueues a synthetic notice without
  waking the parent when its identity and the synthetic method are available.
  A native Task result can wake the parent. The notice identifies OMR's
  cancellation request, the child and agent, cause, failed model, positive
  shared cooldown when applicable, and the fallback candidate selected by this
  handoff, if any. A fresh launch can route differently; a later native
  cancelled result is not guaranteed. The parent receives
  the notice as user-role input, so a provider failure's cause is its
  classified category only; provider error text never crosses into the parent.
  A rejected notice is logged and never blocks the interrupt. On OpenCode 1.x, OMR uses the SDK
  client as-is; if `session.synthetic` is absent it posts no notice and still
  aborts the child.
- A TTFT timeout is the one entrance whose failed request stays IN FLIGHT —
  the retry hook never fires for a hang. There the tail also issues
  `interrupt({resume: true})` after the switch: the stalled request is
  aborted and the hung turn ends instead of pinning the session forever,
  leaving the session anchored on the healthy rung for the next turn. A tail
  rejection (switch or interrupt) leaves the fallback bookkeeping unadvanced,
  so a recovery that did not happen is never reported as success. Verified
  against opencode v2.0.14 (2026-09-22 stall fixture), re-verified live @
  v2.3.2 (2026-11-21): the host still does not re-drive the aborted turn
  in-run, and completing it would require re-prompting (rejected — it
  duplicates the user turn), so in-run TTFT turn completion remains an
  upstream limitation. @ v2.3.2 the stalled `opencode run` exits 1 with
  `Session interrupted: user` and empty output.
  One timeout cools the model only for the session that saw it. A second
  session timing out on the same model within 30 seconds, in the same plugin
  instance, publishes the shared cooldown.

### V2 package loading contract

OpenCode 2 resolves a directory-form plugin entry through `<dir>/server` or
`<dir>/index` (Bun `resolveSync`) and does not consult package.json
`exports` for that shape, so the package ships a root `index.js` re-exporting
`dist/index.js` — without it, a directory entry naming the package is
silently skipped. The package also declares `@opencode/plugin` as a
dependency (the published-plugin requirement); the runtime bundle never
imports it, but the V2 loader must resolve it from the installed package
tree. These contracts are pinned by `plugin/test/v2-installed-package.test.ts`
and verified live by `scripts/e2e-v2-runtime.sh` (directory-form loading
re-verified @ v2.3.2, 2026-11-21).

For unmapped main agents/overlays (`build`, `adv`, `plan`), applying preferences always removes any direct `model` override from `opencode.json`.

Provider ADV variants (`adv-claude`, `adv-gpt`, `adv-glm`, `adv-kimi`) are whitelisted as mappable despite their `adv-` prefix. The canonical `adv` agent remains unmapped.

Only targets that already exist in `opencode.json` are written to. Assigning a new model to a previously cleared target removes it from `cleared_models`.

## TUI Sections

The TUI groups targets into three sections:

- **Agents** — visible, user-facing agents
- **Sub-agents** — agents with `mode: subagent` or `hidden: true` (e.g. plugin sub-agents like `adv-researcher`). Not shown in OpenCode's Tab-cycle in the same way as primary agents, but configurable here.
- **ADV Provider Agents** — provider-specific ADV variants (`adv-claude`, `adv-gpt`, `adv-glm`, `adv-kimi`). Generated globally by ADV sync. Each shows enabled/disabled status and optional model.

`build`, `adv`, and `plan` do not appear in these configurable sections.

Sub-agent mappings are sticky overrides. They do not automatically follow a main-agent model change. Clearing a sub-agent mapping returns it to inherited/default OpenCode routing.

## TUI Controls

- `enter` / `m` — pick a model for the selected agent
- `d` — clear model assignment
- `D` — clear all sub-agent overrides
- `e` — toggle enable/disable for selected ADV Provider Agent
- `a` — apply all preferences to `opencode.json`
- `/` — filter the list
- `q` — quit
