// setup.ts — test-runner preload. Neutralizes inherited production environment.
//
// WHY THIS EXISTS
//   The `oc` wrapper exports OMR_LOG_FILE=~/.local/share/opencode/omr.log into
//   every OpenCode session, so any shell spawned inside one inherits a live
//   production log path. `createLogger()` resolves its file sink from that
//   variable, and the one test path that builds a real logger
//   (pluginModule.server -> createPluginHooks -> createLogger) then appends
//   test fixtures to the real routing log.
//
//   That actually happened: 28 synthetic `quota_exhausted` events with
//   sessionId "s1" and model "anthropic/claude" reached the production log and
//   later corrupted a quota-burn investigation, which had to re-derive its
//   signal from a different event class.
//
//   Isolation lives here rather than in a package.json script prefix so that it
//   binds to the test RUNNER, not the INVOCATION. `bun test`, `bun run test`,
//   IDE runners, and agent shells all load bunfig.toml; a script prefix covers
//   only `bun run test`.
//
// Loaded via plugin/bunfig.toml `[test] preload`.

// Empty string is falsy at the `if (fileSink)` guard in logging/logger.ts, so
// no file is ever opened. Preferred over a /dev/null path, which is
// platform-specific and would still open a handle.
process.env.OMR_LOG_FILE = "";

// Carried over verbatim from the package.json test script this preload
// replaces. The path is DELIBERATELY UNWRITABLE — `/dev/null` is not a
// directory, so every cooldown write fails and the store never persists across
// tests. Do not "fix" this into a real temp path: a writable default makes
// cooldown state leak between test files and breaks cross-process cooldown
// tests that assume a cold store.
process.env.OPENCODE_MODEL_ROUTING_COOLDOWN = "/dev/null/omr-test-isolation";

// Same isolation for the cross-restart routing marker store. Unset, it falls
// back to the REAL ~/.local/share/opencode-model-routing/session-routing.json
// and test fixtures would both read and persist production routing markers.
// Unwritable path → every write fails → no marker state crosses tests.
process.env.OPENCODE_MODEL_ROUTING_SESSION_ROUTING =
  "/dev/null/omr-test-isolation";
// The session-intent store shares the marker protocol and needs the same guard.
process.env.OPENCODE_MODEL_ROUTING_SESSION_INTENT =
  "/dev/null/omr-test-isolation";

// Same isolation principle for the Claude Max availability snapshot. Unset,
// it falls back to the REAL ~/.config/opencode-claude-max/availability.json,
// whose live state (e.g. `unavailable` during a real exhaustion window)
// vetoes anthropic chain entries in every resolver call — tests that never
// asked for a snapshot would depend on the operator's actual quota.
// A nonexistent path reads as absent → null snapshot → no veto.
// Tests that exercise availability set their own env and override this.
process.env.OPENCODE_CLAUDE_MAX_AVAILABILITY =
  "/nonexistent/omr-test-availability.json";
