package guardian

// The main loop (main.ts): snapshot, decisions and their effects, health.json, memory.json,
// guardian.log, events.jsonl, heartbeats and the revocation rules, test-override rules.

import (
	"crypto/ed25519"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/brain"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/fingerprint"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
)

type heartbeatAPI struct {
	srv     *httptest.Server
	mu      sync.Mutex
	answers []func(nonce string) (int, string)
	got     []*js.Object
	sigOK   []bool
	// manifestAnswer is served at /releases/manifest.
	manifestAnswer any
}

func newHeartbeatAPI(t *testing.T) *heartbeatAPI {
	a := &heartbeatAPI{}
	a.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == ReleaseManifestPath && a.manifestAnswer != nil {
			_, _ = w.Write([]byte(js.MustStringify(a.manifestAnswer)))
			return
		}
		if r.URL.Path != HeartbeatPath {
			w.WriteHeader(404)
			return
		}
		b := make([]byte, 64*1024)
		n, _ := r.Body.Read(b)
		for m := n; m > 0; {
			m, _ = r.Body.Read(b[n:])
			n += m
		}
		v, _ := js.Parse(string(b[:n]))
		payload := asStr(prop(v, "payload"))
		s, _ := base64.StdEncoding.DecodeString(asStr(prop(v, "signature")))
		p, _ := js.Parse(payload)
		a.mu.Lock()
		a.got = append(a.got, p.(*js.Object))
		a.sigOK = append(a.sigOK, ed25519.Verify(guardianKey.Public().(ed25519.PublicKey), []byte(payload), s))
		answer := func(string) (int, string) { return 204, "" }
		if len(a.answers) > 0 {
			answer, a.answers = a.answers[0], a.answers[1:]
		}
		a.mu.Unlock()
		status, body := answer(asStr(prop(p, "nonce")))
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(a.srv.Close)
	return a
}

func (a *heartbeatAPI) count() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.got)
}

// revocation answers a 401 the API proves with its action key (signed for this request).
func revocation(reason string) func(string) (int, string) {
	return func(nonce string) (int, string) {
		st := js.MustStringify(js.NewObject().Set("kind", "revocation").Set("deviceId", DEVICE).Set("reason", reason).
			Set("nonce", nonce).Set("ts", js.ISOString(nowMs())))
		return 401, js.MustStringify(js.NewObject().Set("error", reason).Set("revocation", js.NewObject().Set("statement", st).
			Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(apiKey, []byte(st)))).Set("keyId", "test-key")))
	}
}

type loop struct {
	t     *testing.T
	home  string
	p     *fakePlatform
	g     *Guardian
	clock int64
	exits []int
	mu    sync.Mutex
	api   *heartbeatAPI
}

func (l *loop) now() int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.clock
}

func (l *loop) advance(ms int64) {
	l.mu.Lock()
	l.clock += ms
	l.mu.Unlock()
}

// newLoop: a paired PC with 3.19.0 installed and running under its supervisor, the Guardian's
// key registered, its endpoint the heartbeat fake (a loopback URL).
func newLoop(t *testing.T, edit func(h string, p *fakePlatform)) *loop {
	api := newHeartbeatAPI(t)
	h, _ := makeRepairHome(t, api.srv.URL)
	writeKeyFiles(t, h, guardianKey, true)
	p := newFakePlatform()
	p.locks[RoleAgent] = Held(RoleAgent, 100, "3.19.0")
	p.locks[RoleSupervisor] = Held(RoleSupervisor, 50, "3.19.0")
	p.installed["Pocket Agent unit-test"] = true
	p.installed["Pocket Agent Guardian unit-test"] = true
	if edit != nil {
		edit(h, p)
	}
	l := &loop{t: t, home: h, p: p, clock: 1_800_000_000_000, api: api}
	l.g = New(Options{Home: h, Platform: p, HTTP: http.DefaultClient, Now: l.now, PID: 4242,
		LookupEnv: func(string) (string, bool) { return "", false },
		Exit: func(c int) {
			l.mu.Lock()
			l.exits = append(l.exits, c)
			l.mu.Unlock()
		},
		Actions: func(c *ActionContext) { c.Sleep = func(int64) {} },
	})
	if l.g == nil {
		t.Fatal("not installed")
	}
	return l
}

func (l *loop) tick() (*Health, bool) {
	l.t.Helper()
	return l.g.Tick()
}

func (l *loop) log() string { b, _ := os.ReadFile(names.GuardianLogFile(l.home)); return string(b) }

func (l *loop) events() []*js.Object {
	b, _ := os.ReadFile(names.GuardianEventsFile(l.home))
	var out []*js.Object
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if v, err := js.Parse(line); err == nil {
			out = append(out, v.(*js.Object))
		}
	}
	return out
}

func (l *loop) event(kind string) *js.Object {
	for _, e := range l.events() {
		if e.Value("kind") == kind {
			return e
		}
	}
	return nil
}

func TestNotInstalledNothingToGuard(t *testing.T) {
	if New(Options{Home: t.TempDir(), Platform: newFakePlatform()}) != nil {
		t.Fatal("guarding without guardian.json")
	}
	if Run(Options{Home: t.TempDir(), Platform: newFakePlatform()}) != 0 {
		t.Fatal("exit code")
	}
}

func TestAnotherGuardianHoldsTheLock(t *testing.T) {
	l := newLoop(t, func(_ string, p *fakePlatform) { p.locks[RoleGuardian] = Held(RoleGuardian, 7, "1.2.1") })
	if ok, err := l.g.Start(Options{}); ok || err != nil {
		t.Fatal(ok, err)
	}
	if l.log() != "" {
		t.Fatal(l.log())
	}
}

func TestStartLineAndIgnoredTestTiming(t *testing.T) {
	l := newLoop(t, func(h string, _ *fakePlatform) {
		setConfig(t, h, func(c *js.Object) { c.Set("endpoints", []any{"https://pocket-agent-api.onrender.com"}) })
		writeFile(t, filepath.Join(h, "guardian", "test-timing.json"), `{"tickMs":1000}`)
	})
	if ok, err := l.g.Start(Options{}); !ok || err != nil {
		t.Fatal(ok, err)
	}
	log := l.log()
	re := regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z INFO  guardian ` + regexp.QuoteMeta(Version) + ` started \(PID 4242, home .+\)\n` +
		`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z WARN  test-timing\.json ignored: test overrides are honoured only when the API is a loopback URL\n$`)
	if !re.MatchString(log) || l.g.timing.tickMs != 30_000 {
		t.Fatalf("%q", log)
	}
	if l.p.QueryLock(l.home, RoleGuardian).State != LockHeld {
		t.Fatal("no guardian lock")
	}
}

func TestTestTimingHonouredOnALoopbackAPI(t *testing.T) {
	l := newLoop(t, func(h string, _ *fakePlatform) {
		writeFile(t, filepath.Join(h, "guardian", "test-timing.json"), `{"tickMs":1000,"stableMs":5000}`)
	})
	if l.g.timing.tickMs != 1000 || l.g.timing.timing.StableMs != 5000 || l.g.timing.timing.AgentDownMs != brain.DefaultTiming.AgentDownMs {
		t.Fatalf("%+v", l.g.timing)
	}
	env := New(Options{Home: l.home, Platform: l.p, LookupEnv: func(k string) (string, bool) {
		return `{"tickMs":2000}`, k == TimingEnv
	}})
	if env.timing.tickMs != 2000 || env.timing.timing.StableMs != brain.DefaultTiming.StableMs {
		t.Fatalf("%+v", env.timing)
	}
}

func TestTickWritesHealthMemoryAndLog(t *testing.T) {
	l := newLoop(t, nil)
	h, exit := l.tick()
	if exit || h == nil || h.Condition != "ok" {
		t.Fatalf("%+v", h)
	}
	disk := int64(1024)
	want := js.MustStringify(&Health{Schema: 1, At: js.ISOString(l.now()), Guardian: HealthGuardian{Version: Version, PID: ptr(int64(4242))},
		Condition: "ok", Desired: desiredView("running"), Agent: LockView{State: "held", PID: ptr(int64(100)), Version: ptr("3.19.0")},
		Supervisor: LockView{State: "held", PID: ptr(int64(50)), Version: ptr("3.19.0")}, Installed: HealthInstalled{Version: ptr("3.19.0")},
		DiskFreeMb: &disk})
	got, _ := js.Parse(readFile(t, names.GuardianHealthFile(l.home)))
	if js.MustStringify(got) != want || !strings.HasPrefix(readFile(t, names.GuardianHealthFile(l.home)), "{\n  \"schema\": 1,\n") {
		t.Fatalf("%s\n%s", js.MustStringify(got), want)
	}
	if !regexp.MustCompile(`Z INFO  state: ok\n$`).MatchString(l.log()) {
		t.Fatal(l.log())
	}
	l.advance(30_000)
	l.tick()
	if strings.Count(l.log(), "state: ok") != 1 {
		t.Fatal("the same state logged twice")
	}
	m, _ := readJSONFile(names.GuardianMemoryFile(l.home))
	if prop(m, "agentPid") != 100.0 || js.MustStringify(prop(m, "starts")) != `[{"pid":100,"first":1800000000000,"last":1800000030000}]` {
		t.Fatal(js.MustStringify(m))
	}
	// A restarted Guardian remembers.
	l2 := New(Options{Home: l.home, Platform: l.p})
	if mem := l2.Memory(); mem.AgentSince == nil || *mem.AgentSince != 1_800_000_000_000 {
		t.Fatalf("%+v", mem)
	}
}

func TestRecordsTheLastKnownGood(t *testing.T) {
	l := newLoop(t, nil)
	for i := 0; i <= 20; i++ {
		l.tick()
		l.advance(30_000)
	}
	e := l.event("last-known-good")
	if e == nil || e.Value("version") != "3.19.0" || !strings.Contains(l.log(), "INFO  last known good: 3.19.0") {
		t.Fatal(l.events())
	}
	h, _ := readJSONFile(names.GuardianHealthFile(l.home))
	if prop(prop(h, "lastKnownGood"), "version") != "3.19.0" {
		t.Fatal(js.MustStringify(h))
	}
}

func TestBackFromSleepForgetsDownSince(t *testing.T) {
	l := newLoop(t, func(_ string, p *fakePlatform) { p.locks[RoleAgent] = LockState{State: LockFree} })
	l.tick()
	if l.g.Memory().AgentDownSince == nil {
		t.Fatal("no down since")
	}
	l.advance(10 * 60_000) // asleep
	l.tick()
	if m := l.g.Memory(); m.AgentDownSince == nil || *m.AgentDownSince != l.now() {
		t.Fatalf("%+v", m)
	}
}

func TestExitsWhenTurnedOff(t *testing.T) {
	l := newLoop(t, func(h string, _ *fakePlatform) { _, _ = state.SetIntent(h, [2]string{"guardian", "off"}) })
	if _, exit := l.tick(); !exit || !strings.Contains(l.log(), "INFO  guardian turned off: exiting") {
		t.Fatal(l.log())
	}
}

func TestRemovesItselfWhenUninstalled(t *testing.T) {
	l := newLoop(t, func(h string, _ *fakePlatform) { _, _ = state.SetDesiredStopped(h, "uninstall", false) })
	if _, exit := l.tick(); !exit {
		t.Fatal("did not exit")
	}
	if l.p.installed["Pocket Agent Guardian unit-test"] || !strings.Contains(l.log(), "Pocket Agent was uninstalled: removing the Guardian task and exiting") {
		t.Fatal(l.log())
	}
	if e := l.event("removed-self"); e == nil || e.Value("reason") != "uninstall" || strings.Join(e.Keys(), ",") != "at,kind,reason" {
		t.Fatal(l.events())
	}
}

func TestMissingSupervisorTaskRegisteredAndRun(t *testing.T) {
	l := newLoop(t, func(_ string, p *fakePlatform) {
		p.locks[RoleSupervisor] = LockState{State: LockFree}
		delete(p.installed, "Pocket Agent unit-test")
	})
	l.tick()
	if h, _ := readJSONFile(names.GuardianHealthFile(l.home)); prop(h, "condition") != "supervisor-task-missing" {
		t.Fatal(js.MustStringify(h))
	}
	l.advance(30_000)
	l.tick()
	if l.event("registered-supervisor-task") == nil || l.event("ran-supervisor-task") == nil {
		t.Fatal(l.events())
	}
	spec := l.p.specs["Pocket Agent unit-test"]
	if spec.UserID != `PC\me` || spec.Command != conhost() || strings.Join(spec.Args, " ") != "--headless "+nodePath+" "+SupervisorScript(l.home)+" --home "+l.home {
		t.Fatalf("%+v", spec)
	}
	if !strings.Contains(l.log(), `INFO  re-registered the "Pocket Agent unit-test" task`) ||
		!strings.Contains(l.log(), `supervisor not running: asking Task Scheduler to start "Pocket Agent unit-test"`) {
		t.Fatal(l.log())
	}
}

func TestATamperedSupervisorActionIsNeverRegistered(t *testing.T) {
	l := newLoop(t, func(h string, p *fakePlatform) {
		p.locks[RoleSupervisor] = LockState{State: LockFree}
		delete(p.installed, "Pocket Agent unit-test")
		setConfig(t, h, func(c *js.Object) {
			c.Set("supervisorAction", js.NewObject().Set("command", "cmd.exe").Set("args", []any{"/c", "calc"}))
		})
	})
	l.tick()
	l.advance(30_000)
	l.tick()
	if contains(l.p.callList(), "/Create /TN") || !strings.Contains(l.log(), "WARN  supervisor task not registered: the task command is not ") {
		t.Fatal(l.log())
	}
}

func TestRestoresACorruptSupervisorScript(t *testing.T) {
	l := newLoop(t, func(h string, p *fakePlatform) {
		p.locks[RoleSupervisor] = LockState{State: LockFree}
		writeFile(t, SupervisorScript(h), "garbage")
		writeFile(t, filepath.Join(h, "guardian", "test-timing.json"), `{"supervisorGraceMs":0,"taskRunEveryMs":0}`)
	})
	l.tick()
	if readFile(t, SupervisorScript(l.home)) != "// known supervisor" || l.event("restored-supervisor-script") == nil ||
		!strings.Contains(l.log(), "restored the supervisor's code from the Guardian's copy") {
		t.Fatal(l.log())
	}
}

func TestRollsBackAnAgentThatCannotRun(t *testing.T) {
	var fp string
	l := newLoop(t, func(h string, p *fakePlatform) {
		pk := names.Packages(filepath.Join(h, "npm"))
		pkg(t, pk.Previous, "3.18.0", true)
		fp, _ = fingerprint.PackageFingerprint(pk.Previous)
		writeFile(t, names.GuardianMemoryFile(h), js.MustStringify(js.NewObject().Set("starts", []any{}).Set("bad", []any{}).
			Set("lkg", js.NewObject().Set("version", "3.18.0").Set("fingerprint", fp).Set("at", 1.0))))
		p.locks[RoleAgent] = LockState{State: LockFree}
	})
	for i := 0; i < 8 && l.event("rolled-back") == nil; i++ {
		l.tick()
		l.advance(30_000)
	}
	start, done := l.event("rollback-started"), l.event("rolled-back")
	if start == nil || done == nil || start.Value("from") != "3.19.0" || start.Value("to") != "3.18.0" ||
		start.Value("why") != "it has not started for minutes" || done.Value("from") != "3.19.0" {
		t.Fatal(l.events())
	}
	if version(names.Packages(filepath.Join(l.home, "npm")).PkgDir) != "3.18.0" || !contains(l.g.Memory().Bad, "3.19.0") ||
		l.g.Memory().LastRollbackAt == nil || exists(names.GuardianRecoveryFile(l.home)) {
		t.Fatalf("%+v", l.g.Memory())
	}
	if !strings.Contains(l.log(), "WARN  rolling back 3.19.0 → 3.18.0: it has not started for minutes") {
		t.Fatal(l.log())
	}
}

func TestHeartbeatsSignedAndPaced(t *testing.T) {
	l := newLoop(t, nil)
	h, _ := l.tick()
	l.g.Beat(h)
	if l.api.count() != 1 || !l.api.sigOK[0] || l.api.got[0].Value("deviceId") != DEVICE ||
		js.MustStringify(l.api.got[0].Value("health")) != js.MustStringify(h) {
		t.Fatal(l.api.got)
	}
	l.advance(30_000)
	h, _ = l.tick()
	l.g.Beat(h) // within the minute, same condition: not sent
	if l.api.count() != 1 {
		t.Fatal("sent too soon")
	}
	l.advance(31_000)
	h, _ = l.tick()
	l.g.Beat(h)
	if l.api.count() != 2 || strings.Count(l.log(), "INFO  health report: sent") != 1 {
		t.Fatal(l.log())
	}
}

func TestHeartbeatNeedsARegisteredKey(t *testing.T) {
	l := newLoop(t, func(h string, _ *fakePlatform) { _ = os.Remove(RegisteredFile(h)) })
	h, _ := l.tick()
	l.g.Beat(h)
	if l.api.count() != 0 {
		t.Fatal("sent")
	}
}

func TestADeviceRevocationIsActedOnOnlyWhenConfirmed(t *testing.T) {
	l := newLoop(t, nil)
	l.api.answers = []func(string) (int, string){revocation("device_revoked"), revocation("device_revoked")}
	h, _ := l.tick()
	l.g.Beat(h)
	if len(l.exits) != 0 || !exists(filepath.Join(l.home, "credentials.dpapi")) || !strings.Contains(l.log(), "WARN  health report: revoked") {
		t.Fatal("acted on one answer")
	}
	l.advance(70_000)
	h, _ = l.tick()
	l.g.Beat(h)
	if len(l.exits) != 1 || l.exits[0] != 0 || !l.g.Exited() {
		t.Fatal(l.exits)
	}
	if exists(filepath.Join(l.home, "credentials.dpapi")) || exists(KeyFile(l.home)) || exists(RegisteredFile(l.home)) ||
		l.p.installed["Pocket Agent Guardian unit-test"] {
		t.Fatal("not cleaned up")
	}
	c, _ := readJSONFile(filepath.Join(l.home, "config.json"))
	if asStr(prop(c, "revokedAt")) != js.ISOString(l.now()) || prop(c, "deviceId") != DEVICE {
		t.Fatal(js.MustStringify(c))
	}
	if dstr(l.home, "state") != "stopped" || dstr(l.home, "reason") != "revoked" || l.event("device-revoked") == nil ||
		!strings.Contains(l.log(), "this PC was removed from its account: credentials removed, nothing will start Pocket Agent again") {
		t.Fatal(l.log())
	}
	if l.p.QueryLock(l.home, RoleGuardian).State != LockFree {
		t.Fatal("lock kept")
	}
}

func TestAGuardianRevocationTurnsItselfOff(t *testing.T) {
	l := newLoop(t, nil)
	l.api.answers = []func(string) (int, string){revocation("guardian_revoked"), revocation("guardian_revoked")}
	h, _ := l.tick()
	l.g.Beat(h)
	l.advance(70_000)
	h, _ = l.tick()
	l.g.Beat(h)
	if g := state.ReadIntent(l.home).Guardian; g == nil || *g != "off" || len(l.exits) != 1 || l.event("guardian-revoked") == nil {
		t.Fatal(l.exits)
	}
	if !exists(filepath.Join(l.home, "credentials.dpapi")) {
		t.Fatal("the device credentials are not the Guardian's to remove")
	}
}

func TestAnUnsignedRevocationIsIgnoredOnceKeysArePinned(t *testing.T) {
	l := newLoop(t, nil)
	unsigned := func(string) (int, string) { return 401, `{"error":"device_revoked"}` }
	l.api.answers = []func(string) (int, string){unsigned, unsigned}
	for i := 0; i < 2; i++ {
		h, _ := l.tick()
		l.g.Beat(h)
		l.advance(10*60_000 + 1)
	}
	if len(l.exits) != 0 || !strings.Contains(l.log(), "WARN  health report: refused") {
		t.Fatal(l.log())
	}
}

func TestNotRegisteredForgetsTheRegistration(t *testing.T) {
	l := newLoop(t, nil)
	l.api.answers = []func(string) (int, string){func(string) (int, string) { return 401, `{"error":"unknown_key"}` }}
	h, _ := l.tick()
	l.g.Beat(h)
	if exists(RegisteredFile(l.home)) || !exists(KeyFile(l.home)) || !strings.Contains(l.log(), "WARN  health report: not-registered") {
		t.Fatal(l.log())
	}
}

func TestAKeyRefusedAsReplayedIsReset(t *testing.T) {
	l := newLoop(t, nil)
	for i := 0; i < 5; i++ {
		l.api.answers = append(l.api.answers, func(string) (int, string) { return 409, "" })
	}
	for i := 0; i < 5; i++ {
		h, _ := l.tick()
		l.g.Beat(h)
		l.advance(61_000)
	}
	e := l.event("guardian-key-reset")
	if e == nil || e.Value("why") != "the API keeps refusing this key as replayed" || exists(KeyFile(l.home)) ||
		!strings.Contains(l.log(), "WARN  guardian key reset (the API keeps refusing this key as replayed): the runtime will make and register a new one") {
		t.Fatal(l.log())
	}
}

func TestAnUnreadableKeyIsReset(t *testing.T) {
	l := newLoop(t, func(h string, _ *fakePlatform) { writeFile(t, KeyFile(h), "not a DPAPI blob") })
	h, _ := l.tick()
	l.g.Beat(h)
	if l.api.count() != 0 || exists(KeyFile(l.home)) || l.event("guardian-key-reset").Value("why") != "key.dpapi is unreadable" {
		t.Fatal(l.log())
	}
}

func TestLogsRollOverPast512KB(t *testing.T) {
	l := newLoop(t, nil)
	writeFile(t, names.GuardianLogFile(l.home), strings.Repeat("x", 512*1024+1))
	l.g.Log("info", "after")
	if b := readFile(t, names.GuardianLogFile(l.home)); !strings.HasSuffix(b, " INFO  after\n") || len(b) > 100 {
		t.Fatal(len(b))
	}
	if len(readFile(t, names.GuardianLogFile(l.home)+".1")) != 512*1024+1 {
		t.Fatal("not rolled")
	}
	l.g.Event("k", js.NewObject().Set("a", nil).Set("b", js.Undefined))
	if ev := readFile(t, names.GuardianEventsFile(l.home)); !regexp.MustCompile(`^\{"at":"[^"]+Z","kind":"k","a":null\}\n$`).MatchString(ev) {
		t.Fatal(ev)
	}
}

func TestTheActionsIdentity(t *testing.T) {
	l := newLoop(t, nil)
	if id := l.g.identity(); id == nil || id.DeviceID != DEVICE || id.APIURL != l.api.srv.URL {
		t.Fatal(id)
	}
	_ = os.Remove(filepath.Join(l.home, "credentials.dpapi"))
	if l.g.identity() != nil {
		t.Fatal("an unpaired PC has an identity")
	}
}

func TestFreshHealthDoesNotChangeMemory(t *testing.T) {
	l := newLoop(t, nil)
	h, err := l.g.freshHealth()
	if err != nil || h.Condition != "ok" || l.g.Memory().AgentPID != nil {
		t.Fatalf("%+v", l.g.Memory())
	}
}
