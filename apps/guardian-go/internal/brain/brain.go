// Package brain is the Guardian's decisions: what it sees (a Snapshot) and what it remembers
// (Memory) give what to do (a Decision). A port of apps/local-agent/src/guardian/brain.ts; the
// rules, their order and every timer are the same (the contract fixture brain.json pins them).
//
// Rules, in order (the first that applies wins):
//  1. The user's intent comes first. Guardian turned off: it exits. Pocket Agent disconnected,
//     uninstalled or the PC revoked: it removes its own task and exits. Stopped on purpose: it
//     only watches. Supervision turned off: it never brings the supervisor task back.
//  2. A recovery a previous Guardian started and didn't finish is finished first.
//  3. The supervisor owns the agent. The Guardian only keeps the supervisor's task there and its
//     supervisor running, through Task Scheduler, after giving the task's own 1-minute
//     repetition time to do it. It never starts, stops or kills the agent.
//  4. An update that was cut short (starts paused, no update running) is finished: starts
//     resume if the installed version runs, else the verified last known good version is put
//     back.
//  5. Only when the agent can't run at all (its lock not held for minutes while the supervisor
//     tries, or a crash loop) does the Guardian roll back, and only to the verified last known
//     good version, at most once a day.
package brain

import (
	"math"
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// LockView is what a lock query says (LockView in brain.ts): state "free", "held" or
// "unresponsive".
type LockView struct {
	State   string  `js:"state"`
	PID     *int64  `js:"pid,omitempty"`
	Version *string `js:"version,omitempty"`
}

// PackageView describes an installed package folder. Version and Fingerprint are null when
// unknown.
type PackageView struct {
	Exists      bool    `js:"exists"`
	Version     *string `js:"version"`
	Fingerprint *string `js:"fingerprint"`
	// Runs: `node cli.js --version` answered with Version (checked only when needed).
	Runs *bool `js:"runs,omitempty"`
}

// BackupView is a `.previous` folder the safe update left (BackupView in brain.ts).
type BackupView struct {
	Exists      bool    `js:"exists"`
	Version     *string `js:"version"`
	Fingerprint *string `js:"fingerprint"`
	Runs        *bool   `js:"runs,omitempty"`
	Dir         string  `js:"dir"`
}

// Intent is the part of intent.json the brain reads.
type Intent struct {
	Supervision *string `js:"supervision,omitempty"`
	Guardian    *string `js:"guardian,omitempty"`
}

// Desired is the part of desired-state.json the brain reads (state "running" or "stopped").
type Desired struct {
	State      string  `js:"state"`
	Reason     *string `js:"reason,omitempty"`
	PauseUntil *string `js:"pauseUntil,omitempty"`
}

// TaskView is the supervisor's Task Scheduler task.
type TaskView struct {
	Installed bool    `js:"installed"`
	Status    *string `js:"status,omitempty"`
}

// Snapshot is what the Guardian sees on one tick (Snapshot in brain.ts).
type Snapshot struct {
	Now            int64    `js:"now"`
	Intent         Intent   `js:"intent"`
	Desired        Desired  `js:"desired"`
	Paired         bool     `js:"paired"`
	Agent          LockView `js:"agent"`
	Supervisor     LockView `js:"supervisor"`
	SupervisorTask TaskView `js:"supervisorTask"`
	// SupervisorScriptOK: the supervisor's script is there and is a supervisor we know.
	SupervisorScriptOK bool         `js:"supervisorScriptOk"`
	Installed          PackageView  `js:"installed"`
	Backups            []BackupView `js:"backups"`
	// UpdateRunning: an update (pocket-agent update / npm install into the prefix) runs now.
	UpdateRunning bool `js:"updateRunning"`
	// UpdateLocked: someone holds the `update` lock: hands off.
	UpdateLocked bool `js:"updateLocked"`
	// RecoveryPending: a recovery journal is there (a Guardian died during a recovery).
	RecoveryPending bool `js:"recoveryPending"`
}

// LastKnownGood is the version that ran stably, with its fingerprint.
type LastKnownGood struct {
	Version     string `js:"version"`
	Fingerprint string `js:"fingerprint"`
	At          int64  `js:"at"`
}

// Start is an agent process seen holding the lock: its PID, first and last seen.
type Start struct {
	PID   int64 `js:"pid"`
	First int64 `js:"first"`
	Last  int64 `js:"last"`
}

// Memory is what the Guardian remembers between ticks (Memory in brain.ts). Nil pointers are
// absent properties.
type Memory struct {
	LKG               *LastKnownGood `js:"lkg,omitempty"`
	AgentPID          *int64         `js:"agentPid,omitempty"`
	AgentSince        *int64         `js:"agentSince,omitempty"`
	Starts            []Start        `js:"starts"`
	AgentDownSince    *int64         `js:"agentDownSince,omitempty"`
	SupervisorDown    *int64         `js:"supervisorDownSince,omitempty"`
	PausedSince       *int64         `js:"pausedSince,omitempty"`
	LastTaskRun       *int64         `js:"lastTaskRun,omitempty"`
	LastTaskRegister  *int64         `js:"lastTaskRegister,omitempty"`
	LastScriptRestore *int64         `js:"lastScriptRestore,omitempty"`
	LastRollbackAt    *int64         `js:"lastRollbackAt,omitempty"`
	// Bad: versions rolled back from: never rolled back to, never counted as known good again.
	Bad []string `js:"bad"`
}

// Action kinds.
const (
	Exit                    = "exit"
	RemoveSelf              = "remove-self"
	ResumeRecovery          = "resume-recovery"
	RecordLKG               = "record-lkg"
	RestoreSupervisorScript = "restore-supervisor-script"
	RegisterSupervisorTask  = "register-supervisor-task"
	RunSupervisorTask       = "run-supervisor-task"
	ResumeStarts            = "resume-starts"
	CheckRuns               = "check-runs"
	Rollback                = "rollback"
)

// Action is one thing to do (the Action union of brain.ts). Which fields mean something depends
// on Kind: Reason for exit and remove-self, LKG for record-lkg, To / From / Why for rollback.
type Action struct {
	Kind   string
	Reason string
	LKG    *LastKnownGood
	To     *BackupView
	From   *string // null when the installed version is unknown
	Why    string
}

// JSValue is the action as brain.ts writes it.
func (a Action) JSValue() any {
	o := js.NewObject().Set("kind", a.Kind)
	switch a.Kind {
	case Exit, RemoveSelf:
		o.Set("reason", a.Reason)
	case RecordLKG:
		o.Set("lkg", a.LKG)
	case Rollback:
		o.Set("to", a.To)
		if a.From != nil {
			o.Set("from", *a.From)
		} else {
			o.Set("from", nil)
		}
		o.Set("why", a.Why)
	}
	return o
}

// Decision is the actions to take and what the health report says.
type Decision struct {
	Actions   []Action `js:"actions"`
	Condition string   `js:"condition"`
	Note      *string  `js:"note,omitempty"`
}

// MinRuntime is the first runtime that records the user's choices (intent.json) the Guardian
// acts on (MIN_RUNTIME).
const MinRuntime = "3.17.0"

// OlderThan is olderThan(a, b): a < b for versions like 3.16.2 / 3.17.1-p0test, comparing
// major.minor.patch with JavaScript's Number() (anything not a number counts as 0); a
// pre-release tag counts as its release.
func OlderThan(a, b string) bool {
	n := func(v string) []float64 {
		head, _, _ := strings.Cut(v, "-")
		var out []float64
		for _, x := range strings.Split(head, ".") {
			f := js.StringToNumber(x)
			if math.IsNaN(f) {
				f = 0
			}
			out = append(out, f)
		}
		return out
	}
	x, y := n(a), n(b)
	at := func(v []float64, i int) float64 {
		if i < len(v) {
			return v[i]
		}
		return 0
	}
	for i := 0; i < 3; i++ {
		if at(x, i) != at(y, i) {
			return at(x, i) < at(y, i)
		}
	}
	return false
}

// Timing is the brain's timers in milliseconds (TIMING in brain.ts).
type Timing struct {
	// StableMs: running this long with the same process: the installed version is known good.
	StableMs int64 `js:"stableMs"`
	// SupervisorGraceMs: the task repeats every minute; the Guardian waits longer than that.
	SupervisorGraceMs   int64 `js:"supervisorGraceMs"`
	TaskRunEveryMs      int64 `js:"taskRunEveryMs"`
	TaskRegisterEveryMs int64 `js:"taskRegisterEveryMs"`
	// AgentDownMs: no agent lock this long while the supervisor tries to start it: it can't run.
	AgentDownMs   int64 `js:"agentDownMs"`
	CrashWindowMs int64 `js:"crashWindowMs"`
	CrashStarts   int64 `js:"crashStarts"`
	// CrashLivedMs: a start that lived at least this long wasn't a crash at start.
	CrashLivedMs int64 `js:"crashLivedMs"`
	// InterruptedMs: paused with no update process this long: the update was cut short.
	InterruptedMs   int64 `js:"interruptedMs"`
	RollbackEveryMs int64 `js:"rollbackEveryMs"`
}

// DefaultTiming is TIMING.
var DefaultTiming = Timing{
	StableMs:            10 * 60_000,
	SupervisorGraceMs:   90_000,
	TaskRunEveryMs:      5 * 60_000,
	TaskRegisterEveryMs: 2 * 60_000,
	AgentDownMs:         3 * 60_000,
	CrashWindowMs:       10 * 60_000,
	CrashStarts:         4,
	CrashLivedMs:        60_000,
	InterruptedMs:       2 * 60_000,
	RollbackEveryMs:     24 * 60 * 60_000,
}

func isGoneForGood(reason string) bool {
	return reason == "disconnect" || reason == "uninstall" || reason == "revoked"
}

func ptr[T any](v T) *T { return &v }

func strEq(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// paused: !!pauseUntil && Date.parse(pauseUntil) > now.
func (s *Snapshot) paused() bool {
	p := s.Desired.PauseUntil
	return p != nil && *p != "" && js.DateParse(*p) > float64(s.Now)
}

// Observe is observe(mem, s, t): memory updated from what is seen now (the parts that don't
// depend on any decision). mem is not changed.
func Observe(mem Memory, s Snapshot, t Timing) Memory {
	m := mem
	m.Starts = append([]Start{}, mem.Starts...)
	m.Bad = append([]string{}, mem.Bad...)
	switch {
	case s.Agent.State == "held" && s.Agent.PID != nil && *s.Agent.PID != 0:
		pid := *s.Agent.PID
		if m.AgentPID == nil || *m.AgentPID != pid {
			m.AgentPID = ptr(pid)
			m.AgentSince = ptr(s.Now)
		}
		found := false
		for i := range m.Starts {
			if m.Starts[i].PID == pid {
				m.Starts[i].Last = s.Now
				found = true
				break
			}
		}
		if !found {
			m.Starts = append(m.Starts, Start{PID: pid, First: s.Now, Last: s.Now})
		}
		m.AgentDownSince = nil
	case s.Agent.State == "free":
		m.AgentPID = nil
		m.AgentSince = nil
		if m.AgentDownSince == nil {
			m.AgentDownSince = ptr(s.Now)
		}
	}
	kept := []Start{}
	for _, x := range m.Starts {
		if s.Now-x.Last < t.CrashWindowMs {
			kept = append(kept, x)
		}
	}
	m.Starts = kept
	// Time paused for an update, or while one holds the update lock, is not "the agent is down".
	if s.paused() || s.UpdateLocked {
		m.AgentDownSince = nil
		m.Starts = []Start{}
	}
	if s.Supervisor.State == "free" {
		if m.SupervisorDown == nil {
			m.SupervisorDown = ptr(s.Now)
		}
	} else {
		m.SupervisorDown = nil
	}
	if s.paused() {
		if m.PausedSince == nil {
			m.PausedSince = ptr(s.Now)
		}
	} else {
		m.PausedSince = nil
	}
	return m
}

// VerifiedBackup is verifiedBackup(s, m): the backup that is exactly the last known good
// install (same version and fingerprint), or nil.
func VerifiedBackup(s Snapshot, m Memory) *BackupView {
	if m.LKG == nil {
		return nil
	}
	for i := range s.Backups {
		b := s.Backups[i]
		if b.Exists && b.Version != nil && *b.Version == m.LKG.Version && b.Fingerprint != nil &&
			*b.Fingerprint == m.LKG.Fingerprint {
			return &b
		}
	}
	return nil
}

// containsDisabled is /disabled/i.test(s): without the u flag, /i folds ASCII letters only here
// (a dotted capital I, U+0130, is not "i").
func containsDisabled(s string) bool {
	const w = "disabled"
	for i := 0; i+len(w) <= len(s); i++ {
		ok := true
		for k := 0; k < len(w); k++ {
			c := s[i+k]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != w[k] {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

func orNow(p *int64, now int64) int64 {
	if p == nil {
		return now
	}
	return *p
}

func orZero(p *int64) int64 {
	if p == nil {
		return 0
	}
	return *p
}

// Decide is decide(m, s, t).
func Decide(m Memory, s Snapshot, t Timing) Decision {
	done := func(actions []Action, condition string, note ...string) Decision {
		if actions == nil {
			actions = []Action{}
		}
		d := Decision{Actions: actions, Condition: condition}
		if len(note) > 0 {
			d.Note = ptr(note[0])
		}
		return d
	}
	// 1. Intent.
	if s.Intent.Guardian == nil || *s.Intent.Guardian != "on" {
		return done([]Action{{Kind: Exit, Reason: "guardian-off"}}, "ok")
	}
	if s.Desired.State == "stopped" && s.Desired.Reason != nil && isGoneForGood(*s.Desired.Reason) {
		return done([]Action{{Kind: RemoveSelf, Reason: *s.Desired.Reason}}, "stopped-on-purpose")
	}
	// 2. An unfinished recovery.
	if s.UpdateLocked {
		return done(nil, "update-running")
	}
	if s.RecoveryPending {
		return done([]Action{{Kind: ResumeRecovery}}, "recovering")
	}
	// An older runtime doesn't record the user's choices: acting on them could undo one.
	if s.Installed.Exists && s.Installed.Version != nil && *s.Installed.Version != "" &&
		OlderThan(*s.Installed.Version, MinRuntime) {
		return done(nil, "runtime-too-old",
			"the installed "+*s.Installed.Version+" predates the Guardian ("+MinRuntime+")")
	}

	actions := []Action{}
	// Known good: the installed version has run with the same process for a while.
	iv, ifp := s.Installed.Version, s.Installed.Fingerprint
	if s.Agent.State == "held" && m.AgentSince != nil && s.Now-*m.AgentSince >= t.StableMs &&
		s.Installed.Exists && iv != nil && *iv != "" && ifp != nil && *ifp != "" &&
		strEq(s.Agent.Version, iv) && !contains(m.Bad, *iv) &&
		(m.LKG == nil || m.LKG.Fingerprint != *ifp || m.LKG.Version != *iv) {
		actions = append(actions, Action{Kind: RecordLKG, LKG: &LastKnownGood{Version: *iv, Fingerprint: *ifp, At: s.Now}})
	}

	if s.Desired.State == "stopped" {
		return done(actions, "stopped-on-purpose")
	}
	if !s.Paired {
		return done(actions, "not-paired")
	}

	// 3. The supervisor (only if the user wants supervision).
	if s.Supervisor.State == "free" {
		if s.Intent.Supervision == nil || *s.Intent.Supervision != "on" {
			return done(actions, "supervision-off")
		}
		down := s.Now - orNow(m.SupervisorDown, s.Now)
		if !s.SupervisorTask.Installed {
			if down >= 30_000 && s.Now-orZero(m.LastTaskRegister) >= t.TaskRegisterEveryMs {
				if !s.SupervisorScriptOK {
					actions = append(actions, Action{Kind: RestoreSupervisorScript})
				}
				actions = append(actions, Action{Kind: RegisterSupervisorTask}, Action{Kind: RunSupervisorTask})
			}
			return done(actions, "supervisor-task-missing")
		}
		status := ""
		if s.SupervisorTask.Status != nil {
			status = *s.SupervisorTask.Status
		}
		if containsDisabled(status) {
			// Turned off in Task Scheduler: a choice too. Reported, never undone.
			return done(actions, "supervisor-task-disabled")
		}
		if down >= t.SupervisorGraceMs && s.Now-orZero(m.LastTaskRun) >= t.TaskRunEveryMs {
			if !s.SupervisorScriptOK && s.Now-orZero(m.LastScriptRestore) >= t.TaskRunEveryMs {
				actions = append(actions, Action{Kind: RestoreSupervisorScript})
			}
			actions = append(actions, Action{Kind: RunSupervisorTask})
		}
		return done(actions, "supervisor-down")
	}

	// 4. An update in progress, or one that was cut short.
	if s.paused() {
		if s.UpdateRunning {
			return done(actions, "update-running")
		}
		if s.Now-orNow(m.PausedSince, s.Now) < t.InterruptedMs {
			return done(actions, "update-running")
		}
		if s.Installed.Runs == nil {
			return done(append(actions, Action{Kind: CheckRuns}), "update-interrupted")
		}
		if *s.Installed.Runs {
			return done(append(actions, Action{Kind: ResumeStarts}), "update-interrupted")
		}
		if to := VerifiedBackup(s, m); to != nil {
			return done(append(actions, Action{
				Kind: Rollback, To: to, From: s.Installed.Version,
				Why: "an update was cut short and the installed version does not run",
			}), "update-interrupted")
		}
		return done(actions, "needs-repair", "an update was cut short; no verified version to put back")
	}

	// 5. The agent itself.
	if s.Agent.State == "held" || s.Agent.State == "unresponsive" {
		// Unresponsive: the supervisor's job (it kills a hung agent).
		if !crashLoop(m, s, t) {
			return done(actions, "ok")
		}
	}
	downFor := s.Now - orNow(m.AgentDownSince, s.Now)
	looping := crashLoop(m, s, t)
	if !looping && downFor < t.AgentDownMs {
		return done(actions, "agent-starting")
	}
	condition := "agent-down"
	if looping {
		condition = "crash-loop"
	}
	to := VerifiedBackup(s, m)
	var installedVersion *string
	if s.Installed.Exists {
		installedVersion = s.Installed.Version
	}
	if to == nil {
		if m.LKG != nil {
			return done(actions, condition, "no verified last known good install to roll back to")
		}
		return done(actions, condition, "no version known good yet")
	}
	if installedVersion != nil && *installedVersion == m.LKG.Version && ifp != nil && *ifp == m.LKG.Fingerprint {
		// The known good version itself doesn't run: rolling back changes nothing.
		return done(actions, "needs-repair", "the last known good version itself does not start")
	}
	if m.LastRollbackAt != nil && s.Now-*m.LastRollbackAt < t.RollbackEveryMs {
		return done(actions, "needs-repair", "already rolled back once today")
	}
	why := "it has not started for minutes"
	if looping {
		why = "it crashes every time it starts"
	}
	return done(append(actions, Action{Kind: Rollback, To: to, From: installedVersion, Why: why}), condition)
}

// crashLoop: many starts recently, none of which lived long: a crash at start.
func crashLoop(m Memory, s Snapshot, t Timing) bool {
	n := int64(0)
	lived := false
	for _, x := range m.Starts {
		if s.Now-x.First >= t.CrashWindowMs {
			continue
		}
		n++
		if x.Last-x.First >= t.CrashLivedMs ||
			(s.Agent.PID != nil && x.PID == *s.Agent.PID && s.Now-x.First >= t.CrashLivedMs) {
			lived = true
		}
	}
	return n >= t.CrashStarts && !lived
}

func contains(xs []string, v string) bool {
	for _, x := range xs {
		if x == v {
			return true
		}
	}
	return false
}
