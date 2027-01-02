// Package contract checks the Go Guardian against the language-independent fixtures in
// packages/guardian-contract/fixtures, which the TypeScript Guardian computes (generator:
// apps/local-agent/test/contract). Every case of every fixture must pass: see the tests here,
// one per fixture, each mirroring the generator's evaluate function.
package contract

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// Fixture is one fixtures/<name>.json file.
type Fixture struct {
	Fixture     string   `js:"fixture"`
	Format      int      `js:"format"`
	Describe    string   `js:"describe"`
	WindowsOnly bool     `js:"windowsOnly"`
	Notes       []string `js:"notes"`
	Context     any      `js:"context"`
	Cases       []Case   `js:"cases"`
}

// Case is one input and what the TypeScript Guardian answered for it.
type Case struct {
	Name   string `js:"name"`
	Input  any    `js:"input"`
	Expect any    `js:"expect"`
}

// Dir is the fixtures folder (found from this source file, so tests run from any directory).
func Dir() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "packages", "guardian-contract", "fixtures")
}

// Load reads and parses fixtures/<name>.json with JavaScript's JSON.parse semantics (lone
// surrogates kept, numbers as float64).
func Load(name string) (*Fixture, error) {
	b, err := os.ReadFile(filepath.Join(Dir(), name+".json"))
	if err != nil {
		return nil, err
	}
	v, err := js.Parse(js.DecodeUTF8(b))
	if err != nil {
		return nil, fmt.Errorf("%s.json: %w", name, err)
	}
	var f Fixture
	if err := js.Unmarshal(v, &f); err != nil {
		return nil, fmt.Errorf("%s.json: %w", name, err)
	}
	if f.Format != 1 || f.Fixture != name {
		return nil, fmt.Errorf("%s.json: unexpected header (fixture %q, format %d)", name, f.Fixture, f.Format)
	}
	return &f, nil
}
