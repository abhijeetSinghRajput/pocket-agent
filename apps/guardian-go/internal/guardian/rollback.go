package guardian

import (
	"os"
	"strconv"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/fingerprint"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
)

// Rollback steps (RollbackJournal['step']).
const (
	StepStart    = "start"
	StepPaused   = "paused"
	StepMoved    = "moved"
	StepRestored = "restored"
	StepVerified = "verified"
)

// RollbackTarget is RollbackTarget / RollbackJournal['to']: the verified last known good install.
type RollbackTarget struct {
	Dir         string `js:"dir"`
	Version     string `js:"version"`
	Fingerprint string `js:"fingerprint"`
}

// RollbackJournal is recovery.json (RollbackJournal in rollback.ts). Every step first checks the
// files on disk, so a rollback can run again after a crash at any point and still end with the
// known good version installed, or nothing changed.
type RollbackJournal struct {
	Op   string `js:"op"`
	Step string `js:"step"`
	// From is null when the installed version is unknown.
	From *string        `js:"from"`
	To   RollbackTarget `js:"to"`
	// Broken is where the broken install was moved.
	Broken    string `js:"broken"`
	StartedAt string `js:"startedAt"`
	// raw is the journal as read: properties this Guardian does not know are saved back
	// unchanged (rollback.ts saves the parsed object itself).
	raw *js.Object
}

// RollbackDeps is RollbackDeps (rollback.ts).
type RollbackDeps struct {
	Home     string
	Prefix   string
	NodePath string
	Log      func(msg string)
	// Now is ms since the epoch (default: the clock).
	Now func() int64
	// WaitMs is how long a starting agent may take to let go (default 45 s).
	WaitMs   int64
	Platform Platform
	// Sleep (default time.Sleep): the 1 s between lock looks.
	Sleep func(ms int64)
}

func (d RollbackDeps) now() int64 {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now().UnixMilli()
}

// RollbackResult is RollbackResult: OK with Version and From, or a Reason.
type RollbackResult struct {
	OK       bool
	Version  string
	From     *string
	Reason   string
	Restored bool
}

// ReadRecovery is readRecovery(home): the journal, or nil when there is none (or it is not a
// rollback).
func ReadRecovery(home string) *RollbackJournal {
	v, err := readJSONFile(names.GuardianRecoveryFile(home))
	if err != nil {
		return nil
	}
	o, ok := v.(*js.Object)
	if !ok || !js.StrictEqual(o.Value("op"), "rollback") {
		return nil
	}
	var j RollbackJournal
	if err := js.Unmarshal(o, &j); err != nil {
		return nil
	}
	j.raw = o
	return &j
}

func saveRecovery(home string, j *RollbackJournal) error {
	out, err := js.Overlay(j.raw, j)
	if err != nil {
		return err
	}
	return writeJSON(names.GuardianRecoveryFile(home), out)
}

// VersionRuns is versionRuns(nodePath, cliPath, expect, timeoutMs): `node cli.js --version`
// answers expect (20 s by default).
func VersionRuns(p Platform, nodePath, cliPath, expect string, timeout time.Duration) bool {
	if !exists(cliPath) {
		return false
	}
	r := p.ExecFile(nodePath, []string{cliPath, "--version"}, ExecOptions{Timeout: timeout})
	return r.Err == nil && js.Trim(r.Stdout) == expect
}

// StartRollback is startRollback(deps, from, to): the journal, saved at step "start".
func StartRollback(d RollbackDeps, from *string, to RollbackTarget) (*RollbackJournal, error) {
	now := d.now()
	j := &RollbackJournal{
		Op: "rollback", Step: StepStart, From: from, To: to,
		Broken:    names.Packages(d.Prefix).PkgDir + ".broken-" + strconv.FormatInt(now, 10),
		StartedAt: js.ISOString(now),
	}
	return j, saveRecovery(d.Home, j)
}

// RunRollback is runRollback(deps, j): runs (or resumes) a rollback to its end, under the
// `update` lock (an update running now wins).
func RunRollback(d RollbackDeps, j *RollbackJournal) RollbackResult {
	lock, _, err := d.Platform.AcquireLock(d.Home, RoleUpdate, "guardian")
	if err != nil {
		return RollbackResult{Reason: err.Error()}
	}
	if lock == nil {
		if j.Step == StepStart {
			_ = os.Remove(names.GuardianRecoveryFile(d.Home))
		}
		return RollbackResult{Reason: "an update is changing the install; left to it"}
	}
	defer lock.Release()
	return runRollbackLocked(d, j)
}

func fingerprintIs(dir, fp string) bool {
	sum, ok := fingerprint.PackageFingerprint(dir)
	return ok && sum == fp
}

func versionIs(dir, v string) bool {
	got, ok := fingerprint.PackageVersion(dir)
	return ok && got == v
}

func runRollbackLocked(d RollbackDeps, j *RollbackJournal) (res RollbackResult) {
	p := names.Packages(d.Prefix)
	pkgDir, cliPath := p.PkgDir, p.CLIPath
	done := func(r RollbackResult) RollbackResult {
		_ = os.Remove(names.GuardianRecoveryFile(d.Home))
		return r
	}
	sleep := d.Sleep
	if sleep == nil {
		sleep = func(ms int64) { time.Sleep(time.Duration(ms) * time.Millisecond) }
	}
	waitMs := d.WaitMs
	if waitMs == 0 {
		waitMs = 45_000
	}
	// A step that throws leaves the journal: the next tick (or the next Guardian) carries on.
	failed := func(err error) RollbackResult {
		d.Log("rollback step " + j.Step + " failed: " + err.Error())
		return RollbackResult{Reason: err.Error()}
	}
	step := func(s string) error {
		j.Step = s
		return saveRecovery(d.Home, j)
	}
	// A "stop" that keeps chats, as the version put back reads it.
	keepStopForTarget := func() error {
		dir := pkgDir
		if exists(j.To.Dir) {
			dir = j.To.Dir
		}
		if state.PackageKnowsKeepChatsState(dir) {
			return nil
		}
		changed, err := state.ForOlderRuntime(d.Home)
		if err != nil {
			return err
		}
		if changed {
			d.Log("the stop (chats kept) is recorded as " + j.To.Version + " reads it")
		}
		return nil
	}
	if j.Step == StepStart {
		// Nothing starts the agent while its files change (the supervisor honours the pause).
		if err := state.PauseStarts(d.Home, 10*60_000); err != nil {
			return failed(err)
		}
		if err := step(StepPaused); err != nil {
			return failed(err)
		}
	}
	if j.Step == StepPaused {
		// A starting agent gets a moment to fail; one that runs fine now means: nothing to fix.
		deadline := d.now() + waitMs
		for {
			l := d.Platform.QueryLock(d.Home, RoleAgent)
			if l.State == LockFree {
				break
			}
			if l.State == LockHeld && float64(d.now())-l.Info.Since > 60_000 {
				if err := state.ResumeStarts(d.Home); err != nil {
					return failed(err)
				}
				return done(RollbackResult{Reason: "the agent started fine meanwhile; nothing changed"})
			}
			if d.now() > deadline {
				if err := state.ResumeStarts(d.Home); err != nil {
					return failed(err)
				}
				return done(RollbackResult{Reason: "the agent did not stop; nothing changed"})
			}
			sleep(1_000)
		}
		if !exists(j.To.Dir) && !fingerprintIs(pkgDir, j.To.Fingerprint) {
			if err := state.ResumeStarts(d.Home); err != nil {
				return failed(err)
			}
			return done(RollbackResult{Reason: "the known good install is gone; nothing changed"})
		}
		if err := keepStopForTarget(); err != nil {
			return failed(err)
		}
		if exists(pkgDir) && !fingerprintIs(pkgDir, j.To.Fingerprint) {
			if err := os.Rename(pkgDir, j.Broken); err != nil {
				return failed(err)
			}
		}
		if err := step(StepMoved); err != nil {
			return failed(err)
		}
	}
	if j.Step == StepMoved {
		if err := keepStopForTarget(); err != nil {
			return failed(err)
		}
		if !exists(pkgDir) {
			if err := os.Rename(j.To.Dir, pkgDir); err != nil {
				return failed(err)
			}
		}
		if err := step(StepRestored); err != nil {
			return failed(err)
		}
	}
	if j.Step == StepRestored {
		ok := fingerprintIs(pkgDir, j.To.Fingerprint) && versionIs(pkgDir, j.To.Version) &&
			VersionRuns(d.Platform, d.NodePath, cliPath, j.To.Version, 20*time.Second)
		if !ok {
			// The known good install doesn't run here either: put the other one back as it was.
			if exists(j.Broken) {
				if exists(pkgDir) {
					if err := os.Rename(pkgDir, j.To.Dir); err != nil {
						return failed(err)
					}
				}
				if err := os.Rename(j.Broken, pkgDir); err != nil {
					return failed(err)
				}
			}
			if err := state.ResumeStarts(d.Home); err != nil {
				return failed(err)
			}
			return done(RollbackResult{Reason: "the known good version did not run; the installed one was put back"})
		}
		if err := step(StepVerified); err != nil {
			return failed(err)
		}
	}
	if j.Step == StepVerified {
		if js.Truthy(state.ReadDesiredState(d.Home).Value("pauseUntil")) {
			if err := state.ResumeStarts(d.Home); err != nil {
				return failed(err)
			}
		}
		from := "a broken install"
		if j.From != nil {
			from = *j.From
		}
		d.Log("rolled back from " + from + " to " + j.To.Version)
		return done(RollbackResult{OK: true, Version: j.To.Version, From: j.From})
	}
	return done(RollbackResult{Reason: "unknown step " + j.Step})
}
