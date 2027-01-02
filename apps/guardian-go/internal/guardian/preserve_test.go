package guardian

// State files the Guardian rewrites keep what it does not know (main.ts and rollback.ts spread
// or save the parsed object), so switching back to the Node Guardian loses no state.

import (
	"strings"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
)

func parseFile(t *testing.T, file string) *js.Object {
	t.Helper()
	v, err := js.Parse(readFile(t, file))
	if err != nil {
		t.Fatal(err)
	}
	return v.(*js.Object)
}

func TestMemoryKeepsUnknownFields(t *testing.T) {
	l := newLoop(t, func(h string, _ *fakePlatform) {
		writeFile(t, names.GuardianMemoryFile(h),
			`{"futureFlag":{"since":5},"bad":["3.0.0"],"starts":[],"lastTaskRun":7,"nodeMissingSince":123}`)
	})
	if m := l.g.Memory(); len(m.Bad) != 1 || m.LastTaskRun == nil || *m.LastTaskRun != 7 {
		t.Fatalf("%+v", m)
	}
	l.tick()
	l.g.remember()
	o := parseFile(t, names.GuardianMemoryFile(l.home))
	if js.MustStringify(o.Value("futureFlag")) != `{"since":5}` || o.Value("nodeMissingSince") != 123.0 {
		t.Fatal(js.MustStringify(o))
	}
	// {starts:[], bad:[], ...file}: the defaults first, then the file's order.
	if k := strings.Join(o.Keys(), ","); !strings.HasPrefix(k, "starts,bad,futureFlag,") {
		t.Fatal(k)
	}
	if b, _ := o.Value("bad").([]any); len(b) != 1 || b[0] != "3.0.0" {
		t.Fatal(js.MustStringify(o))
	}
}

func TestMemoryFieldClearedByTheBrainIsRemoved(t *testing.T) {
	l := newLoop(t, func(h string, _ *fakePlatform) {
		writeFile(t, names.GuardianMemoryFile(h), `{"starts":[],"bad":[],"agentDownSince":1,"x":true}`)
	})
	l.g.mu.Lock()
	l.g.mem.AgentDownSince = nil
	l.g.rememberLocked()
	l.g.mu.Unlock()
	o := parseFile(t, names.GuardianMemoryFile(l.home))
	if o.Has("agentDownSince") || o.Value("x") != true {
		t.Fatal(js.MustStringify(o))
	}
}

func TestMemoryNotAnObjectStartsFresh(t *testing.T) {
	l := newLoop(t, func(h string, _ *fakePlatform) { writeFile(t, names.GuardianMemoryFile(h), `[1,2]`) })
	l.g.remember()
	if s := strings.Join(parseFile(t, names.GuardianMemoryFile(l.home)).Keys(), ","); s != "starts,bad" {
		t.Fatal(s)
	}
}

func TestRecoveryJournalKeepsUnknownFields(t *testing.T) {
	s := setupRollback(t)
	j, err := StartRollback(s.deps, from("3.16.3"), s.to)
	if err != nil {
		t.Fatal(err)
	}
	file := names.GuardianRecoveryFile(s.home)
	o := parseFile(t, file).Set("by", "node-guardian-4")
	writeFile(t, file, js.MustStringify(o))
	j = ReadRecovery(s.home)
	j.Step = "paused"
	if err := saveRecovery(s.home, j); err != nil {
		t.Fatal(err)
	}
	back := parseFile(t, file)
	if back.Value("by") != "node-guardian-4" || back.Value("step") != "paused" {
		t.Fatal(js.MustStringify(back))
	}
}
