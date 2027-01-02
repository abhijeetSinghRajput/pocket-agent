package guardian

// Scenarios of apps/local-agent/test/guardian-rollback.test.ts.

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/fingerprint"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
)

type rbSetup struct {
	home string
	p    names.PackagePaths
	to   RollbackTarget
	deps RollbackDeps
	fp   *fakePlatform
}

func setupRollback(t *testing.T) rbSetup {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	prefix := filepath.Join(root, "npm")
	p := names.Packages(prefix)
	pkg(t, p.PkgDir, "3.16.3", false)  // the new version: crashes
	pkg(t, p.Previous, "3.16.2", true) // the known good one
	writeFile(t, filepath.Join(home, "config.json"), `{"deviceId":"x"}`)
	writeFile(t, filepath.Join(home, "credentials.dpapi"), "SECRET")
	fp, _ := fingerprint.PackageFingerprint(p.Previous)
	f := newFakePlatform()
	return rbSetup{home: home, p: p, to: RollbackTarget{Dir: p.Previous, Version: "3.16.2", Fingerprint: fp}, fp: f,
		deps: RollbackDeps{Home: home, Prefix: prefix, NodePath: nodePath, Log: func(string) {}, WaitMs: 2_000, Platform: f}}
}

func untouched(t *testing.T, home string) bool {
	return readFile(t, filepath.Join(home, "config.json")) == `{"deviceId":"x"}` &&
		readFile(t, filepath.Join(home, "credentials.dpapi")) == "SECRET"
}

func version(dir string) string { v, _ := fingerprint.PackageVersion(dir); return v }

func from(s string) *string { return &s }

func TestRollbackPutsItBack(t *testing.T) {
	s := setupRollback(t)
	j, err := StartRollback(s.deps, from("3.16.3"), s.to)
	if err != nil {
		t.Fatal(err)
	}
	r := RunRollback(s.deps, j)
	if !r.OK || r.Version != "3.16.2" || *r.From != "3.16.3" {
		t.Fatalf("%+v", r)
	}
	if version(s.p.PkgDir) != "3.16.2" || !fingerprintIs(s.p.PkgDir, s.to.Fingerprint) || !exists(j.Broken) {
		t.Fatal("not put back")
	}
	if exists(names.GuardianRecoveryFile(s.home)) || state.ReadDesiredState(s.home).Has("pauseUntil") || !untouched(t, s.home) {
		t.Fatal("left something")
	}
	if s.fp.QueryLock(s.home, RoleUpdate).State != LockFree {
		t.Fatal("update lock kept")
	}
}

func TestRollbackJournalFormat(t *testing.T) {
	s := setupRollback(t)
	j, _ := StartRollback(s.deps, nil, s.to)
	text := readFile(t, names.GuardianRecoveryFile(s.home))
	want := js.MustStringify(js.NewObject().Set("op", "rollback").Set("step", "start").Set("from", nil).
		Set("to", js.NewObject().Set("dir", s.to.Dir).Set("version", "3.16.2").Set("fingerprint", s.to.Fingerprint)).
		Set("broken", j.Broken).Set("startedAt", j.StartedAt))
	got, _ := js.Parse(text)
	if js.MustStringify(got) != want || text[:4] != "{\n  " {
		t.Fatalf("%s\n%s", text, want)
	}
	if r := ReadRecovery(s.home); r == nil || r.From != nil || r.To != s.to {
		t.Fatal(r)
	}
}

func TestRollbackResumedAfterEachStep(t *testing.T) {
	for _, crashedAt := range []string{StepPaused, StepMoved, StepRestored} {
		t.Run(crashedAt, func(t *testing.T) {
			s := setupRollback(t)
			j, _ := StartRollback(s.deps, from("3.16.3"), s.to)
			_ = state.PauseStarts(s.home, 10*60_000)
			if crashedAt == StepMoved || crashedAt == StepRestored {
				_ = os.Rename(s.p.PkgDir, j.Broken)
			}
			if crashedAt == StepRestored {
				_ = os.Rename(s.p.Previous, s.p.PkgDir)
			}
			j.Step = crashedAt
			writeFile(t, names.GuardianRecoveryFile(s.home), js.MustStringify(j))
			r := RunRollback(s.deps, ReadRecovery(s.home))
			if !r.OK || r.Version != "3.16.2" || version(s.p.PkgDir) != "3.16.2" || !exists(j.Broken) {
				t.Fatalf("%+v", r)
			}
			if exists(names.GuardianRecoveryFile(s.home)) || state.ReadDesiredState(s.home).Has("pauseUntil") || !untouched(t, s.home) {
				t.Fatal("left something")
			}
		})
	}
}

func TestRollbackTargetThatDoesNotRunPutsTheInstalledOneBack(t *testing.T) {
	s := setupRollback(t)
	writeFile(t, filepath.Join(s.p.Previous, "dist", "cli.js"), "process.exit(5);")
	fp, _ := fingerprint.PackageFingerprint(s.p.Previous)
	to := s.to
	to.Fingerprint = fp
	j, _ := StartRollback(s.deps, from("3.16.3"), to)
	r := RunRollback(s.deps, j)
	if r.OK || r.Reason != "the known good version did not run; the installed one was put back" {
		t.Fatalf("%+v", r)
	}
	if version(s.p.PkgDir) != "3.16.3" || version(s.p.Previous) != "3.16.2" || state.ReadDesiredState(s.home).Has("pauseUntil") {
		t.Fatal("not as it was")
	}
}

func TestRollbackTargetGoneChangesNothing(t *testing.T) {
	s := setupRollback(t)
	_ = os.RemoveAll(s.p.Previous)
	j, _ := StartRollback(s.deps, from("3.16.3"), s.to)
	r := RunRollback(s.deps, j)
	if r.OK || r.Reason != "the known good install is gone; nothing changed" || version(s.p.PkgDir) != "3.16.3" {
		t.Fatalf("%+v", r)
	}
}

func TestRollbackNeverWhileAnUpdateChangesTheInstall(t *testing.T) {
	s := setupRollback(t)
	s.fp.setLock(RoleUpdate, Held(RoleUpdate, 9, "test-update"))
	j, _ := StartRollback(s.deps, from("3.16.3"), s.to)
	r := RunRollback(s.deps, j)
	if r.OK || r.Reason != "an update is changing the install; left to it" {
		t.Fatalf("%+v", r)
	}
	if version(s.p.PkgDir) != "3.16.3" || version(s.p.Previous) != "3.16.2" || exists(names.GuardianRecoveryFile(s.home)) {
		t.Fatal("changed")
	}
}

func TestRollbackAgentThatStartedFineMeanwhile(t *testing.T) {
	s := setupRollback(t)
	l := Held(RoleAgent, 7, "3.16.3")
	l.Info.Since = float64(nowMs() - 120_000)
	s.fp.setLock(RoleAgent, l)
	j, _ := StartRollback(s.deps, from("3.16.3"), s.to)
	if r := RunRollback(s.deps, j); r.OK || r.Reason != "the agent started fine meanwhile; nothing changed" {
		t.Fatalf("%+v", r)
	}
	if version(s.p.PkgDir) != "3.16.3" || state.ReadDesiredState(s.home).Has("pauseUntil") {
		t.Fatal("changed")
	}
}

func TestRollbackKeepsAKeepChatsStopReadableByTheOlderVersion(t *testing.T) {
	s := setupRollback(t)
	if _, err := state.SetDesiredStopped(s.home, "user_stop", true); err != nil {
		t.Fatal(err)
	}
	var logs []string
	s.deps.Log = func(m string) { logs = append(logs, m) }
	j, _ := StartRollback(s.deps, from("3.16.3"), s.to)
	if r := RunRollback(s.deps, j); !r.OK {
		t.Fatalf("%+v", r)
	}
	if raw, _ := state.RawDesiredState(s.home); raw != "stopped" || !contains(logs, "the stop (chats kept) is recorded as 3.16.2 reads it") {
		t.Fatal(raw, logs)
	}
}
