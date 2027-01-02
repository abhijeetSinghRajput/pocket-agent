package guardian

import (
	"crypto/ed25519"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/brain"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/fingerprint"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// Version is GUARDIAN_VERSION (main.ts): the Go Guardian reproduces this release of the
// TypeScript Guardian (the API and the app read it as such).
const Version = "1.2.2"

// TimingEnv is the environment variable of test timing (tests only, loopback API only).
const TimingEnv = "POCKET_AGENT_GUARDIAN_TIMING"

// Options are what the Guardian process runs with. Nil seams default to the real ones.
type Options struct {
	Home     string
	Platform Platform
	HTTP     HTTPDoer
	// LookupEnv is os.LookupEnv.
	LookupEnv func(string) (string, bool)
	// Now is ms since the epoch.
	Now func() int64
	// Sleep is the wait between ticks.
	Sleep func(ms int64)
	// Exit is process.exit (os.Exit).
	Exit func(code int)
	// PID is process.pid.
	PID int64
	// Actions overrides parts of the remote actions' context (tests): seams only.
	Actions func(*ActionContext)
}

// timingOverride is overrideLoaded (main.ts): <home>/guardian/test-timing.json or
// POCKET_AGENT_GUARDIAN_TIMING, honoured only with a loopback API; ignored names the source.
type timingOverride struct {
	timing  brain.Timing
	tickMs  int64
	ignored string
	// nodeProbeMs: the least time between two `node --version` probes of guardian.json's node.
	nodeProbeMs int64
}

func loadTiming(home string, lookup func(string) (string, bool)) timingOverride {
	out := timingOverride{timing: brain.DefaultTiming, tickMs: 30_000, nodeProbeMs: nodeProbeGapMs}
	file := winpath.Join(home, "guardian", "test-timing.json")
	env, hasEnv := lookup(TimingEnv)
	present := ""
	if hasEnv {
		present = TimingEnv
	} else if exists(file) {
		present = "test-timing.json"
	}
	if present == "" {
		return out
	}
	if !TestOverridesAllowed(home, nil, "") {
		out.ignored = present
		return out
	}
	text := env
	if !hasEnv {
		b, err := os.ReadFile(file)
		if err != nil {
			return out
		}
		text = js.DecodeUTF8(b)
	}
	v, err := js.Parse(text)
	if err != nil {
		return out
	}
	o, ok := v.(*js.Object)
	if !ok {
		return out
	}
	t := &out.timing
	for k, p := range map[string]*int64{
		"stableMs": &t.StableMs, "supervisorGraceMs": &t.SupervisorGraceMs, "taskRunEveryMs": &t.TaskRunEveryMs,
		"taskRegisterEveryMs": &t.TaskRegisterEveryMs, "agentDownMs": &t.AgentDownMs, "crashWindowMs": &t.CrashWindowMs,
		"crashStarts": &t.CrashStarts, "crashLivedMs": &t.CrashLivedMs, "interruptedMs": &t.InterruptedMs,
		"rollbackEveryMs": &t.RollbackEveryMs, "tickMs": &out.tickMs, "nodeProbeMs": &out.nodeProbeMs,
	} {
		if n, ok := o.Value(k).(float64); ok {
			*p = int64(n)
		}
	}
	return out
}

// Guardian is the Guardian process (main() in main.ts): its state between ticks.
type Guardian struct {
	home   string
	p      Platform
	http   HTTPDoer
	now    func() int64
	sleep  func(ms int64)
	exitFn func(int)
	pid    int64
	timing timingOverride

	lock    Lock
	actions *Actions

	mu  sync.Mutex
	cfg *Config
	mem brain.Memory
	// memRaw is memory.json as read: its properties brain.Memory does not know are written
	// back unchanged (the Node Guardian spreads the file, so switching back loses nothing).
	memRaw      *js.Object
	key         ed25519.PrivateKey // nil: not loaded (undefined) or none
	keyLoaded   bool
	checkedRuns *bool
	lastTick    int64
	lastLine    string
	// node: this PC's Node as the tick sees it (the automatic provision-runtime trigger).
	node nodeWatch
	// syncProvision: the automatic provisioning runs inside the tick (tests).
	syncProvision bool
	// chatsNote: hosted chats the runtime doesn't show (refreshChats, 3.18.3); checked at most
	// once a minute in the background (syncChats: inside the tick, tests).
	chatsNote      string
	chatsCheckedAt int64
	syncChats      bool
	prints         map[string]printEntry

	latch *RevocationLatch
	muted *MutedChannel

	beatMu        sync.Mutex
	beating       bool
	nextBeat      int64
	lastHealth    *Health
	lastCondition string
	lastOutcome   string
	exited        bool
}

type printEntry struct {
	key   string
	value *string
}

// New is the start of main(): nil when the Guardian is not installed (no readable guardian.json).
func New(o Options) *Guardian {
	home := winpath.Resolve(o.Home)
	cfg := ReadConfig(home)
	if cfg == nil {
		return nil
	}
	g := &Guardian{home: home, p: o.Platform, http: o.HTTP, now: o.Now, sleep: o.Sleep, exitFn: o.Exit, pid: o.PID,
		cfg: cfg, latch: NewRevocationLatch(60_000), muted: NewMutedChannel(5), prints: map[string]printEntry{}}
	if g.p == nil {
		g.p = Unimplemented{}
	}
	if g.http == nil {
		g.http = http.DefaultClient
	}
	if g.now == nil {
		g.now = func() int64 { return time.Now().UnixMilli() }
	}
	if g.sleep == nil {
		g.sleep = func(ms int64) { time.Sleep(time.Duration(ms) * time.Millisecond) }
	}
	if g.exitFn == nil {
		g.exitFn = os.Exit
	}
	if g.pid == 0 {
		g.pid = int64(os.Getpid())
	}
	lookup := o.LookupEnv
	if lookup == nil {
		lookup = os.LookupEnv
	}
	g.timing = loadTiming(home, lookup)
	g.lastTick = g.now()
	g.mem = brain.Memory{Starts: []brain.Start{}, Bad: []string{}}
	if v, err := readJSONFile(names.GuardianMemoryFile(home)); err == nil {
		var m brain.Memory
		if o, isObj := v.(*js.Object); isObj && js.Unmarshal(v, &m) == nil {
			// {starts: [], bad: [], ...file}: the defaults' places come first.
			g.memRaw = js.NewObject().Set("starts", js.Undefined).Set("bad", js.Undefined).Assign(o)
			if m.Starts == nil {
				m.Starts = []brain.Start{}
			}
			if m.Bad == nil {
				m.Bad = []string{}
			}
			g.mem = m
		}
	}
	return g
}

// Log is log(level, msg): <home>/guardian/guardian.log.
func (g *Guardian) Log(level, msg string) {
	appendCapped(names.GuardianLogFile(g.home), logLine(g.now(), level, msg))
}

// Event is event(kind, detail): <home>/guardian/state/events.jsonl.
func (g *Guardian) Event(kind string, detail *js.Object) {
	appendCapped(names.GuardianEventsFile(g.home), eventLine(g.now(), kind, detail))
}

// Memory is the memory now (tests).
func (g *Guardian) Memory() brain.Memory {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.mem
}

func (g *Guardian) config() *Config {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.cfg
}

// rememberLocked is remember(): memory.json (g.mu held).
func (g *Guardian) rememberLocked() {
	out, err := js.Overlay(g.memRaw, g.mem)
	if err == nil {
		err = writeJSON(names.GuardianMemoryFile(g.home), out)
	}
	if err != nil {
		g.Log("error", "guardian: "+err.Error())
	}
}

func (g *Guardian) remember() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.rememberLocked()
}

// Start is the part of main() after the config: the guardian lock, the start line, the remote
// actions. ok is false when another Guardian guards this home (or the lock can't be had).
func (g *Guardian) Start(o Options) (bool, error) {
	lock, _, err := g.p.AcquireLock(g.home, RoleGuardian, Version)
	if err != nil {
		return false, err
	}
	if lock == nil {
		return false, nil // another Guardian guards this home
	}
	g.lock = lock
	g.Log("info", "guardian "+Version+" started (PID "+strconv.FormatInt(g.pid, 10)+", home "+g.home+")")
	if g.timing.ignored != "" {
		g.Log("warn", g.timing.ignored+" ignored: test overrides are honoured only when the API is a loopback URL")
	}
	a, err := g.newActions(o)
	if err != nil {
		return true, err
	}
	g.actions = a
	a.Repairs.ResumeRuntimeSwitch()
	return true, nil
}

// nodeConditionYields: brain conditions a node-missing report does not replace.
var nodeConditionYields = map[string]bool{"stopped-on-purpose": true, "update-running": true, "recovering": true,
	"not-paired": true}

// Run is main(): ticks until an exit. It returns the process's exit code (0 when nothing to
// guard or another Guardian guards this home).
func Run(o Options) int {
	g := New(o)
	if g == nil {
		return 0 // not installed (or its config is gone): nothing to guard
	}
	ok, err := g.Start(o)
	if err != nil {
		g.Log("error", "guardian: "+err.Error())
		return 1
	}
	if !ok {
		return 0
	}
	go func() {
		defer g.recoverTo("remote actions stopped: ")
		g.actions.Run()
	}()
	for {
		started := g.now()
		h, exit := g.Tick()
		if exit {
			g.mu.Lock()
			g.rememberLocked()
			g.mu.Unlock()
			g.lock.Release()
			return 0
		}
		if h != nil {
			go g.Beat(h)
		}
		wait := g.timing.tickMs - (g.now() - started)
		if wait < 1_000 {
			wait = 1_000
		}
		g.sleep(wait)
	}
}

// recoverTo logs a panic (process.on('uncaughtException')): the Guardian keeps going.
func (g *Guardian) recoverTo(prefix string) {
	if p := recover(); p != nil {
		g.Log("error", prefix+fmt.Sprint(p)+"\n"+string(debug.Stack()))
	}
}

// lockView is lockView(l).
func lockView(l LockState) LockView {
	if l.State == LockHeld {
		pid, v := l.Info.PID, l.Info.Version
		return LockView{State: LockHeld, PID: &pid, Version: &v}
	}
	return LockView{State: l.State}
}

func ptr[T any](v T) *T { return &v }

func strPtr(s string, ok bool) *string {
	if !ok {
		return nil
	}
	return &s
}

// cachedPrint is cachedPrint(dir): fingerprints cached by the files' size and time.
func (g *Guardian) cachedPrint(dir string) *string {
	stamp := func(p string) string {
		st, err := os.Stat(p)
		if err != nil {
			return "-"
		}
		return strconv.FormatInt(st.Size(), 10) + ":" + strconv.FormatInt(st.ModTime().UnixNano(), 10)
	}
	key := stamp(filepath.Join(dir, "package.json")) + "|" + stamp(filepath.Join(dir, "dist", "cli.js")) + "|" +
		stamp(filepath.Join(dir, "dist")) + "|" + stamp(filepath.Join(dir, "node_modules", ".package-lock.json"))
	g.mu.Lock()
	hit, ok := g.prints[dir]
	g.mu.Unlock()
	if ok && hit.key == key {
		return hit.value
	}
	v := strPtr(fingerprint.PackageFingerprint(dir))
	g.mu.Lock()
	g.prints[dir] = printEntry{key, v}
	g.mu.Unlock()
	return v
}

var (
	previousRe  = regexp.MustCompile(`^pocket-agent\.previous(-[0-9]+)?$`)
	cliUpdateRe = regexp.MustCompile(`cli\.js"?\s+update(\s|$)`)
	npmCliRe    = regexp.MustCompile(`npm-cli\.js`)
	installWord = regexp.MustCompile(`\binstall\b`)
	pocketAgent = regexp.MustCompile(`pocket-agent`)
)

func credentialsFile(home string) string {
	if runtime.GOOS == "windows" {
		return winpath.Join(home, "credentials.dpapi")
	}
	return winpath.Join(home, "credentials")
}

// pairing is config.json's {deviceId, apiUrl, revokedAt} (readPairing).
type pairing struct {
	deviceID, apiURL string
	revoked          bool
}

func readPairing(home string) pairing {
	v, err := readJSONFile(winpath.Join(home, "config.json"))
	if err != nil {
		return pairing{}
	}
	d, _ := prop(v, "deviceId").(string)
	u, _ := prop(v, "apiUrl").(string)
	return pairing{deviceID: d, apiURL: u, revoked: js.Truthy(prop(v, "revokedAt"))}
}

// snapshot is snapshot(): what the Guardian sees on this tick.
func (g *Guardian) snapshot() brain.Snapshot {
	g.mu.Lock()
	if c := ReadConfig(g.home); c != nil {
		g.cfg = c
	}
	cfg := g.cfg
	checkedRuns := g.checkedRuns
	g.mu.Unlock()
	pk := names.Packages(cfg.Prefix)
	desired := state.ReadDesiredState(g.home)
	agent, supervisor := g.p.QueryLock(g.home, RoleAgent), g.p.QueryLock(g.home, RoleSupervisor)
	supDown := supervisor.State == LockFree
	ours := winpath.Join(names.GuardianSlotDir(g.home, cfg.Slot), "supervisor.js")
	now := g.now()
	paused := state.StartsPaused(desired, now)
	backups := []brain.BackupView{}
	root := filepath.Dir(pk.PkgDir)
	if entries, err := os.ReadDir(root); err == nil {
		for _, e := range entries {
			if !previousRe.MatchString(e.Name()) {
				continue
			}
			dir := winpath.Join(root, e.Name())
			backups = append(backups, brain.BackupView{Dir: dir, Exists: true,
				Version: strPtr(fingerprint.PackageVersion(dir)), Fingerprint: g.cachedPrint(dir)})
		}
	}
	updateRunning := false
	if paused {
		for _, p := range g.p.ProcessTable() {
			if p.PID != g.pid && ((cliUpdateRe.MatchString(p.Cmd) && strings.Contains(p.Cmd, cfg.Prefix)) ||
				(npmCliRe.MatchString(p.Cmd) && installWord.MatchString(p.Cmd) && pocketAgent.MatchString(p.Cmd))) {
				updateRunning = true
			}
		}
	}
	pair := readPairing(g.home)
	paired := false
	if v, err := readJSONFile(winpath.Join(g.home, "config.json")); err == nil && v != nil {
		paired = !pair.revoked && exists(credentialsFile(g.home))
	}
	in := state.ReadIntent(g.home)
	s := brain.Snapshot{
		Now:        now,
		Intent:     brain.Intent{Supervision: in.Supervision, Guardian: in.Guardian},
		Paired:     paired,
		Agent:      lockView(agent),
		Supervisor: lockView(supervisor),
		// Asking Task Scheduler costs a process: only when the supervisor is down.
		SupervisorTask: brain.TaskView{Installed: true},
		Installed: brain.PackageView{
			Exists: exists(pk.CLIPath), Version: strPtr(fingerprint.PackageVersion(pk.PkgDir)),
			Fingerprint: g.cachedPrint(pk.PkgDir), Runs: checkedRuns,
		},
		Backups:         backups,
		UpdateRunning:   updateRunning,
		UpdateLocked:    g.p.QueryLock(g.home, RoleUpdate).State != LockFree,
		RecoveryPending: exists(names.GuardianRecoveryFile(g.home)),
	}
	s.Desired.State, _ = desired.Value("state").(string)
	if r, ok := desired.Value("reason").(string); ok && r != "" {
		s.Desired.Reason = &r
	}
	if p, ok := desired.Value("pauseUntil").(string); ok && p != "" {
		s.Desired.PauseUntil = &p
	}
	s.SupervisorScriptOK = true
	if supDown {
		ts := g.p.Task(cfg.SupervisorTask).Status()
		s.SupervisorTask = brain.TaskView{Installed: ts.Installed}
		if ts.Status != "" {
			s.SupervisorTask.Status = &ts.Status
		}
		h := sha256File(SupervisorScript(g.home))
		s.SupervisorScriptOK = h != "" && (h == sha256File(winpath.Join(pk.PkgDir, "dist", "supervisor.js")) || h == sha256File(ours))
	}
	return s
}

// health is health(s, condition, note, hosts): health.json.
func (g *Guardian) health(s brain.Snapshot, condition string, note *string, hosts int) *Health {
	g.refreshChats()
	note = g.withChatsNote(note)
	var disk *int64
	if free, _, err := g.p.DiskSpace(g.home); err == nil {
		disk = ptr(int64(jsRound(free / 1048576)))
	}
	g.mu.Lock()
	var lkg *HealthLKG
	if g.mem.LKG != nil {
		lkg = &HealthLKG{Version: g.mem.LKG.Version, At: js.ISOString(g.mem.LKG.At)}
	}
	g.mu.Unlock()
	h := &Health{
		Schema: 1, At: js.ISOString(s.Now), Guardian: HealthGuardian{Version: Version, PID: ptr(g.pid)},
		Condition: condition, Desired: s.Desired, Agent: s.Agent, Supervisor: s.Supervisor,
		Installed: HealthInstalled{Version: s.Installed.Version}, LastKnownGood: lkg, SessionHosts: hosts, DiskFreeMb: disk,
	}
	if note != nil && *note != "" {
		h.Note = note
	}
	if err := writeJSON(names.GuardianHealthFile(g.home), h); err != nil {
		g.Log("error", "guardian tick: "+err.Error())
	}
	g.beatMu.Lock()
	g.lastHealth = h
	g.beatMu.Unlock()
	return h
}

// liveHostCount is liveHosts(home).length: session hosts that really run (process alive, pipe
// held), not their info files: a crashed one leaves its file.
func (g *Guardian) liveHostCount() int { return len(g.liveHosts()) }

// Tick is one turn of main()'s loop: the health it wrote (for the heartbeat), or exit when the
// Guardian must stop (its memory is then saved by the caller).
func (g *Guardian) Tick() (h *Health, exit bool) {
	defer func() {
		if p := recover(); p != nil {
			g.Log("error", "guardian tick: "+fmt.Sprint(p))
			h, exit = nil, false
		}
	}()
	started := g.now()
	t := g.timing
	g.mu.Lock()
	// Back from sleep: what was "down since" before is not evidence of anything now.
	back := 3 * t.tickMs
	if back < 120_000 {
		back = 120_000
	}
	if started-g.lastTick > back {
		g.mem.AgentDownSince, g.mem.SupervisorDown, g.mem.PausedSince = nil, nil, nil
		g.mem.Starts = []brain.Start{}
	}
	g.lastTick = started
	g.mu.Unlock()

	s := g.snapshot()
	g.mu.Lock()
	g.mem = brain.Observe(g.mem, s, t.timing)
	d := brain.Decide(g.mem, s, t.timing)
	g.mu.Unlock()
	for _, a := range d.Actions {
		if a.Kind == brain.CheckRuns {
			if _, err := g.act(a, s); err != nil {
				g.Log("error", "guardian tick: "+err.Error())
				return nil, false
			}
			s = g.snapshot()
			g.mu.Lock()
			d = brain.Decide(g.mem, s, t.timing)
			g.mu.Unlock()
			break
		}
	}
	for _, a := range d.Actions {
		if a.Kind == brain.CheckRuns {
			continue
		}
		ex, err := g.act(a, s)
		if err != nil {
			g.Log("error", "guardian tick: "+err.Error())
			return nil, false
		}
		if ex {
			return nil, true
		}
	}
	// This PC's Node: reported (and, when it stays broken, provisioned) beside the brain's view.
	if cond, note := g.watchNode(triggerView(g.home, s.Supervisor.State == LockFree)); cond != "" &&
		!nodeConditionYields[d.Condition] {
		d.Condition, d.Note = cond, &note
	}
	g.mu.Lock()
	if s.Desired.PauseUntil == nil {
		g.checkedRuns = nil
	}
	line := d.Condition
	if d.Note != nil && *d.Note != "" {
		line += " (" + *d.Note + ")"
	}
	changed := line != g.lastLine
	g.lastLine = line
	g.mu.Unlock()
	if changed {
		g.Log("info", "state: "+line)
	}
	h = g.health(s, d.Condition, d.Note, g.liveHostCount())
	g.remember()
	return h, false
}

// act is act(a, s): one decided action; true when the Guardian must exit.
func (g *Guardian) act(a brain.Action, s brain.Snapshot) (bool, error) {
	cfg := g.config()
	switch a.Kind {
	case brain.Exit:
		g.Log("info", "guardian turned off: exiting")
		return true, nil
	case brain.RemoveSelf:
		what := "disconnected"
		switch a.Reason {
		case "revoked":
			what = "removed from the account"
		case "uninstall":
			what = "uninstalled"
		}
		g.Log("info", "Pocket Agent was "+what+": removing the Guardian task and exiting")
		g.Event("removed-self", js.NewObject().Set("reason", a.Reason))
		_, _ = g.p.Task(cfg.GuardianTask).Remove()
		return true, nil
	case brain.RecordLKG:
		g.mu.Lock()
		lkg := *a.LKG
		g.mem.LKG = &lkg
		g.mu.Unlock()
		g.Log("info", "last known good: "+a.LKG.Version)
		g.Event("last-known-good", js.NewObject().Set("version", a.LKG.Version))
		return false, nil
	case brain.RestoreSupervisorScript:
		g.mu.Lock()
		g.mem.LastScriptRestore = ptr(s.Now)
		g.mu.Unlock()
		pk := names.Packages(cfg.Prefix)
		fromPkg := winpath.Join(pk.PkgDir, "dist", "supervisor.js")
		ours := winpath.Join(names.GuardianSlotDir(g.home, cfg.Slot), "supervisor.js")
		source := ours
		if (s.Installed.Runs == nil || *s.Installed.Runs) && exists(fromPkg) {
			source = fromPkg
		}
		if !exists(source) {
			g.Log("warn", "no good supervisor code to restore")
			return false, nil
		}
		if err := copyAtomic(source, SupervisorScript(g.home)); err != nil {
			return false, err
		}
		from := "the installed package"
		if source == ours {
			from = "the Guardian's copy"
		}
		g.Log("info", "restored the supervisor's code from "+from)
		g.Event("restored-supervisor-script", nil)
		return false, nil
	case brain.RegisterSupervisorTask:
		g.mu.Lock()
		g.mem.LastTaskRegister = ptr(s.Now)
		g.mu.Unlock()
		if !supervisorConfigOK(g.home) {
			g.Log("warn", "supervisor task missing, and no supervisor.json for it to start the agent with")
			return false, nil
		}
		// Only an action the runtime itself would write: a tampered guardian.json registers nothing.
		chk := names.CheckTaskAction(cfg.SupervisorAction, TaskTrust(g.p, cfg), systemRoot())
		if !chk.OK {
			g.Log("warn", "supervisor task not registered: "+chk.Reason)
			return false, nil
		}
		spec := actionOf(cfg.SupervisorAction)
		spec.UserID = cfg.UserID
		if err := g.p.Task(cfg.SupervisorTask).Install(spec); err != nil {
			return false, err
		}
		g.Log("info", `re-registered the "`+cfg.SupervisorTask+`" task`)
		g.Event("registered-supervisor-task", nil)
		return false, nil
	case brain.RunSupervisorTask:
		g.mu.Lock()
		g.mem.LastTaskRun = ptr(s.Now)
		g.mu.Unlock()
		g.Log("info", `supervisor not running: asking Task Scheduler to start "`+cfg.SupervisorTask+`"`)
		g.Event("ran-supervisor-task", nil)
		g.p.Task(cfg.SupervisorTask).RunNow()
		return false, nil
	case brain.ResumeStarts:
		if err := state.ResumeStarts(g.home); err != nil {
			return false, err
		}
		g.Log("info", "an update was cut short and the installed version runs: automatic starts resumed")
		g.Event("resumed-starts", nil)
		return false, nil
	case brain.CheckRuns:
		pk := names.Packages(cfg.Prefix)
		v, ok := fingerprint.PackageVersion(pk.PkgDir)
		runs := ok && v != "" && VersionRuns(g.p, cfg.NodePath, pk.CLIPath, v, 20*time.Second)
		g.mu.Lock()
		g.checkedRuns = &runs
		g.mu.Unlock()
		return false, nil
	case brain.Rollback:
		from := "the broken install"
		if a.From != nil {
			from = *a.From
		}
		toV := ""
		if a.To.Version != nil {
			toV = *a.To.Version
		}
		g.Log("warn", "rolling back "+from+" → "+toV+": "+a.Why)
		g.Event("rollback-started", js.NewObject().Set("from", nullable(a.From)).Set("to", toV).Set("why", a.Why))
		fp := ""
		if a.To.Fingerprint != nil {
			fp = *a.To.Fingerprint
		}
		j, err := StartRollback(g.rollbackDeps(cfg), a.From, RollbackTarget{Dir: a.To.Dir, Version: toV, Fingerprint: fp})
		if err != nil {
			return false, err
		}
		g.finishRollback(cfg, j)
		return false, nil
	case brain.ResumeRecovery:
		j := ReadRecovery(g.home)
		if j == nil {
			return false, nil
		}
		g.Log("info", "finishing a rollback to "+j.To.Version+" (step "+j.Step+")")
		g.finishRollback(cfg, j)
		return false, nil
	}
	return false, nil
}

func (g *Guardian) rollbackDeps(cfg *Config) RollbackDeps {
	return RollbackDeps{Home: g.home, Prefix: cfg.Prefix, NodePath: cfg.NodePath,
		Log: func(m string) { g.Log("info", m) }, Platform: g.p}
}

// finishRollback is finishRollback(j).
func (g *Guardian) finishRollback(cfg *Config, j *RollbackJournal) {
	r := RunRollback(g.rollbackDeps(cfg), j)
	if r.OK {
		g.mu.Lock()
		g.mem.LastRollbackAt = ptr(g.now())
		g.addBadLocked(r.From)
		g.mu.Unlock()
		g.Event("rolled-back", js.NewObject().Set("from", nullable(r.From)).Set("to", r.Version))
	} else if !exists(names.GuardianRecoveryFile(g.home)) {
		g.mu.Lock()
		g.mem.LastRollbackAt = ptr(g.now())
		g.mu.Unlock()
		g.Log("warn", "rollback not done: "+r.Reason)
		g.Event("rollback-not-done", js.NewObject().Set("reason", r.Reason))
	}
	g.installChanged()
}

func (g *Guardian) addBadLocked(from *string) {
	if from == nil || *from == "" {
		return
	}
	for _, b := range g.mem.Bad {
		if b == *from {
			return
		}
	}
	g.mem.Bad = append(g.mem.Bad, *from)
}

// installChanged: what was seen before a rollback or reinstall says nothing about the version
// now installed.
func (g *Guardian) installChanged() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.checkedRuns = nil
	g.mem.AgentDownSince = nil
	g.mem.Starts = []brain.Start{}
	g.rememberLocked()
}
