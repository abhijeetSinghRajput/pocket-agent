package redact

import (
	"encoding/json"
	"os"
	"testing"
)

// testdata/jsregexp.json: [pattern, flags, input, replacement, input.replace(new RegExp(pattern,
// flags), replacement)] as printed by Node 24 (semantics redact.json does not reach: /i folding,
// empty matches, lazy and nested quantifiers, lookarounds, $ patterns, astral characters).
func TestAgainstNode(t *testing.T) {
	b, err := os.ReadFile("testdata/jsregexp.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases [][5]string
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		re, err := compile(c[0], c[1])
		if err != nil {
			t.Errorf("/%s/%s: %v", c[0], c[1], err)
			continue
		}
		if got := re.replaceAll(c[2], template(c[3])); got != c[4] {
			t.Errorf("%q.replace(/%s/%s, %q) = %q, want %q", c[2], c[0], c[1], c[3], got, c[4])
		}
	}
}

func TestEscapeRe(t *testing.T) {
	if got := escapeRe(`a.b(c)\[x]{1}$^|*+?`); got != `a\.b\(c\)\\\[x\]\{1\}\$\^\|\*\+\?` {
		t.Errorf("got %s", got)
	}
}
