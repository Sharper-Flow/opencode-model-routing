# opencode-model-routing

Model routing for [OpenCode](https://opencode.ai): give every agent a primary
model plus an ordered fallback chain, and keep sessions alive when a provider
fails.

The repository ships two artifacts that share one schema contract:

- **`omr`** — a Go TUI for authoring OpenCode routing stacks: a primary model
  plus an ordered fallback chain per OpenCode target (agent, sub-agent, or
  provider ADV variant).
- **`plugin/`** — a TypeScript OpenCode plugin that reads that config at
  runtime and selects the highest eligible model on errors, 429/quota
  exhaustion, or a conservative time-to-first-token timeout. It also
  preemptively skips models that are cooling down or explicitly blocked.

Both halves reference the field names `fallback_models` and `blocked_models`
verbatim; `make lint` runs `schema-contract-check.sh`, which fails if either
side drifts.

## What the plugin does

Once enabled, the plugin sits in the request path and acts on three triggers:

| Trigger                                                              | Action                                                                                          |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Session error (rate limit, server error, auth, quota, unknown model) | Select the highest eligible ladder entry and replay the turn.                                  |
| No first token within the TTFT window (default 60 s)                 | Abort the stuck request and select the highest eligible ladder entry.                           |
| Model currently cooling down or blocked                              | Preemptively redirect to the first healthy, non-blocked chain entry before the request is sent. |

Recovery details:

- **Claude account threshold**: an agent may set the strict boolean
  `fallback_on_claude_degraded: true` in its OMR plugin options alongside
  `fallback_models`. A fresh, validated Claude Max V1 snapshot in `degraded`
  state then excludes the `anthropic` provider for that agent's routing scans.
  Omitted or false leaves existing routing unchanged. An available snapshot
  with one usable account out of one enabled account does not trigger it.
  The policy does not create a shared cooldown or suppress other agents' replay.
  The producer's unavailable-account state includes 401, 403 and 429 responses;
  the snapshot is not quota-specific telemetry. Missing, stale or invalid
  snapshots do not trigger the policy. If no eligible fallback exists, the
  existing fail-soft behavior applies.

  On OpenCode 1.18.35, preemptive routing happens on the next user message,
  not on every model request. The provider plugin may silently try the remaining
  account within the current turn; this option does not guarantee an immediate
  in-flight switch. Recovery and resume behavior otherwise remain unchanged.

- **Repository effects survive recovery**: V1 aborts the failed request and
  appends a recovery prompt without calling `session.revert`. Snapshot rollback
  changes working files but not git HEAD, the index, or external effects.
  The failed turn's messages remain visible, including attempted tool calls;
  the replacement model must verify current state before continuing.
- **Priority ladder**: for agents with a nonempty fallback list, the configured
  primary followed by ordered fallbacks forms one deduplicated ladder. Recovery
  cools the failed model before scanning from the top and excludes it explicitly.
  A healthy manual selection stays unchanged. A manual pick in cooldown is
  deferred and recorded as the intended model; the first later turn after it
  becomes admissible returns to it. Empty fallback lists do not enable routing.
- **Context preservation** (default on): work the failing model already
  completed mid-turn is summarised and prepended to the re-prompt, so the next
  model continues instead of restarting from the bare user message.
- **Provider-reported cooldowns**: for quota-exhaustion and rate-limit
  failures the plugin cools the model until the provider's reported reset
  boundary when a fresh one is available (`~/.cache/opencode/quota-provider-state`,
  refreshed once per classified failure — never on routing). The per-category
  constants (10 min quota, 30 min auth/rate-limit, 5 min default) remain the
  fallback whenever no fresh boundary exists. Cooldowns are shared across
  processes through a cooldown file, so a fresh OpenCode session does not
  immediately re-probe a dead model.
- **First-token timeouts**: one timeout cools the model only in the session
  that timed out. If two distinct sessions in the same plugin instance (one
  OpenCode process and project directory) time out on the same model within
  30 seconds, the plugin publishes a shared cooldown. An isolated timeout is
  not written to the cooldown file, so `omr-cooldown` cannot list or clear it.
- **Sub-agent aware**: on OpenCode 2, a classified provider failure can move
  the child onto a healthy fallback in the same session, including when
  Claude becomes unavailable mid-request. A late failure from the old model
  keeps the selected fallback if it is still eligible, or moves to the next
  eligible rung. OpenCode 1 hands a failed child back to its parent.
  OpenCode 2 still hands the child back on a first-token timeout, a failure
  on a parent pin the child is still using, or when the ladder is exhausted
  or reaches its depth cap.
  When supported, the plugin queues a notice before requesting cancellation,
  naming the cause, failed model and any fallback candidate. A fresh launch
  may route differently, and cancellation is not guaranteed.
- **Resume returns to the original**: a fallback-served turn persists the
  fallback model on the session's last user message, and OpenCode's TUI
  re-imports that model when the session resumes — without a countermeasure
  every restart would re-pin the session to the fallback rung. The plugin
  persists a per-session routing marker (`~/.local/share/opencode-model-routing/session-routing.json`,
  `{served, original}` per session, owner-only, TTL-pruned) on every routed
  turn and consults it on the first message a restarted process sees: when
  the arriving model is exactly the served fallback of a different,
  still-admissible original on the agent's chain, the resumed turn serves on
  the original again (one `fallback.recovered` event). A sibling file,
  `~/.local/share/opencode-model-routing/session-intent.json`, uses the same
  owner-only, fail-open, locked and TTL-pruned protocol to retain a manually
  selected intended model across restart; a restarted session that arrives on
  a different model drops it. Cooldown, blocklist, family and availability
  vetoes gate every return. A manual pick outside the chain returns through
  the live path on the first admissible turn, including after restart; the
  resume path requires chain membership. On the first observed root-session
  turn, an off-ladder host model is retained when no routing marker or intent
  exists. If retained state expired or is unreadable and the ladder changed,
  this retains the current host model without guessing an older selection.
  Equal legacy markers, an unknown configured primary, and unverified or child
  identities do not establish that preference. The initial model is not retained
  when blocked, rejected by a family veto, or redirected by provider-availability
  preflight. OpenCode 2 applies each return to requests after the hook that
  issued the switch, as with every redirect.
- **Fail-soft**: when every alternative is blocked or cooling, the plugin logs
  `preemptive.no_allowed_model` and leaves the selection unchanged rather than
  killing the session.

The `omr-cooldown` CLI (shipped with the plugin) inspects and clears cooldowns:

```sh
omr-cooldown list                  # active cooldowns
omr-cooldown status --model openai/gpt-5
omr-cooldown reset --model openai/gpt-5
omr-cooldown list --json           # machine-readable output
```

## Prerequisites

| Tool      | Needed for                                       | Version                                   |
| --------- | ------------------------------------------------ | ----------------------------------------- |
| Go        | `omr` build and tests                            | ≥ 1.24 (`go.mod`)                         |
| Bun       | plugin build, tests, and runtime-dep install     | 1.3+ (`packageManager: bun@1.3.14`)       |
| Node      | plugin engine requirement                        | ≥ 24 (`engines` in `plugin/package.json`) |
| jq, rsync | `make deploy-local` config validation and deploy | any recent                                |
| timeout   | Plugin build and deploy dependency installs      | GNU coreutils or uutils coreutils         |
| OpenCode  | the thing being routed                           | —                                         |

`omr` discovers models through the `opencode models` CLI, so keep `opencode`
on your `PATH`.

## Installation

### omr (Go TUI)

```sh
make build       # builds the omr binary
make install     # copies omr to ~/.local/bin/ (no git hook side-effects)
```

Run the TUI with:

```sh
omr
```

Each OpenCode target is shown as a routing stack. Key bindings:

| Key           | Action                                            |
| ------------- | ------------------------------------------------- |
| `enter` / `m` | Choose the primary model for the selected target  |
| `d`           | Clear the selected target's model                 |
| `D`           | Clear all sub-agent overrides                     |
| `e`           | Toggle a provider ADV variant                     |
| `f`           | Edit the fallback chain                           |
| `J` / `K`     | Reorder fallback entries (in the chain editor)    |
| `enter` / `d` | Add or remove a chain entry (in the chain editor) |
| `a`           | Preview config changes, then confirm apply        |
| `q` / `esc`   | Quit                                              |

`make install` never touches `.git/hooks/`. To enable the optional pre-push
hook that runs `make build && make test`, then `make deploy-local` on each
push, run:

```sh
make install-hooks
```

### Plugin (TypeScript)

The runtime plugin lives in [`plugin/`](./plugin). Local development deploys a
stable, package-shaped copy (`package.json`, `index.js`, `dist/`, notice files) so
OpenCode loads the same bundled runtime shape as a packaged install:

```sh
make build-plugin  # installs deps (frozen lockfile), typechecks, and builds plugin/dist
make deploy-local  # deploys bundled runtime to ~/.local/share/opencode-model-routing/plugin
```

`make deploy-local` builds the plugin first, then verifies the bundle before
writing the local-share copy. The deploy script never builds; it refuses a
bundle older than `plugin/src` or the build config and names the stale path.
Restart OpenCode after deploy; running sessions keep the plugin code loaded at
startup. Set `OMR_LOCAL_DEPLOY_ROOT` to override the default local deploy
root.

Both the build and staged runtime dependency installs use the frozen
`plugin/bun.lock`, a 60-second deadline, and a five-second termination grace.
Set `OMR_DEPLOY_INSTALL_TIMEOUT_SECONDS` to an integer from 1 to 3600 to change
the deadline for each install. A failed install is not retried, and Bun's native
diagnostics remain visible. Deployment imports the staged package before
publication, leaving the active runtime intact if installation fails.

OpenCode owns `.opencode/package.json` and its generated
`.opencode/package-lock.json`; neither is source. Startup may update these ignored
files for the installed OpenCode version. Plugin development dependencies remain
owned by `plugin/package.json` and `plugin/bun.lock`.

### Enable in OpenCode

Add the deployed plugin path to your global `opencode.json` / `opencode.jsonc`
(see [Configuration](#configuration) for the full option shape):

```jsonc
{
  "plugin": [
    ["/home/you/.local/share/opencode-model-routing/plugin", { "agents": {} }],
  ],
}
```

Once published to npm, it can be loaded by name:

```jsonc
{
  "plugin": ["@sharper-flow/opencode-model-routing-plugin"],
}
```

## Configuration

### Where chains live

The per-agent fallback chain and blocked-model set live in the OMR plugin
tuple options inside OpenCode's global config. The shape, allowed value
pattern, and length caps are defined in
[`schema/fallback-schema.json`](./schema/fallback-schema.json) (chains up to 8
entries, blocklists up to 16).

```jsonc
{
  "plugin": [
    [
      "/home/you/.local/share/opencode-model-routing/plugin",
      {
        "agents": {
          "adv-researcher": {
            "fallback_models": ["openai/gpt-5", "google/gemini-2.5-pro"],
          },
        },
      },
    ],
  ],
}
```

Why plugin options rather than `agent.<name>.options.fallback_models`:
OpenCode merges `agent.options` into model/provider options before LLM
execution, then wraps those options differently per provider family.
OMR-owned routing metadata must not be stored in that provider-options field.
The plugin also strips legacy `fallback_models` from
`chat.params.output.options` defensively before provider transform.

`omr` writes this shape for you. It stores your preferences in
`omr-preferences.json` (in the OpenCode config dir, respecting
`OPENCODE_CONFIG_DIR`) and applies routing changes into the global config
through a previewed, backed-up write — see [Config write
safety](#config-write-safety).

### Import a Sublector ranking

`omr import-sublector` turns Sublector's rank JSON into a native OpenCode 2 JSON
proposal. It prints the proposal to stdout without refreshing models or opening
the TUI, and never writes config.

```sh
omr import-sublector rank.json > proposal.json
omr import-sublector - < rank.json    # read from stdin
```

For each agent, identified by `agent_id`:

- The first `ranked` route becomes the primary model. The remaining routes become
  `fallback_models` in the same order, up to 8. `excluded` routes are ignored.
- Each model key is `provider/provider_model_id`, not `route_id` or `aa_model_id`.
- If effort applies to the primary route, its level is used unchanged as the
  variant: [`provider/model#variant`](https://opencode.ai/docs/agents#model).
- An agent with no ranked routes is left out of the proposal and named on stderr.

The import fails with an error on stderr and no partial proposal if a fallback
has applicable effort ([`fallback_models`](./schema/fallback-schema.json) cannot
carry variants), an agent repeats a `provider/model` pair, a chain has more than
8 fallbacks, or the ranking contains invalid data.

Agent IDs and primary variant names must be literal. The importer rejects
markers that can trigger [OpenCode config substitution](https://opencode.ai/docs/config#variables).

In OpenCode 2, a subagent uses its configured model, or inherits the parent
session's model if none is configured. Selecting a primary agent by ID does not
change the separately selected session model.

The importer does not check your OpenCode config or model registry. Before using
a proposal, confirm that the agent, provider and model IDs match your OpenCode
IDs, that each variant exists, and that you are entitled to use each model.

Merge the parts you want by hand:

1. Copy the proposed `agents.<name>.model` into your existing agent entry.
   If you keep a legacy `agent.<name>` entry, replace its `model` and remove
   any sibling `variant`. Otherwise OpenCode 2 can reuse the old variant when
   the proposed model has no `#variant`. Keep all unrelated settings. If
   migrating to `agents.<name>`, migrate the whole entry without carrying over
   the old variant and remove the legacy entry. A same-name native entry
   replaces the legacy entry rather than merging its fields.
2. Copy `plugins[].options.agents.<name>.fallback_models` into the corresponding
   agent's options in your existing routing plugin entry. For a singleton
   ranking, replace any old fallback chain with the proposed empty list.
   Keep the plugin entry, its other options and the rest of your config.

Do not overwrite your config with the proposal or add a second routing plugin
entry. If you use the `plugin` tuple shown above, copy the chains into that tuple
instead of adding a `plugins` entry.

### Blocked models

`agents.<name>.blocked_models` lists exact `provider/model` keys the plugin
must never select for that agent — for example a metered model you want kept
away from one agent but available to the others. Keys may name models outside
the fallback chain, such as a user-selected primary.

```jsonc
{
  "plugin": [
    [
      "/home/you/.local/share/opencode-model-routing/plugin",
      {
        "agents": {
          "adv-researcher": {
            "fallback_models": ["openai/gpt-5", "google/gemini-2.5-pro"],
            "blocked_models": [
              "anthropic/claude-sonnet-4-5",
              "minimax/token-plan",
            ],
          },
        },
      },
    ],
  ],
}
```

With that config:

- a dispatch starting on `anthropic/claude-sonnet-4-5` or `minimax/token-plan`
  is redirected to `openai/gpt-5` (first healthy non-blocked entry);
- if `openai/gpt-5` later fails, rotation lands on `google/gemini-2.5-pro`;
- if both chain entries are unavailable, the session stays on its current
  model with a `preemptive.no_allowed_model` warn log.

Matching is exact-key only; patterns and model classes are intentionally not
supported. `blocked_models` has no legacy `agent.options` path — it is
plugin-tuple-only.

### Legacy migration

Legacy `agent.<name>.options.fallback_models` is still read as a migration
fallback and removed by `omr` when it writes the plugin-owned option. A
hand-edited top-level `agent.<name>.fallback_models` sibling is also read,
with a one-time deprecation log line per agent.

### Agent markdown frontmatter

Markdown agent files may declare a chain in either YAML list form:

```yaml
---
fallback_models: ["openai/gpt-5", "google/gemini-2.5-pro"]
---
```

```yaml
---
fallback_models:
  - openai/gpt-5
  - google/gemini-2.5-pro
---
```

### Tuning the plugin

Plugin behaviour knobs live beside `agents` in the same tuple option. Defaults
are deliberately conservative (`plugin/src/types.ts`):

```jsonc
[
  "/home/you/.local/share/opencode-model-routing/plugin",
  {
    "agents": {/* ... */},
    "ttftMs": 60000,
    "cooldownMsByCategory": { "rate_limit": 1800000 },
  },
]
```

| Option                 | Default   | Meaning                                                                                                                                                                                                                        |
| ---------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ttftMs`               | `60000`   | Time-to-first-token window in ms; on expiry the request is aborted and rotated.                                                                                                                                                |
| `cooldownMs`           | `300000`  | Default cooldown window in ms after a failure.                                                                                                                                                                                 |
| `cooldownMsByCategory` | see below | Per-category overrides; `rate_limit` and `auth_error` get 30 min, `quota_exhausted` 10 min. For `quota_exhausted` and `rate_limit` these are the fallback windows — a fresh provider-reported reset boundary takes precedence. |
| `maxDepth`             | `3`       | Max fallback depth per session (prevents infinite cascades).                                                                                                                                                                   |
| `dedupWindowMs`        | `3000`    | Collapses fallback triggers within this window for the same session. A V2 retry failure on the model the root session just switched to can advance immediately.                                                                 |
| `abortWaitMs`          | `150`     | Pause between `abort()` and the recovery `prompt()` in ms.                                                                                                                                                                     |
| `preserveContext`      | `true`    | Summarise completed mid-turn work into the re-prompt on rotation.                                                                                                                                                              |

Scalar options merge in three layers, most-specific winning: built-in default,
then a programmatic config (test seam), then the plugin option. Values are
validated when read: `ttftMs` a positive integer, `maxDepth` a non-negative
integer, `cooldownMs`/`dedupWindowMs`/`abortWaitMs` non-negative finite
numbers (ms), and `preserveContext` a boolean. An invalid value is dropped
with a `pluginOptions.config.invalid_value` warning and the lower layer's
value stays; the other options in the same block are unaffected.

Timer-fed options (`ttftMs`, `abortWaitMs`) cannot exceed the host timer's
32-bit signed ceiling of 2147483647 ms: Node and Bun shorten a larger delay to
about 1 ms and log a `TimeoutOverflowWarning` — for `ttftMs` that fires the
watchdog immediately instead of disabling it, and for `abortWaitMs` it skips
the pause. A validation cap is tracked separately; until then, do not set
values above the ceiling.

### Cooldown state

Cooldowns are stored in a shared file so all OpenCode processes agree on which
models are unhealthy:

```text
~/.local/share/opencode-model-routing/cooldown.json
```

Set `OPENCODE_MODEL_ROUTING_COOLDOWN` to move the file. Cooldowns never
contain credentials; the file lists model keys, expiry timestamps, and failure
categories.

## Config write safety

`omr` treats the OpenCode config file as sensitive because it can contain
provider API keys. Writes are guarded at three layers:

- Every mutation writes the file with owner-only permissions (`0600`) and an
  atomic write.
- Before `ApplyPreferences` changes the file, it writes a timestamped backup
  beside it (`opencode.json.omr-backup.<timestamp>`); after a successful
  apply, only the 5 most recent backups are retained.
- The TUI shows a preview generated from the same pure `ApplyPlan` used by the
  write path; nothing is written until you confirm.

## Make targets

| Target               | Action                                                                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `make build`         | Builds the `omr` Go binary.                                                                                                             |
| `make build-plugin`  | Installs plugin deps (frozen lockfile), typechecks, and builds `plugin/dist`.                                                           |
| `make deploy-local`  | Deploys bundled plugin runtime to `~/.local/share/opencode-model-routing/plugin` and validates or patches OpenCode config with `--fix`. |
| `make install`       | Installs `omr` to `~/.local/bin/`. Does NOT touch git hooks.                                                                            |
| `make install-hooks` | Installs the optional pre-push hook, which runs build + test + deploy-local on push.                                                    |
| `make test`          | Runs both Go and plugin test suites.                                                                                                    |
| `make test-go`       | Go tests only.                                                                                                                          |
| `make test-plugin`   | Plugin tests only (`bun test`).                                                                                                         |
| `make lint`          | Go vet, schema-contract-check, plugin typecheck.                                                                                        |
| `make clean`         | Removes the `omr` binary and `plugin/node_modules`, `plugin/dist`.                                                                      |

`scripts/deploy-local.sh` also accepts `--check` (report config drift without
writing), `--fix`, and `--dry-run` (preview deploy/patch actions).

## Verification

```sh
make lint    # go vet, cross-stack schema contract check, plugin typecheck
make test    # Go suite + bun plugin suite
./scripts/e2e-smoke.sh   # end-to-end writer→reader contract on plugin tuple options
```

The schema contract test is the guardrail that keeps the Go writer
(`internal/config/`) and the TypeScript reader (`plugin/src/`) in agreement:
if either side stops referencing `fallback_models` or `blocked_models`,
`make lint` fails.

### Live fallback check

After a deploy or restore, this check makes the installed plugin perform one
fallback on purpose. A local server answers every request with HTTP 501, a
temporary provider points at it, and one turn starts on that provider:

```sh
T=$(mktemp -d)
mkdir -p "$T/www"
cat >"$T/probe.json" <<'EOF'
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "omr-probe": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "omr-probe",
      "options": { "baseURL": "http://127.0.0.1:47591/v1", "apiKey": "probe" },
      "models": { "fail": { "name": "fail" } }
    }
  }
}
EOF
(cd "$T/www" && exec python3 -m http.server 47591 --bind 127.0.0.1) & stub=$!
cd "$T"
OPENCODE_CONFIG="$T/probe.json" \
OMR_LOG_FILE="$T/omr.log" \
OPENCODE_MODEL_ROUTING_COOLDOWN="$T/cooldown.json" \
OPENCODE_MODEL_ROUTING_SESSION_ROUTING="$T/session-routing.json" \
OPENCODE_MODEL_ROUTING_SESSION_INTENT="$T/session-intent.json" \
  opencode run --standalone --archived --agent build --model omr-probe/fail "Reply with exactly OK"
kill "$stub"
grep -E '"event":"(failure.signal|fallback.success)"' "$T/omr.log"
```

A pass prints `OK` and logs one `failure.signal` with `category`
`server_error` and `failedModel` `omr-probe/fail`, then one `fallback.success`
from `omr-probe/fail` to the agent's first healthy chain entry at `depth` 1.
Port 47591 is arbitrary; any free local port works if `probe.json` matches.

The check keeps config, routing state and its log out of shared files:

- OpenCode merges the `OPENCODE_CONFIG` file over the global config for this
  process only; the global config is not edited.
- `--standalone` runs a private server, so the variables reach the plugin. The
  shared background service would not see them.
- The `OPENCODE_MODEL_ROUTING_*` variables keep the probe's cooldown and
  session markers out of the shared state files. `--archived` stores the
  session but hides it from session lists.
- The plugin writes a log file only when `OMR_LOG_FILE` is set. A wrapper that
  exports its own `OMR_LOG_FILE` decides where the events land.

The check costs one short request on the first healthy model of the chosen
agent's chain. Choose a primary agent (`opencode debug agents` lists each
agent's mode) whose `fallback_models` chain is not empty; an empty chain does
not enable routing.

Two tempting probes do not work. A nonexistent model key fails before OpenCode
records an assistant message, so the plugin cannot attribute the error to a
model: it logs `failure.unattributed` and does not fall back. Most 4xx client
errors, such as 400 or 422, get no category and do not fall back unless their
message names a quota, rate-limit, auth, model or server failure; 401, 403 and
429 do fall back, as auth or rate-limit failures. A 5xx from a reachable
provider is classified `server_error` and attributed, which is why the probe
uses a local server.

The check proves that the installed OpenCode, the deployed plugin, the live
chain for that agent and the retry path work together. It does not prove that
any real provider fails over. `scripts/e2e-v2-runtime.sh` is different: it
tests the packed workspace build against a pinned OpenCode version in a
sandbox.

## Repository layout

```text
cmd/omr/            omr entrypoint
internal/config/    Go writer: preferences, apply plans, atomic writes, backups
internal/tui/       Bubble Tea TUI (routing stacks)
plugin/src/         TypeScript runtime plugin (hooks, resolution, replay, state)
plugin/test/        bun test suite
schema/             fallback-schema.json — canonical field contract
scripts/            deploy-local.sh, e2e-smoke.sh
```

Design details live in [`docs/specs/model-preferences-routing.md`](./docs/specs/model-preferences-routing.md)
and [`docs/opencode-contract-research.md`](./docs/opencode-contract-research.md).

## License

Apache License 2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

## Acknowledgments

The runtime plugin architecture draws on
[`Smart-Coders-HQ/opencode-model-fallback`](https://github.com/Smart-Coders-HQ/opencode-model-fallback)
(Apache-2.0), and the project grew out of
[`JRedeker/opencode-model-preferences`](https://github.com/JRedeker/opencode-model-preferences).
See [NOTICE](./NOTICE) for attribution.
