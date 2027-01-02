package contract

import (
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
)

// lock-name.json (files.ts lockNameFixture): {address: lockAddress(home, role), resolvedLower},
// compared as exact text.
func TestLockName(t *testing.T) {
	runRaw(t, "lock-name", func(t *testing.T, c Case, _ any) {
		in := obj(t, c.Input)
		home, role := str(t, in, "home"), str(t, in, "role")
		want := obj(t, c.Expect)
		if got, w := names.LockAddress(home, role), str(t, want, "address"); got != w {
			t.Errorf("address %q, want %q", got, w)
		}
		if got, w := names.ResolvedLower(home), str(t, want, "resolvedLower"); got != w {
			t.Errorf("resolvedLower %q, want %q", got, w)
		}
	})
}

// task-name.json (files.ts taskNameFixture): guardianTaskName(home, defaultHome), exact text.
func TestTaskName(t *testing.T) {
	runRaw(t, "task-name", func(t *testing.T, c Case, _ any) {
		in := obj(t, c.Input)
		got := names.GuardianTaskName(str(t, in, "home"), str(t, in, "defaultHome"))
		if want, _ := c.Expect.(string); got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	})
}

// check-task-action.json (files.ts checkTaskActionFixture).
func TestCheckTaskAction(t *testing.T) {
	run(t, "check-task-action", func(t *testing.T, input, _ any) any {
		in := obj(t, input)
		rt, _ := in.Value("runtimeNodePath").(string)
		return names.CheckTaskAction(in.Value("action"),
			names.TaskTrust{NodePath: str(t, in, "nodePath"), Home: str(t, in, "home"), RuntimeNodePath: rt},
			str(t, in, "systemRoot"))
	})
}
