package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/Sharper-Flow/opencode-model-routing/internal/config"
)

type sublectorProposal struct {
	Agents  map[string]proposedAgent `json:"agents,omitempty"`
	Plugins []proposedPlugin         `json:"plugins,omitempty"`
}

type proposedAgent struct {
	Model string `json:"model"`
}

type proposedPlugin struct {
	Package string                 `json:"package"`
	Options proposedRoutingOptions `json:"options"`
}

type proposedRoutingOptions struct {
	Agents map[string]proposedRouteOptions `json:"agents"`
}

type proposedRouteOptions struct {
	FallbackModels []string `json:"fallback_models"`
}

func runSublectorImport(args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if len(args) != 1 {
		return fmt.Errorf("usage: omr import-sublector FILE (or - for stdin)")
	}
	input := stdin
	if args[0] != "-" {
		f, err := os.Open(args[0])
		if err != nil {
			return fmt.Errorf("omr: import-sublector: %w", err)
		}
		defer f.Close()
		input = f
	}
	data, err := io.ReadAll(input)
	if err != nil {
		return fmt.Errorf("omr: import-sublector: reading ranking: %w", err)
	}
	proposal, empty, err := buildSublectorProposal(data)
	if err != nil {
		return fmt.Errorf("omr: import-sublector: %w", err)
	}
	for _, name := range empty {
		fmt.Fprintf(stderr, "omr: import-sublector: agent %q has no ranked routes; omitted\n", name)
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(proposal); err != nil {
		return fmt.Errorf("omr: import-sublector: writing proposal: %w", err)
	}
	return nil
}

func buildSublectorProposal(data []byte) (sublectorProposal, []string, error) {
	var proposal sublectorProposal
	if !utf8.Valid(data) || !json.Valid(data) {
		return proposal, nil, fmt.Errorf("expected a single UTF-8 JSON ranking")
	}
	fields, err := rankObject(data, "agents")
	if err != nil {
		return proposal, nil, fmt.Errorf("ranking: %w", err)
	}
	agents, err := rankArray(fields["agents"], "agents")
	if err != nil {
		return proposal, nil, err
	}
	proposal.Agents = make(map[string]proposedAgent)
	options := make(map[string]proposedRouteOptions)
	seen := make(map[string]bool)
	var empty []string
	for i, raw := range agents {
		fields, fieldErr := rankObject(raw, "agent_id", "ranked")
		name, nameErr := rankString(fields["agent_id"], "agent_id")
		agent := rankLabel("agent", i, name)
		if fieldErr != nil {
			return proposal, nil, fmt.Errorf("%s: %w", agent, fieldErr)
		}
		if nameErr != nil {
			return proposal, nil, fmt.Errorf("%s: %w", agent, nameErr)
		}
		if seen[name] {
			return proposal, nil, fmt.Errorf("%s: duplicate agent_id", agent)
		}
		seen[name] = true
		ranked, err := rankArray(fields["ranked"], "ranked")
		if err != nil {
			return proposal, nil, fmt.Errorf("%s: %w", agent, err)
		}
		if len(ranked) == 0 {
			empty = append(empty, name)
			continue
		}
		// OpenCode's JSONC decoder does not preserve this as an own config key.
		if name == "__proto__" {
			return proposal, nil, fmt.Errorf("%s: agent_id cannot be preserved in OpenCode config", agent)
		}
		if strings.TrimFunc(name, isOpenCodeTrimSpace) == "" {
			return proposal, nil, fmt.Errorf("%s: agent_id is blank after OpenCode trims it", agent)
		}
		if openCodeConfigSubstitution.MatchString(name) {
			return proposal, nil, fmt.Errorf("%s: agent_id would trigger OpenCode config substitution", agent)
		}
		model, chain, err := buildSublectorChain(ranked)
		if err != nil {
			return proposal, nil, fmt.Errorf("%s, %w", agent, err)
		}
		proposal.Agents[name] = proposedAgent{Model: model}
		options[name] = proposedRouteOptions{FallbackModels: chain}
	}
	if len(options) > 0 {
		proposal.Plugins = []proposedPlugin{{
			Package: config.RoutingPluginID,
			Options: proposedRoutingOptions{Agents: options},
		}}
	}
	return proposal, empty, nil
}

func buildSublectorChain(ranked []json.RawMessage) (primary string, chain []string, err error) {
	chain = []string{}
	seen := make(map[string]string)
	for i, raw := range ranked {
		fields, fieldErr := rankObject(raw, "route_id", "provider", "provider_model_id", "effort")
		id, idErr := rankString(fields["route_id"], "route_id")
		route := rankLabel("ranked route", i, id)
		fail := func(err error) (string, []string, error) {
			return "", nil, fmt.Errorf("%s: %w", route, err)
		}
		if fieldErr != nil {
			return fail(fieldErr)
		}
		if idErr != nil {
			return fail(idErr)
		}
		if i > config.MaxChainLength {
			return fail(fmt.Errorf("fallback chain exceeds %d entries", config.MaxChainLength))
		}
		key, err := rankModelKey(fields)
		if err != nil {
			return fail(err)
		}
		if previous, dup := seen[key]; dup {
			return fail(fmt.Errorf("duplicate native model key %q (already used by %s)", key, previous))
		}
		seen[key] = route
		variant, err := rankVariant(fields["effort"], i == 0)
		if err != nil {
			return fail(err)
		}
		if i == 0 {
			primary = key
			if variant != "" {
				primary += "#" + variant
			}
		} else {
			chain = append(chain, key)
		}
	}
	return primary, chain, nil
}

func rankModelKey(fields map[string]json.RawMessage) (string, error) {
	provider, err := rankString(fields["provider"], "provider")
	if err != nil {
		return "", err
	}
	if strings.Contains(provider, "/") {
		return "", fmt.Errorf("provider %q must not contain '/'", provider)
	}
	model, err := rankString(fields["provider_model_id"], "provider_model_id")
	if err != nil {
		return "", err
	}
	key := provider + "/" + model
	if err := config.ValidateFallbackChain([]string{key}); err != nil {
		return "", fmt.Errorf("invalid native model key %q: %w", key, err)
	}
	return key, nil
}

func rankVariant(raw json.RawMessage, primary bool) (string, error) {
	fields, err := rankObject(raw, "status", "level")
	if err != nil {
		return "", fmt.Errorf("effort: %w", err)
	}
	status, err := rankString(fields["status"], "effort.status")
	if err != nil {
		return "", err
	}
	switch status {
	case "not-applicable":
		if fields["level"] != nil {
			return "", fmt.Errorf("effort.level must be absent when effort is not applicable")
		}
		return "", nil
	case "applicable":
		level, err := rankString(fields["level"], "effort.level")
		if err != nil {
			return "", err
		}
		if level == "unknown" || level == "not-applicable" {
			return "", fmt.Errorf("invalid effort.level %q", level)
		}
		if !primary {
			return "", fmt.Errorf("fallback cannot carry applicable effort %q", level)
		}
		if strings.Contains(level, "#") {
			return "", fmt.Errorf("effort.level %q cannot be represented as a model variant", level)
		}
		if openCodeConfigSubstitution.MatchString(level) {
			return "", fmt.Errorf("effort.level %q would trigger OpenCode config substitution", level)
		}
		return level, nil
	default:
		return "", fmt.Errorf("invalid effort.status %q", status)
	}
}

// OpenCode scans JSON config text for {env:...} and {file:...} before
// decoding it. Only an immediate '}' makes a marker harmless: an
// unterminated marker can consume the closing quote and a later '}'.
var openCodeConfigSubstitution = regexp.MustCompile(`\{(?:env|file):(?:[^}]|$)`)

func rankLabel(kind string, index int, id string) string {
	if id == "" {
		return fmt.Sprintf("%s %d", kind, index+1)
	}
	return fmt.Sprintf("%s %q (position %d)", kind, id, index+1)
}

// The routing plugin's String.trim() uses ECMAScript WhiteSpace and
// LineTerminator, not Go's Unicode White_Space property.
func isOpenCodeTrimSpace(r rune) bool {
	return unicode.Is(unicode.Zs, r) || strings.ContainsRune("\t\v\f\n\r\u2028\u2029\ufeff", r)
}

// rankObject reads only the named fields. Unmarshaling into a struct or a map
// would silently accept duplicate fields and could change the ranking.
func rankObject(raw json.RawMessage, names ...string) (map[string]json.RawMessage, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if token, err := dec.Token(); err != nil || token != json.Delim('{') {
		return nil, fmt.Errorf("expected a JSON object")
	}
	fields := make(map[string]json.RawMessage, len(names))
	var duplicate error
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return fields, err
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return fields, err
		}
		name := key.(string) // in a JSON object, keys are strings
		if !slices.Contains(names, name) {
			continue
		}
		if fields[name] != nil {
			if duplicate == nil {
				duplicate = fmt.Errorf("duplicate field %q", name)
			}
			continue
		}
		fields[name] = value
	}
	return fields, duplicate
}

func rankArray(raw json.RawMessage, name string) ([]json.RawMessage, error) {
	var values []json.RawMessage
	if err := json.Unmarshal(raw, &values); err != nil || values == nil {
		return nil, fmt.Errorf("%s must be a JSON array", name)
	}
	return values, nil
}

// Go's JSON decoder replaces unpaired surrogate escapes with U+FFFD. Count
// explicit replacements so malformed input cannot silently change an identity.
var rankReplacement = regexp.MustCompile(`\\(?:u[fF]{3}[dD]|.)|�`)

func rankString(raw json.RawMessage, name string) (string, error) {
	var value string
	if err := json.Unmarshal(raw, &value); err != nil || strings.TrimSpace(value) == "" {
		return "", fmt.Errorf("%s must be a nonblank JSON string", name)
	}
	if count := strings.Count(value, "\uFFFD"); count > 0 {
		for _, match := range rankReplacement.FindAll(raw, -1) {
			if len(match) == 6 || string(match) == "\uFFFD" {
				count--
			}
		}
		if count != 0 {
			return "", fmt.Errorf("%s contains an unpaired Unicode surrogate", name)
		}
	}
	return value, nil
}
