package guardian

// Scenarios of apps/local-agent/test/guardian-actions.test.ts.

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/journal"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/sig"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
)

const loopback = "http://127.0.0.1:9"

func expectResult(t *testing.T, r *js.Object, outcome, detail string) {
	t.Helper()
	if r == nil {
		t.Fatalf("no result (want %s %q)", outcome, detail)
	}
	if r.Value("outcome") != outcome || (detail != "" && r.Value("detail") != detail) {
		t.Fatalf("result %s, want %s %q", js.MustStringify(r), outcome, detail)
	}
}

func TestContractConstants(t *testing.T) {
	id := "0190c1a0-0000-7000-8000-000000000001"
	if PollPath != "/guardian/actions/poll" || PollHoldMs != 25_000 || sig.ActionTTLMs != 120_000 ||
		ResultPath(id) != "/guardian/actions/"+id+"/result" || DiagnosticsPath(id) != "/guardian/actions/"+id+"/diagnostics" ||
		DiagnosticsMaxBytes != 1_048_576 || DeviceHeader != "x-pocket-device" || SignatureHeader != "x-pocket-signature" ||
		HeartbeatPath != "/guardian/heartbeat" || HeartbeatMs != 60_000 || ReleaseManifestPath != "/releases/manifest" {
		t.Fatal("a protocol constant changed")
	}
	if strings.Join(sig.ActionTypes, ",") != "status,diagnostics,restart,start,stop,stop-all,repair-supervision" {
		t.Fatal(sig.ActionTypes)
	}
}

func TestProductionPinsOnlyTheReleaseActionKey(t *testing.T) {
	h := makeHome(t, loopback)
	_ = os.Remove(TestActionKeysFile(h))
	keys := ActionKeys(h, nil)
	if len(keys) != 1 || keys["ga-2026-12"] == nil {
		t.Fatal(keys)
	}
	_, signed := signAction(nil, nowMs(), apiKey)
	if v := sig.VerifyAction(signed, DEVICE, keys, nowMs()); v.OK || v.Trusted {
		t.Fatal(v)
	}
}

func TestPollsResultsAndEnvelopesAreSigned(t *testing.T) {
	h := makeHome(t, loopback)
	x := newHarness(t, h, nil, nil)
	env, signed := signAction(nil, x.now(), apiKey)
	x.api.push(pollAnswer{actions: []any{signed}})
	x.g.PollOnce()
	all := x.api.all()
	for _, s := range all {
		if !s.signatureOK {
			t.Fatalf("%s not signed by the Guardian's key", s.path)
		}
	}
	p := all[0].payload
	if p.Value("kind") != "poll" || p.Value("deviceId") != DEVICE || len(asStr(p.Value("nonce"))) != 24 ||
		strings.Join(p.Keys(), ",") != "deviceId,ts,nonce,kind" {
		t.Fatal(js.MustStringify(p))
	}
	r := x.api.results()[0]
	if strings.Join(r.Keys(), ",") != "deviceId,actionId,ts,nonce,outcome,detail" {
		t.Fatal(r.Keys())
	}
	if r.Value("actionId") != env.Value("actionId") || r.Value("outcome") != "done" || r.Value("deviceId") != DEVICE {
		t.Fatal(js.MustStringify(r))
	}
}

func TestVerificationRefusals(t *testing.T) {
	keys := sig.Keys{"test-key": apiKey.Public().(ed25519PublicKey)}
	now := nowMs()
	_, good := signAction(nil, now, apiKey)
	if !sig.VerifyAction(good, DEVICE, keys, now).OK {
		t.Fatal("a good one refused")
	}
	_, forged := signAction(nil, now, rogueKey)
	if v := sig.VerifyAction(forged, DEVICE, keys, now); v.OK || v.Trusted || v.Reason != "bad signature" {
		t.Fatal(v)
	}
	_, other := signAction([][2]any{kv("deviceId", OTHER)}, now, apiKey)
	if v := sig.VerifyAction(other, DEVICE, keys, now); v.OK || !v.Trusted || *v.ForThisDevice {
		t.Fatal(v)
	}
	_, long := signAction([][2]any{kv("expiresAt", js.ISOString(now+60*60_000))}, now, apiKey)
	if v := sig.VerifyAction(long, DEVICE, keys, now); v.Reason != "lifetime too long" {
		t.Fatal(v)
	}
}

func TestNoneIsRunForgedOnesNotEvenAnswered(t *testing.T) {
	h := makeHome(t, loopback)
	x := newHarness(t, h, nil, nil)
	now := x.now()
	stop := func(over [][2]any, key ed25519PrivateKey) *js.Object {
		_, s := signAction(append([][2]any{kv("type", "stop")}, over...), now, key)
		return s
	}
	tampered := stop(nil, apiKey)
	tampered.Set("action", strings.Replace(asStr(tampered.Value("action")), DEVICE, OTHER, 1))
	x.api.push(pollAnswer{actions: []any{
		stop(nil, rogueKey), tampered, stop([][2]any{kv("keyId", "nope")}, apiKey),
		stop([][2]any{kv("deviceId", OTHER)}, apiKey),
		stop([][2]any{kv("issuedAt", js.ISOString(now-300_000)), kv("expiresAt", js.ISOString(now-1))}, apiKey),
	}})
	x.g.PollOnce()
	if dstr(h, "state") != "running" {
		t.Fatal("a stop ran")
	}
	rs := x.api.results()
	if len(rs) != 1 {
		t.Fatalf("%d results", len(rs))
	}
	expectResult(t, rs[0], "refused", "expired")
}

func TestReplayedActionIDNeverRunsTwice(t *testing.T) {
	h := makeHome(t, loopback)
	x := newHarness(t, h, nil, nil)
	env, signed := signAction([][2]any{kv("type", "stop")}, x.now(), apiKey)
	x.api.push(pollAnswer{actions: []any{signed}})
	x.g.PollOnce()
	if dstr(h, "state") != "stopped" || dstr(h, "reason") != "user_stop" {
		t.Fatal(js.MustStringify(desired(h)))
	}
	writeFile(t, state.DesiredStateFile(h), `{"state":"running","at":"2026-12-27T10:00:00.000Z"}`)
	x.api.push(pollAnswer{actions: []any{signed}})
	x.g.PollOnce()
	if dstr(h, "state") != "running" {
		t.Fatal("ran again")
	}
	var rs []*js.Object
	for _, r := range x.api.results() {
		if r.Value("actionId") == env.Value("actionId") {
			rs = append(rs, r)
		}
	}
	if len(rs) != 2 || rs[0].Value("outcome") != rs[1].Value("outcome") || rs[0].Value("nonce") == rs[1].Value("nonce") {
		t.Fatalf("%d results", len(rs))
	}
}

func TestOptInOffNothingPolledAndRefused(t *testing.T) {
	h := makeHome(t, loopback)
	if _, err := state.SetIntent(h, [2]string{"guardianActions", "off"}); err != nil {
		t.Fatal(err)
	}
	x := newHarness(t, h, nil, nil)
	if x.g.PollOnce() <= 0 {
		t.Fatal("no wait")
	}
	if x.api.count(PollPath) != 0 {
		t.Fatal("polled")
	}
	_, signed := signAction([][2]any{kv("type", "stop")}, x.now(), apiKey)
	if err := x.g.Handle(x.id(), []any{signed}); err != nil {
		t.Fatal(err)
	}
	if dstr(h, "state") != "running" {
		t.Fatal("ran")
	}
	expectResult(t, x.api.results()[0], "refused", ActionsOff)
}

func TestOptInNeverRecordedIsOff(t *testing.T) {
	h := makeHome(t, loopback)
	writeFile(t, state.IntentFile(h), `{"supervision":"on","guardian":"on"}`)
	if state.ReadIntent(h).GuardianActions != nil {
		t.Fatal("recorded")
	}
	x := newHarness(t, h, nil, nil)
	x.g.PollOnce()
	if x.api.count(PollPath) != 0 {
		t.Fatal("polled")
	}
}

func TestNotReadyNothingSent(t *testing.T) {
	h := makeHome(t, loopback)
	x := newHarness(t, h, nil, func(c *ActionContext, _ *harness) { c.Identity = func() *Identity { return nil } })
	x.g.PollOnce()
	if len(x.api.all()) != 0 {
		t.Fatal("sent")
	}
}

func TestKilledMidActionReportedFailedNeverRunAgain(t *testing.T) {
	h := makeHome(t, loopback)
	env, signed := signAction([][2]any{kv("type", "stop")}, nowMs(), apiKey)
	j, _ := journal.Open(ActionsJournalFile(h), nowMs, false)
	if err := j.Started(asStr(env.Value("actionId")), "stop"); err != nil {
		t.Fatal(err)
	}
	x := newHarness(t, h, nil, nil)
	x.api.push(pollAnswer{actions: []any{signed}})
	x.g.PollOnce()
	if dstr(h, "state") != "running" {
		t.Fatal("ran")
	}
	expectResult(t, x.api.resultFor(asStr(env.Value("actionId"))), "failed", StoppedMidAction)
	if !x.logged("not run again") {
		t.Fatal(x.logs)
	}
}

func pendingIDs(t *testing.T, h string) []string {
	j, err := journal.Open(ActionsJournalFile(h), nowMs, true)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, p := range j.Pending() {
		ids = append(ids, p.ActionID)
	}
	return ids
}

func TestResultKeptSentLaterGivenUpAfterADay(t *testing.T) {
	h := makeHome(t, loopback)
	api := newFakeAPI(t)
	api.resultStatus = 503
	x := newHarness(t, h, api, nil)
	env, signed := signAction(nil, x.now(), apiKey)
	api.push(pollAnswer{actions: []any{signed}})
	x.g.PollOnce()
	if ids := pendingIDs(t, h); len(ids) != 1 || ids[0] != env.Value("actionId") {
		t.Fatal(ids)
	}
	api2 := newFakeAPI(t) // a restarted Guardian, the API fine again
	x2 := newHarness(t, h, api2, nil)
	x2.g.PollOnce()
	expectResult(t, api2.results()[0], "done", "")
	if len(pendingIDs(t, h)) != 0 {
		t.Fatal("still pending")
	}
	api3 := newFakeAPI(t)
	api3.resultStatus = 503
	x3 := newHarness(t, h, api3, nil)
	_, b := signAction(nil, x3.now(), apiKey)
	api3.push(pollAnswer{actions: []any{b}})
	x3.g.PollOnce()
	x3.advance(25 * 60 * 60_000)
	api3.resultStatus = 204
	before := len(api3.results())
	if err := x3.g.FlushResults(x3.id()); err != nil {
		t.Fatal(err)
	}
	if len(api3.results()) != before || len(pendingIDs(t, h)) != 0 {
		t.Fatal("not dropped")
	}
}

func TestStatusFreshHealthAndImmediateHeartbeat(t *testing.T) {
	h := makeHome(t, loopback)
	beats := 0
	x := newHarness(t, h, nil, func(c *ActionContext, _ *harness) {
		c.HeartbeatNow = func() { beats++ }
		c.FreshHealth = func() (*Health, error) {
			return &Health{Schema: 1, Condition: "ok", Desired: desiredView("running"),
				Agent: LockView{State: "held", PID: ptr(int64(100))}, Supervisor: LockView{State: "held", PID: ptr(int64(50))},
				Installed: HealthInstalled{Version: ptr("3.17.1")}}, nil
		}
	})
	r := x.run(kv("type", "status"))
	expectResult(t, r, "done", "ok; agent running (PID 100); supervisor running (PID 50); installed 3.17.1; desired running")
	if beats != 1 {
		t.Fatal(beats)
	}
}

func TestStopUserStopChatsKeptNeverKilled(t *testing.T) {
	h := makeHome(t, loopback)
	asked := 0
	var keeps []bool
	x := newHarness(t, h, nil, func(c *ActionContext, x *harness) {
		c.AskAgentToStop = func(keep bool) bool {
			asked++
			keeps = append(keeps, keep)
			x.setLock(RoleAgent, LockState{State: LockFree})
			return true
		}
	})
	expectResult(t, x.run(kv("type", "stop")), "done", "stopped (its chats keep running); it stays stopped until started again")
	d := desired(h)
	if d.Value("state") != "stopped" || d.Value("reason") != "user_stop" || d.Value("keepChats") != true || asked != 1 || !keeps[0] {
		t.Fatal(js.MustStringify(d))
	}
	// On disk it is not "stopped" (hosts of older versions end their chats on that).
	if raw, _ := state.RawDesiredState(h); raw != "stopped-keep-chats" {
		t.Fatal(raw)
	}
}

func TestAfterAKeepChatsStopRestartRefusedStartOverrides(t *testing.T) {
	h := makeHome(t, loopback)
	if _, err := state.SetDesiredStopped(h, "user_stop", true); err != nil {
		t.Fatal(err)
	}
	expectResult(t, newHarness(t, h, nil, nil).run(kv("type", "restart")), "refused", StoppedOnPurpose)
	if desired(h).Value("keepChats") != true {
		t.Fatal("changed")
	}
	r := newHarness(t, h, nil, nil).run(kv("type", "start"))
	if dstr(h, "state") != "running" || dstr(h, "reason") != "start" {
		t.Fatal(js.MustStringify(desired(h)))
	}
	expectResult(t, r, "done", "started (PID 100)")
}

func TestStopAllChatsEndToo(t *testing.T) {
	h := makeHome(t, loopback)
	var keeps []bool
	x := newHarness(t, h, nil, func(c *ActionContext, x *harness) {
		c.AskAgentToStop = func(keep bool) bool {
			keeps = append(keeps, keep)
			x.setLock(RoleAgent, LockState{State: LockFree})
			return true
		}
	})
	expectResult(t, x.run(kv("type", "stop-all")), "done", "stopped, and its chats ended; it stays stopped until started again")
	if raw, _ := state.RawDesiredState(h); raw != "stopped" || desired(h).Has("keepChats") || len(keeps) != 1 || keeps[0] {
		t.Fatal(raw, keeps)
	}
}

func TestNeverOverrideADisconnectUninstallOrRevocation(t *testing.T) {
	for _, reason := range []string{"revoked", "uninstall", "disconnect"} {
		for _, typ := range []string{"stop", "start", "restart"} {
			h := makeHome(t, loopback)
			if _, err := state.SetDesiredStopped(h, reason, false); err != nil {
				t.Fatal(err)
			}
			r := newHarness(t, h, nil, nil).run(kv("type", typ))
			expectResult(t, r, "refused", "")
			if dstr(h, "state") != "stopped" || dstr(h, "reason") != reason {
				t.Fatal(reason, typ)
			}
		}
	}
}

func TestStartOverridesAUserStop(t *testing.T) {
	h := makeHome(t, loopback)
	_, _ = state.SetDesiredStopped(h, "user_stop", false)
	x := newHarness(t, h, nil, nil)
	expectResult(t, x.run(kv("type", "start")), "done", "started (PID 100)")
	if dstr(h, "reason") != "start" {
		t.Fatal(js.MustStringify(desired(h)))
	}
}

func TestStartWithTheSupervisorDownRepairsSupervisionFirst(t *testing.T) {
	h := makeHome(t, loopback)
	_, _ = state.SetDesiredStopped(h, "user_stop", false)
	x := newHarness(t, h, nil, nil)
	x.setLock(RoleAgent, LockState{State: LockFree})
	x.setLock(RoleSupervisor, LockState{State: LockFree})
	x.onSleep = func() {
		if contains(x.p.callList(), "/Run /TN") {
			x.setLock(RoleSupervisor, Held(RoleSupervisor, 51, "x"))
		}
		if x.lock(RoleSupervisor).State == LockHeld && dstr(h, "state") == "running" {
			x.setLock(RoleAgent, Held(RoleAgent, 400, "x"))
		}
	}
	expectResult(t, x.run(kv("type", "start")), "done", "started (PID 400)")
	calls := x.p.callList()
	if !contains(calls, "/Create /TN") || !contains(calls, "/Run /TN") {
		t.Fatal(calls)
	}
	spec := x.p.specs["Pocket Agent unit-test"]
	if spec.UserID != `PC\me` || spec.Command != conhost() || spec.Args[0] != "--headless" {
		t.Fatal(spec)
	}
}

func TestRestartDoneWhenTheAgentPIDChanged(t *testing.T) {
	h := makeHome(t, loopback)
	x := newHarness(t, h, nil, nil)
	x.onSleep = func() {
		if js.Truthy(desired(h).Value("restart")) {
			x.setLock(RoleAgent, Held(RoleAgent, 101, "x"))
		}
	}
	expectResult(t, x.run(kv("type", "restart")), "done", "restarted: agent PID 100 → 101")
	if dstr(h, "state") != "running" || dstr(h, "reason") != "restart" {
		t.Fatal(js.MustStringify(desired(h)))
	}
}

func TestRestartNothingCarriesOutFailedAfter60s(t *testing.T) {
	h := makeHome(t, loopback)
	r := newHarness(t, h, nil, nil).run(kv("type", "restart"))
	expectResult(t, r, "failed", "restart requested; after 60 s the agent is running (PID 100, 3.17.1) (the same process), the supervisor running (PID 50, 3.17.1)")
}

func TestRepairSupervisionRestoresRegistersRuns(t *testing.T) {
	h := makeHome(t, loopback)
	writeFile(t, SupervisorScript(h), "garbage")
	repaired := 0
	x := newHarness(t, h, nil, func(c *ActionContext, _ *harness) { c.OnSupervisorRepair = func() { repaired++ } })
	x.setLock(RoleSupervisor, LockState{State: LockFree})
	x.onSleep = func() {
		if contains(x.p.callList(), "/Run /TN") {
			x.setLock(RoleSupervisor, Held(RoleSupervisor, 52, "x"))
		}
	}
	r := x.run(kv("type", "repair-supervision"))
	if readFile(t, SupervisorScript(h)) != "// known supervisor" {
		t.Fatal("not restored")
	}
	expectResult(t, r, "done", `restored the supervisor's code from the Guardian's copy; re-registered the "Pocket Agent unit-test" task; started the supervisor through Task Scheduler (PID 52)`)
	if repaired != 1 || dstr(h, "state") != "running" {
		t.Fatal(repaired)
	}
}

func TestRepairSupervisionRespectsOffAndDisabled(t *testing.T) {
	h := makeHome(t, loopback)
	_, _ = state.SetIntent(h, [2]string{"supervision", "off"})
	x := newHarness(t, h, nil, nil)
	expectResult(t, x.run(kv("type", "repair-supervision")), "refused", "supervision is off on this PC (autostart disabled); turn it on there")
	if len(x.p.callList()) != 0 {
		t.Fatal(x.p.callList())
	}
	h2 := makeHome(t, loopback)
	x2 := newHarness(t, h2, nil, nil)
	x2.p.installed["Pocket Agent unit-test"] = true
	x2.p.taskStatus = "Disabled"
	expectResult(t, x2.run(kv("type", "repair-supervision")), "refused", "the supervisor task is disabled in Task Scheduler (a choice made on this PC)")
	if calls := x2.p.callList(); contains(calls, "/Create /TN") || contains(calls, "/Run /TN") {
		t.Fatal(calls)
	}
}

func TestNeverWhileAnUpdateHoldsItsLock(t *testing.T) {
	h := makeHome(t, loopback)
	x := newHarness(t, h, nil, nil)
	x.setLock(RoleUpdate, Held(RoleUpdate, 9, "x"))
	expectResult(t, x.run(kv("type", "stop")), "failed", UpdateRunning)
	if dstr(h, "state") != "running" {
		t.Fatal("ran")
	}
	h2 := makeHome(t, loopback)
	n := 0
	x2 := newHarness(t, h2, nil, nil)
	x2.setLock(RoleUpdate, Held(RoleUpdate, 9, "x"))
	x2.onSleep = func() {
		n++
		if n == 3 {
			x2.setLock(RoleUpdate, LockState{State: LockFree})
		}
	}
	x2.run(kv("type", "stop"))
	if dstr(h2, "state") != "stopped" {
		t.Fatal("did not run after the update")
	}
}

func TestDiagnosticsBuiltSignedUploaded(t *testing.T) {
	h := makeHome(t, loopback)
	writeFile(t, filepath.Join(h, "agent.log"), "started\nghp_FAKEabcdefghijklmnopqrstu\n")
	x := newHarness(t, h, nil, nil)
	r := x.run(kv("type", "diagnostics"))
	var up *sent
	for _, s := range x.api.all() {
		if strings.HasSuffix(s.path, "/diagnostics") {
			s := s
			up = &s
		}
	}
	if up == nil || !up.raw || up.device != DEVICE || !up.signatureOK || up.payload.Value("deviceId") != DEVICE {
		t.Fatalf("%+v", up)
	}
	if strings.Join(up.payload.Keys(), ",") != "deviceId,actionId,ts,nonce,bundle" ||
		up.path != DiagnosticsPath(asStr(up.payload.Value("actionId"))) {
		t.Fatal(up.payload.Keys(), up.path)
	}
	if strings.Contains(asStr(up.payload.Value("bundle")), "ghp_FAKEabcdef") {
		t.Fatal("not redacted")
	}
	if !regexp.MustCompile(`^diagnostics uploaded \(\d+ KB\)$`).MatchString(asStr(r.Value("detail"))) {
		t.Fatal(js.MustStringify(r))
	}
}

func TestPollBackoffNeverThrows(t *testing.T) {
	h := makeHome(t, loopback)
	x := newHarness(t, h, nil, nil)
	x.api.push(pollAnswer{netErr: true}, pollAnswer{status: 503}, pollAnswer{status: 500}, pollAnswer{netErr: true},
		pollAnswer{status: 502}, pollAnswer{status: 503}, pollAnswer{status: 500})
	var waits []int64
	for i := 0; i < 7; i++ {
		waits = append(waits, x.g.PollOnce())
	}
	want := []int64{5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000}
	for i := range want {
		if waits[i] != want[i] {
			t.Fatal(waits)
		}
	}
	x.api.push(pollAnswer{})
	if w := x.g.PollOnce(); w > 5_000 {
		t.Fatal(w)
	}
	x.api.push(pollAnswer{netErr: true})
	if w := x.g.PollOnce(); w != 5_000 {
		t.Fatal(w)
	}
	if !x.logged("action poll: fetch failed") {
		t.Fatal(x.logs)
	}
}

func TestA401RevokedGoesToTheLatch(t *testing.T) {
	h := makeHome(t, loopback)
	x := newHarness(t, h, nil, nil)
	x.api.push(pollAnswer{revoke: "401-signed"})
	if w := x.g.PollOnce(); w < 60_000 {
		t.Fatal(w)
	}
	x.api.push(pollAnswer{})
	x.g.PollOnce()
	if strings.Join(x.auth, ",") != "revoked,sent" || !exists(filepath.Join(h, "guardian", "guardian.json")) {
		t.Fatal(x.auth)
	}
}

func TestARevocationCountsOnlyWhenSignedForThisRequest(t *testing.T) {
	h := makeHome(t, loopback)
	for _, c := range []string{"401-unsigned", "401-rogue", "401-wrong-nonce", "401-other-pc"} {
		x := newHarness(t, h, nil, nil)
		x.api.push(pollAnswer{revoke: c})
		x.g.PollOnce()
		if strings.Join(x.auth, ",") != "refused" {
			t.Fatal(c, x.auth)
		}
	}
	_ = os.Remove(TestActionKeysFile(h))
	x := newHarness(t, h, nil, nil)
	x.api.push(pollAnswer{revoke: "401-unsigned"})
	x.g.PollOnce()
	if strings.Join(x.auth, ",") != "refused" {
		t.Fatal(x.auth)
	}
}

func TestPollAnswered409IsReplayed(t *testing.T) {
	h := makeHome(t, loopback)
	var seen []bool
	x := newHarness(t, h, nil, func(c *ActionContext, _ *harness) { c.OnReplayed = func(r bool) { seen = append(seen, r) } })
	x.api.push(pollAnswer{status: 409})
	x.g.PollOnce()
	if len(seen) != 1 || !seen[0] || !x.logged("action poll: the API refused the poll as replayed") {
		t.Fatal(seen)
	}
}
