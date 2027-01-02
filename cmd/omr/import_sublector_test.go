package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

func TestOMRImportProcess(t *testing.T) {
	if os.Getenv("OMR_IMPORT_TEST_PROCESS") == "1" {
		os.Args = append([]string{"omr"}, os.Args[3:]...)
		main()
		os.Exit(0)
	}
}

func importProcess(t *testing.T, input string, args ...string) (string, string, int) {
	t.Helper()
	root := t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	tripwire := "#!/bin/sh\n: > opencode-called\nprintf 'opencode tripwire: %s\\n' \"$*\" >&2\nexit 97\n"
	if err := os.WriteFile(filepath.Join(bin, "opencode"), []byte(tripwire), 0700); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(executable, append([]string{"-test.run=^TestOMRImportProcess$", "--", "import-sublector"}, args...)...)
	cmd.Dir = root
	cmd.Env = []string{
		"OMR_IMPORT_TEST_PROCESS=1", "PATH=" + bin, "HOME=" + root,
		"XDG_CONFIG_HOME=" + filepath.Join(root, "xdg-config"),
		"XDG_CACHE_HOME=" + filepath.Join(root, "xdg-cache"),
		"XDG_DATA_HOME=" + filepath.Join(root, "xdg-data"),
		"XDG_STATE_HOME=" + filepath.Join(root, "xdg-state"),
		"OPENCODE_CONFIG_DIR=" + filepath.Join(root, "opencode-config"),
		"OPENCODE_PROJECT_DIR=" + root,
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdin = strings.NewReader(input)
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	status := 0
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if !errors.As(err, &exit) {
			t.Fatal(err)
		}
		status = exit.ExitCode()
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "bin" {
		t.Fatalf("import invoked OpenCode or wrote to isolated home or project: %v\nstderr: %s", entries, &stderr)
	}
	return stdout.String(), stderr.String(), status
}

func TestImportSublectorProposal(t *testing.T) {
	input := `{
  "index_version": "synthetic",
  "agents": [
    {"agent_id":"writer","ranked":[
      {"route_id":"example/not-a-model","provider":"sample","provider_model_id":"cedar-1","effort":{"status":"applicable","level":"High.Effort-2"},"aa_model_id":"benchmark/alias","weighted_score":10},
      {"route_id":"z-beta","provider":"synthetic","provider_model_id":"test/Zephyr:1.2","effort":{"status":"not-applicable"}},
      {"route_id":"a-alpha","provider":"sample","provider_model_id":"ash-1","effort":{"status":"not-applicable"}}
    ],"excluded":[{"route_id":"exclude-this","provider":"discard","provider_model_id":"skip","effort":{"status":"applicable","level":"High"}}]},
    {"agent_id":"no-rank","ranked":[],"excluded":[{"route_id":"unusable"}]},
    {"agent_id":"reviewer","ranked":[
      {"route_id":"example/not-a-model","provider":"sample","provider_model_id":"solo-1","effort":{"status":"not-applicable"}}
    ],"extra":{"nested":[null,1e1000]}}
  ]
}`
	want := `{
  "agents": {
    "reviewer": {
      "model": "sample/solo-1"
    },
    "writer": {
      "model": "sample/cedar-1#High.Effort-2"
    }
  },
  "plugins": [
    {
      "package": "@sharper-flow/opencode-model-routing-plugin",
      "options": {
        "agents": {
          "reviewer": {
            "fallback_models": []
          },
          "writer": {
            "fallback_models": [
              "synthetic/test/Zephyr:1.2",
              "sample/ash-1"
            ]
          }
        }
      }
    }
  ]
}
`
	file := filepath.Join(t.TempDir(), "rank.json")
	if err := os.WriteFile(file, []byte(input), 0600); err != nil {
		t.Fatal(err)
	}
	fromFile, fileStderr, fileStatus := importProcess(t, "", file)
	fromStdin, stdinStderr, stdinStatus := importProcess(t, input, "-")
	if fileStatus != 0 || stdinStatus != 0 || fromFile != want || fromStdin != want {
		t.Fatalf("file exit=%d output=%s stderr=%s\nstdin exit=%d output=%s stderr=%s", fileStatus, fromFile, fileStderr, stdinStatus, fromStdin, stdinStderr)
	}
	if want := "omr: import-sublector: agent \"no-rank\" has no ranked routes; omitted\n"; fileStderr != want || stdinStderr != want {
		t.Fatalf("file stderr=%q stdin stderr=%q; want %q", fileStderr, stdinStderr, want)
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != input {
		t.Fatalf("rank input changed: %v", err)
	}
	validateProposalFallbacks(t, fromStdin)
}

func TestImportSublectorAllEmpty(t *testing.T) {
	input := `{"agents":[{"agent_id":"one","ranked":[]},{"agent_id":"two","ranked":[]}]}`
	out, stderr, status := importProcess(t, input, "-")
	if status != 0 || out != "{}\n" || !strings.Contains(stderr, `agent "one"`) || !strings.Contains(stderr, `agent "two"`) {
		t.Fatalf("exit=%d stdout=%q stderr=%q; want no overrides and a warning for each agent", status, out, stderr)
	}
}

func TestImportSublectorOmitsEmptyAgentsWithIncompatibleNames(t *testing.T) {
	const noEffort = `{"status":"not-applicable"}`
	valid := fmt.Sprintf(`{"agent_id":"reviewer","ranked":[%s,%s]}`,
		testRoute("primary", "sample", "ash", noEffort),
		testRoute("fallback", "sample", "cedar", noEffort))
	want, stderr, status := importProcess(t, `{"agents":[`+valid+`]}`, "-")
	if status != 0 || stderr != "" || want == "" {
		t.Fatalf("valid chain: exit=%d stdout=%q stderr=%q", status, want, stderr)
	}

	agents := []string{valid}
	var warnings strings.Builder
	for _, name := range []string{"__proto__", " \t\ufeff\u00a0", "{env:SYNTHETIC_TOKEN}"} {
		agents = append(agents, fmt.Sprintf(`{"agent_id":%q,"ranked":[]}`, name))
		fmt.Fprintf(&warnings, "omr: import-sublector: agent %q has no ranked routes; omitted\n", name)
	}
	out, stderr, status := importProcess(t, `{"agents":[`+strings.Join(agents, ",")+`]}`, "-")
	if status != 0 || out != want || stderr != warnings.String() {
		t.Fatalf("mixed ranking: exit=%d stdout=%q stderr=%q; want unchanged proposal and one warning per empty agent", status, out, stderr)
	}
}

func TestImportSublectorPreservesUnicodeNames(t *testing.T) {
	input := `{"agents":[{"agent_id":"\ufeffreview-\ud83c\udf32 ","ranked":[
  {"route_id":"alias","provider":"sample","provider_model_id":"ash",
    "effort":{"status":"applicable","level":"Exact-\ufffd-\ud83c\udf32"}}
]}]}`
	out, stderr, status := importProcess(t, input, "-")
	if status != 0 || stderr != "" || strings.Count(out, "\"\ufeffreview-🌲 \":") != 2 ||
		!strings.Contains(out, `"model": "sample/ash#Exact-�-🌲"`) {
		t.Fatalf("exit=%d stdout=%q stderr=%q; want exact decoded agent and variant names", status, out, stderr)
	}
}

func TestImportSublectorRejectsLoaderBlankAgentIDs(t *testing.T) {
	route := testRoute("alias", "sample", "ash", `{"status":"not-applicable"}`)
	for _, id := range []string{"\ufeff", " \t\ufeff\u00a0\u2028"} {
		t.Run(fmt.Sprintf("%+q", id), func(t *testing.T) {
			input := fmt.Sprintf(`{"agents":[{"agent_id":"valid","ranked":[%s]},{"agent_id":%q,"ranked":[%s]}]}`, route, id, route)
			assertImportRejected(t, input, []string{"-"}, fmt.Sprintf("agent %q (position 2)", id), "agent_id is blank after OpenCode trims it")
		})
	}
}

func TestImportSublectorRejectsIncompatibleAgentID(t *testing.T) {
	route := testRoute("alias", "sample", "ash", `{"status":"not-applicable"}`)
	input := fmt.Sprintf(`{"agents":[{"agent_id":"valid","ranked":[%s]},{"agent_id":"__proto__","ranked":[%s]}]}`, route, route)
	assertImportRejected(t, input, []string{"-"}, `agent "__proto__" (position 2)`, "agent_id cannot be preserved in OpenCode config")
}

func TestImportSublectorPreservesTabInVariant(t *testing.T) {
	input := testRanking(testRoute("alias", "sample", "ash", `{"status":"applicable","level":"Literal\tTier-{env:}-{file:}"}`))
	out, stderr, status := importProcess(t, input, "-")
	if status != 0 || stderr != "" || !strings.Contains(out, `"model": "sample/ash#Literal\tTier-{env:}-{file:}"`) {
		t.Fatalf("exit=%d stdout=%q stderr=%q; want exact variant with a tab and literal empty markers", status, out, stderr)
	}
}

func TestImportSublectorRejectsConfigSubstitutions(t *testing.T) {
	plain := testRoute("alias", "sample", "ash", `{"status":"not-applicable"}`)
	for _, tc := range []struct {
		name    string
		input   string
		context []string
	}{
		{
			name:    "env in agent ID after decoding",
			input:   `{"agents":[{"agent_id":"reviewer-\u007benv:SYNTHETIC_TOKEN}","ranked":[` + plain + `]}]}`,
			context: []string{`agent "reviewer-{env:SYNTHETIC_TOKEN}"`, "agent_id"},
		},
		{
			name:    "file in agent ID",
			input:   `{"agents":[{"agent_id":"{file:SYNTHETIC_TOKEN}","ranked":[` + plain + `]}]}`,
			context: []string{`agent "{file:SYNTHETIC_TOKEN}"`, "agent_id"},
		},
		{
			name:    "env in primary variant",
			input:   testRanking(testRoute("alias", "sample", "ash", `{"status":"applicable","level":"Tier-{env:SYNTHETIC_TOKEN}"}`)),
			context: []string{`agent "reviewer"`, `route "alias"`, "effort.level"},
		},
		{
			name:    "file in primary variant",
			input:   testRanking(testRoute("alias", "sample", "ash", `{"status":"applicable","level":"{file:SYNTHETIC_TOKEN}"}`)),
			context: []string{`agent "reviewer"`, `route "alias"`, "effort.level"},
		},
		{
			name:    "unterminated marker in primary variant",
			input:   testRanking(testRoute("alias", "sample", "ash", `{"status":"applicable","level":"Tier-{env:"}`)),
			context: []string{`agent "reviewer"`, `route "alias"`, "effort.level"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertImportRejected(t, tc.input, []string{"-"}, append(tc.context, "OpenCode config substitution")...)
		})
	}
}

func TestImportSublectorLimits(t *testing.T) {
	routes := make([]string, 10)
	keys := make([]string, len(routes))
	for i := range routes {
		model := fmt.Sprintf("m%d", i)
		keys[i] = "sample/" + model
		routes[i] = testRoute(model, "sample", model, `{"status":"not-applicable"}`)
	}
	out, stderr, status := importProcess(t, testRanking(routes[:9]...), "-")
	if status != 0 || stderr != "" {
		t.Fatalf("eight fallbacks rejected: exit=%d stderr=%q", status, stderr)
	}
	options := validateProposalFallbacks(t, out)
	reviewer, _ := options["reviewer"].(map[string]any)
	chain, ok := reviewer["fallback_models"].([]any)
	if !ok || len(chain) != 8 {
		t.Fatalf("want eight fallbacks, got %v", chain)
	}
	for i, key := range chain {
		if key != keys[i+1] {
			t.Errorf("fallback %d: got %v, want %s", i+1, key, keys[i+1])
		}
	}
	assertImportRejected(t, testRanking(routes...), []string{"-"}, `agent "reviewer"`, `route "m9"`, "exceeds 8")
}

func TestImportSublectorRejectsAmbiguousOrMalformedRanking(t *testing.T) {
	const noEffort = `{"status":"not-applicable"}`
	const highEffort = `{"status":"applicable","level":"High"}`
	primary := testRoute("primary-alias", "sample", "cedar", highEffort)
	for _, tc := range []struct {
		label, input string
		want         []string
	}{
		{"no input", "", []string{"single UTF-8 JSON ranking"}},
		{"invalid syntax", `{"agents":[}`, []string{"single UTF-8 JSON ranking"}},
		{"non UTF-8", "{\"agents\":[] ,\"extra\":\"\xff\"}", []string{"single UTF-8 JSON ranking"}},
		{"trailing JSON", `{"agents":[]} {}`, []string{"single UTF-8 JSON ranking"}},
		{"non-object", `null`, []string{"ranking", "JSON object"}},
		{"missing agents", `{}`, []string{"agents must be a JSON array"}},
		{"null agents", `{"agents":null}`, []string{"agents must be a JSON array"}},
		{"object agents", `{"agents":{}}`, []string{"agents must be a JSON array"}},
		{"duplicate agents member", `{"agents":[],"\u0061gents":[]}`, []string{`duplicate field "agents"`}},
		{"malformed agent", `{"agents":[null]}`, []string{"agent 1", "JSON object"}},
		{"missing name", `{"agents":[{"ranked":[]}]}`, []string{"agent 1", "agent_id"}},
		{"duplicate agent ID", `{"agents":[{"agent_id":"z","ranked":[]},{"agent_id":"z","ranked":[]}]}`, []string{`agent "z"`, "duplicate agent_id"}},
		{"unpaired surrogate", `{"agents":[{"agent_id":"\ud800","ranked":[]}]}`, []string{"agent 1", "surrogate"}},
		{"missing ranks", `{"agents":[{"agent_id":"z"}]}`, []string{`agent "z"`, "ranked must be a JSON array"}},
		{"null ranks after valid agent", `{"agents":[{"agent_id":"valid","ranked":[` + primary + `]},{"agent_id":"z","ranked":null}]}`, []string{`agent "z"`, "ranked must be a JSON array"}},
		{"ambiguous ranks", `{"agents":[{"agent_id":"z","ranked":[], "ranked":[]}]}`, []string{`agent "z"`, `duplicate field "ranked"`}},
		{"malformed route", testRanking(`null`), []string{`agent "reviewer"`, "ranked route 1", "JSON object"}},
		{"missing native ID", testRanking(`{"route_id":"alias","aa_model_id":"benchmark","effort":` + noEffort + `}`), []string{`route "alias"`, "provider"}},
		{"duplicate provider field", testRanking(`{"route_id":"alias","provider":"sample","provider":"other","provider_model_id":"model","effort":` + noEffort + `}`), []string{`route "alias"`, `duplicate field "provider"`}},
		{"slash in provider", testRanking(testRoute("bad-provider", "sample/nested", "ash", noEffort)), []string{`route "bad-provider"`, "provider", "must not contain"}},
		{"invalid native primary", testRanking(testRoute("native", "Sample", "ash", noEffort)), []string{`route "native"`, "invalid native model key"}},
		{"invalid native fallback", testRanking(primary, testRoute("bad-key", "sample", "ash..b", noEffort)), []string{`route "bad-key"`, "invalid native model key"}},
		{"cross-effort duplicate", testRanking(primary, testRoute("other-alias", "sample", "cedar", noEffort)), []string{`route "other-alias"`, `"sample/cedar"`, "duplicate", "primary-alias"}},
		{"duplicate fallbacks", testRanking(primary, testRoute("one", "sample", "ash", noEffort), testRoute("two", "sample", "ash", noEffort)), []string{`route "two"`, `"sample/ash"`, "duplicate"}},
		{"fallback variant", testRanking(primary, testRoute("fallback", "sample", "ash", highEffort)), []string{`route "fallback"`, "fallback cannot carry applicable effort", "High"}},
		{"missing effort", testRanking(`{"route_id":"alias","provider":"sample","provider_model_id":"ash"}`), []string{`route "alias"`, "effort", "JSON object"}},
		{"invalid effort status", testRanking(testRoute("bad-status", "sample", "ash", `{"status":"unknown"}`)), []string{`route "bad-status"`, "invalid effort.status"}},
		{"not applicable plus level", testRanking(testRoute("extra-effort", "sample", "ash", `{"status":"not-applicable","level":null}`)), []string{`route "extra-effort"`, "effort.level must be absent"}},
		{"missing primary level", testRanking(testRoute("missing-level", "sample", "ash", `{"status":"applicable"}`)), []string{`route "missing-level"`, "effort.level"}},
		{"duplicate effort status", testRanking(testRoute("repeated-status", "sample", "ash", `{"status":"applicable","status":"not-applicable","level":"High"}`)), []string{`route "repeated-status"`, `effort: duplicate field "status"`}},
		{"invalid primary level", testRanking(testRoute("invalid-level", "sample", "ash", `{"status":"applicable","level":"unknown"}`)), []string{`route "invalid-level"`, "invalid effort.level"}},
		{"embedded variant delimiter", testRanking(testRoute("bad-variant", "sample", "ash", `{"status":"applicable","level":"High#alt"}`)), []string{`route "bad-variant"`, "cannot be represented"}},
	} {
		t.Run(tc.label, func(t *testing.T) {
			assertImportRejected(t, tc.input, []string{"-"}, tc.want...)
		})
	}
}

func TestImportSublectorArguments(t *testing.T) {
	assertImportRejected(t, "", nil, "usage: omr import-sublector FILE")
	assertImportRejected(t, "", []string{"-", "-"}, "usage: omr import-sublector FILE")
	assertImportRejected(t, "", []string{"not-present.json"}, "not-present.json", "no such file")
}

func assertImportRejected(t *testing.T, input string, args []string, reasons ...string) {
	t.Helper()
	out, stderr, status := importProcess(t, input, args...)
	if status != 1 || out != "" || strings.Contains(stderr, "tripwire") {
		t.Fatalf("exit=%d stdout=%q stderr=%q; want rejection without stdout or refresh", status, out, stderr)
	}
	for _, reason := range reasons {
		if !strings.Contains(stderr, reason) {
			t.Errorf("stderr=%q; want %q", stderr, reason)
		}
	}
}

func testRoute(id, provider, model, effort string) string {
	return fmt.Sprintf(`{"route_id":%q,"provider":%q,"provider_model_id":%q,"effort":%s}`, id, provider, model, effort)
}

func testRanking(routes ...string) string {
	return `{"agents":[{"agent_id":"reviewer","ranked":[` + strings.Join(routes, ",") + `]}]}`
}

func validateProposalFallbacks(t *testing.T, stdout string) map[string]any {
	t.Helper()
	const path = "../../schema/fallback-schema.json"
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	resource, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	compiler := jsonschema.NewCompiler()
	compiler.UseLoader(jsonschema.SchemeURLLoader{})
	if err := compiler.AddResource(path, resource); err != nil {
		t.Fatal(err)
	}
	schema, err := compiler.Compile(path)
	if err != nil {
		t.Fatal(err)
	}
	var proposal struct {
		Plugins []struct {
			Options struct{ Agents map[string]any }
		}
	}
	if err := json.Unmarshal([]byte(stdout), &proposal); err != nil {
		t.Fatal(err)
	}
	if len(proposal.Plugins) != 1 || len(proposal.Plugins[0].Options.Agents) == 0 {
		t.Fatalf("expected one plugin with per-agent options: %s", stdout)
	}
	options := proposal.Plugins[0].Options.Agents
	for name, value := range options {
		if err := schema.Validate(value); err != nil {
			t.Errorf("agent %q: %v", name, err)
		}
	}
	return options
}

func TestImportSublectorDispatch(t *testing.T) {
	out, stderr, status := importProcess(t, `{"agents":[]}`, "-")
	if status != 0 || out != "{}\n" || stderr != "" {
		t.Fatalf("exit=%d stdout=%q stderr=%q; want empty proposal with no refresh", status, out, stderr)
	}
}
