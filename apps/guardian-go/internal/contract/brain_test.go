package contract

import (
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/brain"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// brain.json (generator: test/contract/brain.ts brainFixture). For each step:
// memory = observe(memory, step); decision = decide(memory, step).
func TestBrain(t *testing.T) {
	run(t, "brain", func(t *testing.T, input, ctx any) any {
		c := obj(t, ctx)
		if c.Value("minRuntime") != brain.MinRuntime {
			t.Fatalf("context.minRuntime %v, Go has %s", c.Value("minRuntime"), brain.MinRuntime)
		}
		var timing brain.Timing
		if err := js.Unmarshal(c.Value("timing"), &timing); err != nil {
			t.Fatal(err)
		}
		if timing != brain.DefaultTiming {
			t.Fatalf("context.timing %+v differs from DefaultTiming %+v", timing, brain.DefaultTiming)
		}
		in := obj(t, input)
		if over, ok := in.Get("timing"); ok {
			if err := js.Unmarshal(over, &timing); err != nil {
				t.Fatal(err)
			}
		}
		var m brain.Memory
		if err := js.Unmarshal(in.Value("memory"), &m); err != nil {
			t.Fatal(err)
		}
		var steps []brain.Snapshot
		if err := js.Unmarshal(in.Value("steps"), &steps); err != nil {
			t.Fatal(err)
		}
		out := []any{}
		for _, s := range steps {
			m = brain.Observe(m, s, timing)
			out = append(out, js.NewObject().Set("memory", m).Set("decision", brain.Decide(m, s, timing)))
		}
		return out
	})
}

// version-order.json (brain.ts versionFixture): olderThan(a, b).
func TestVersionOrder(t *testing.T) {
	run(t, "version-order", func(t *testing.T, input, _ any) any {
		in := obj(t, input)
		return brain.OlderThan(str(t, in, "a"), str(t, in, "b"))
	})
}
