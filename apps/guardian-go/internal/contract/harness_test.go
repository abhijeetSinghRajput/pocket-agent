package contract

import (
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// covered lists the fixtures a test in this package runs (each test registers its name).
var covered = map[string]bool{}

func cover(name string) string {
	covered[name] = true
	return name
}

// run loads a fixture and checks each case: eval's result, converted to a JavaScript value,
// must deep-equal the expect (property order ignored, as the fixtures are parsed JSON).
func run(t *testing.T, name string, eval func(t *testing.T, input, ctx any) any) {
	t.Helper()
	runRaw(t, name, func(t *testing.T, c Case, ctx any) {
		got, err := js.ToValue(eval(t, c.Input, ctx))
		if err != nil {
			t.Fatalf("result is not a JavaScript value: %v", err)
		}
		// Through text and back: exactly what the generator's plain() does to the TS output.
		text, err := js.Stringify(got)
		if err != nil {
			t.Fatalf("stringify: %v", err)
		}
		back, err := js.Parse(text)
		if err != nil {
			t.Fatalf("parse: %v", err)
		}
		if !js.DeepEqual(back, c.Expect) {
			t.Errorf("mismatch\n got: %s\nwant: %s", text, js.MustStringify(c.Expect))
		}
	})
}

// runRaw loads a fixture and calls check for each case (for exact text comparisons).
func runRaw(t *testing.T, name string, check func(t *testing.T, c Case, ctx any)) {
	t.Helper()
	cover(name)
	f, err := Load(name)
	if err != nil {
		t.Fatal(err)
	}
	if f.WindowsOnly && runtime.GOOS != "windows" {
		t.Skipf("%s is Windows-only", name)
	}
	if len(f.Cases) == 0 {
		t.Fatalf("%s has no cases", name)
	}
	passed := 0
	for _, c := range f.Cases {
		ok := t.Run(c.Name, func(t *testing.T) { check(t, c, f.Context) })
		if ok {
			passed++
		}
	}
	t.Logf("%s: %d/%d cases passed", name, passed, len(f.Cases))
}

// TestMain also checks, after a full run, that no fixture file lacks a test here.
func TestMain(m *testing.M) {
	code := m.Run()
	if code == 0 && !testing.Short() && runAll() {
		entries, err := os.ReadDir(Dir())
		if err != nil {
			println("contract: cannot list fixtures:", err.Error())
			os.Exit(1)
		}
		var missing []string
		for _, e := range entries {
			n := strings.TrimSuffix(e.Name(), ".json")
			if filepath.Ext(e.Name()) == ".json" && !covered[n] {
				missing = append(missing, n)
			}
		}
		sort.Strings(missing)
		if len(missing) > 0 {
			println("contract: fixtures without a test:", strings.Join(missing, ", "))
			os.Exit(1)
		}
	}
	os.Exit(code)
}

// runAll: the whole package ran (not a -run selection), so every fixture must have been seen.
func runAll() bool {
	for _, a := range os.Args {
		if strings.HasPrefix(a, "-test.run") {
			return false
		}
	}
	return true
}

// obj reads a fixture input as an object.
func obj(t *testing.T, v any) *js.Object {
	t.Helper()
	o, ok := v.(*js.Object)
	if !ok {
		t.Fatalf("input is not an object: %s", js.MustStringify(v))
	}
	return o
}

func str(t *testing.T, o *js.Object, k string) string {
	t.Helper()
	s, ok := o.Value(k).(string)
	if !ok {
		t.Fatalf("input.%s is not a string", k)
	}
	return s
}

func num(t *testing.T, o *js.Object, k string) int64 {
	t.Helper()
	f, ok := o.Value(k).(float64)
	if !ok {
		t.Fatalf("input.%s is not a number", k)
	}
	return int64(f)
}
