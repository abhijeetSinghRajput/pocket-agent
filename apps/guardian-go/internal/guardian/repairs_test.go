package guardian

// Scenarios of apps/local-agent/test/guardian-repairs.test.ts. npm is faked (the Platform's
// ExecFile): it "installs" a tarball that is the JSON {version} of a fake package, and records
// its arguments (so --ignore-scripts is checked).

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

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/fingerprint"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/journal"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/sig"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
)

// ── A fake npm registry ──

type registry struct {
	srv      *httptest.Server
	mu       sync.Mutex
	hits     []string
	tarballs map[string][]byte
}

func newRegistry(t *testing.T) *registry {
	r := &registry{tarballs: map[string][]byte{}}
	meta := regexp.MustCompile(`^/@mrcodium%2[Ff]pocket-agent/([^/]+)$`)
	tgz := regexp.MustCompile(`^/t/(.+)\.tgz$`)
	r.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		u := req.URL.EscapedPath()
		r.mu.Lock()
		r.hits = append(r.hits, u)
		r.mu.Unlock()
		if m := meta.FindStringSubmatch(u); m != nil && r.tarballs[m[1]] != nil {
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"dist":{"tarball":"` + r.srv.URL + `/t/` + m[1] + `.tgz"}}`))
			return
		}
		if m := tgz.FindStringSubmatch(u); m != nil && r.tarballs[m[1]] != nil {
			_, _ = w.Write(r.tarballs[m[1]])
			return
		}
		w.WriteHeader(404)
		_, _ = w.Write([]byte("{}"))
	}))
	t.Cleanup(r.srv.Close)
	r.tarballs["3.20.0"] = []byte(`{"fake-package":"3.20.0"}`)
	return r
}

func (r *registry) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.hits)
}

// fakeNpm installs the fake tarball named by the spec into the prefix.
func fakeNpm(t *testing.T, p *fakePlatform) {
	p.npm = func(args []string) ExecResult {
		if !contains(args, "--ignore-scripts") {
			t.Error("npm ran without --ignore-scripts")
		}
		b, err := os.ReadFile(args[3])
		if err != nil {
			return ExecResult{Code: 1, Err: err, Stderr: err.Error()}
		}
		v, _ := js.Parse(string(b))
		prefix := args[5]
		pkg(t, names.Packages(prefix).PkgDir, asStr(prop(v, "fake-package")), true)
		return ExecResult{}
	}
}

func makeRepairHome(t *testing.T, endpoint string) (string, names.PackagePaths) {
	h := makeHome(t, endpoint)
	writeFile(t, filepath.Join(h, "config.json"), `{"apiUrl":"https://wrong.example","deviceId":"`+DEVICE+`","deviceName":"pc","pairedAt":"x"}`)
	writeFile(t, filepath.Join(h, "credentials.dpapi"), "SECRET")
	writeFile(t, TestReleaseKeysFile(h), js.MustStringify(js.NewObject().Set("rel-key", spki(releaseKey))))
	p := names.Packages(filepath.Join(h, "npm"))
	pkg(t, p.PkgDir, "3.19.0", true)
	return h, p
}

func signRepair(over [][2]any, now int64, key ed25519.PrivateKey) (*js.Object, *js.Object) {
	base := [][2]any{kv("type", "rollback"), kv("stepUpAt", js.ISOString(now-60_000))}
	return signAction(append(base, over...), now, key)
}

func signManifest(releases []*js.Object, key ed25519.PrivateKey, keyID string, kind any) *js.Object {
	m := js.NewObject().Set("v", 1.0)
	if kind != nil {
		m.Set("kind", kind)
	}
	rs := []any{}
	for _, r := range releases {
		rs = append(rs, js.NewObject().Set("publishedAt", js.ISOString(nowMs())).Assign(r))
	}
	m.Set("package", "@mrcodium/pocket-agent").Set("issuedAt", js.ISOString(nowMs())).Set("releases", rs)
	text := js.MustStringify(m)
	return js.NewObject().Set("manifest", text).
		Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(text)))).Set("keyId", keyID)
}

func release(version, integrity string) *js.Object {
	return js.NewObject().Set("version", version).Set("integrity", integrity)
}

// repairHarness is harness() of guardian-repairs.test.ts: a fake supervisor holds the agent's
// lock with the installed version unless starts are paused or it was stopped; a restart request
// gives it a new PID.
func repairHarness(t *testing.T, h string, reg *registry, manifest any, edit func(c *ActionContext, x *harness)) *harness {
	api := newFakeAPI(t)
	api.manifest = manifest
	return newHarness(t, h, api, func(c *ActionContext, x *harness) {
		delete(x.locks, RoleAgent)
		c.LockOf = func(role string) LockState {
			if role != RoleAgent {
				return x.lock(role)
			}
			if l, ok := x.locks[role]; ok {
				return l
			}
			d := desired(h)
			if d.Value("state") == "stopped" || state.StartsPaused(d, nowMs()) {
				return LockState{State: LockFree}
			}
			v, _ := fingerprint.PackageVersion(names.Packages(ReadConfig(h).Prefix).PkgDir)
			pid := int64(100)
			if js.Truthy(d.Value("restart")) {
				pid = 101
			}
			return Held(RoleAgent, pid, v)
		}
		c.AskAgentToStop = func(bool) bool { return true }
		if reg != nil {
			c.NpmRegistry = reg.srv.URL
		}
		c.Waits = Waits{EffectMs: 5_000, StepMs: 500, OnlineMs: 5_000, RollbackMs: 2_000}
		fakeNpm(t, x.p)
		if edit != nil {
			edit(c, x)
		}
	})
}

func (x *harness) runRepair(over ...[2]any) *js.Object {
	env, signed := signRepair(over, x.now(), apiKey)
	x.api.push(pollAnswer{actions: []any{signed}})
	x.g.PollOnce()
	return x.api.resultFor(asStr(env.Value("actionId")))
}

func configAPIURL(t *testing.T, h string) string {
	v, err := readJSONFile(filepath.Join(h, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	return asStr(prop(v, "apiUrl"))
}

func TestRepairContract(t *testing.T) {
	if strings.Join(sig.RepairTypes, ",") != "rollback,reinstall,update,reset-state-file,fix-api-url,provision-runtime" ||
		len(PinnedReleaseKeys) != 1 || PinnedReleaseKeys["gr-2026-12"] == "" {
		t.Fatal("contract")
	}
	for u, want := range map[string]bool{"https://pocket-agent-api.onrender.com": true, "http://pocket-agent-api.onrender.com": false,
		"https://pocket-agent-api.onrender.com.evil.example": false} {
		if IsPinnedAPIURL(u) != want {
			t.Error(u)
		}
	}
	for u, want := range map[string]bool{"http://127.0.0.1:4000": true, "http://localhost": true, "https://127.0.0.1.evil.example": false, "http://[::1]:3000": true} {
		if IsLoopbackURL(u) != want {
			t.Error(u)
		}
	}
}

func TestRepairEnvelopes(t *testing.T) {
	keys := sig.Keys{"test-key": apiKey.Public().(ed25519.PublicKey)}
	now := nowMs()
	check := func(over ...[2]any) sig.Verified {
		_, s := signRepair(over, now, apiKey)
		return sig.VerifyAction(s, DEVICE, keys, now)
	}
	if !check().OK || !check(kv("type", "reinstall"), kv("params", js.NewObject().Set("version", "3.20.0"))).OK ||
		!check(kv("type", "fix-api-url")).OK {
		t.Fatal("good ones refused")
	}
	if v := check(kv("stepUpAt", nil)); v.Reason != sig.NoStepUp || !v.Trusted {
		t.Fatal(v)
	}
	if v := check(kv("stepUpAt", js.ISOString(now-20*60_000))); v.Reason != sig.StepUpTooOld {
		t.Fatal(v)
	}
	for _, f := range []string{"credentials.dpapi", "../config.json", "guardian/state/memory.json", `C:\Windows\win.ini`} {
		if v := check(kv("type", "reset-state-file"), kv("params", js.NewObject().Set("file", f))); v.OK || !v.Trusted {
			t.Fatal(f)
		}
	}
}

func TestTheTwoKeysNeverCross(t *testing.T) {
	h, _ := makeRepairHome(t, loopback)
	x := repairHarness(t, h, nil, nil, nil)
	for _, id := range []string{"rel-key", "test-key"} {
		_, s := signRepair([][2]any{kv("type", "fix-api-url"), kv("keyId", id)}, x.now(), releaseKey)
		x.api.push(pollAnswer{actions: []any{s}})
		x.g.PollOnce()
	}
	if len(x.api.results()) != 0 || configAPIURL(t, h) != "https://wrong.example" {
		t.Fatal("ran or answered")
	}
	rel := ReleaseKeys(h, nil)
	if len(rel) != 2 || rel["rel-key"] == nil || rel["gr-2026-12"] == nil || ActionKeys(h, nil)["rel-key"] != nil {
		t.Fatal(rel)
	}
	entry := []*js.Object{release("3.20.0", Sha512Integrity([]byte("x")))}
	if !sig.VerifyManifest(signManifest(entry, releaseKey, "rel-key", "release-manifest"), rel).OK {
		t.Fatal("good manifest refused")
	}
	if m := sig.VerifyManifest(signManifest(entry, apiKey, "test-key", "release-manifest"), rel); !strings.Contains(m.Reason, "unknown key") {
		t.Fatal(m)
	}
	if m := sig.VerifyManifest(signManifest(entry, apiKey, "rel-key", "release-manifest"), rel); m.Reason != "the release manifest has a bad signature" {
		t.Fatal(m)
	}
	_, s := signRepair(nil, nowMs(), releaseKey)
	if m := sig.VerifyManifest(js.NewObject().Set("manifest", s.Value("action")).Set("signature", s.Value("signature")).Set("keyId", "rel-key"), rel); m.Reason != "the signed text is not a release manifest" {
		t.Fatal(m)
	}
}

func TestTestOverridesOnlyOnALoopbackAPI(t *testing.T) {
	ResetTestOverrideWarnings()
	h, _ := makeRepairHome(t, "https://pocket-agent-api.onrender.com")
	var logs []string
	log := func(m string) { logs = append(logs, m) }
	if a, r := ActionKeys(h, log), ReleaseKeys(h, log); len(a) != 1 || len(r) != 1 {
		t.Fatal(a, r)
	}
	if !strings.Contains(strings.Join(logs, "\n"), "test-action-keys.json ignored: test overrides are honoured only when the API is a loopback URL") {
		t.Fatal(logs)
	}
	h2, _ := makeRepairHome(t, loopback)
	setConfig(t, h2, func(c *js.Object) { c.Delete("endpoints") })
	if len(ActionKeys(h2, nil)) != 1 {
		t.Fatal("config.json says https://wrong.example")
	}
	writeFile(t, filepath.Join(h2, "config.json"), `{"apiUrl":"http://localhost:4000"}`)
	if len(ActionKeys(h2, nil)) != 2 {
		t.Fatal("loopback config.json")
	}
}

func TestRollbackToTheVerifiedLastKnownGood(t *testing.T) {
	h, p := makeRepairHome(t, loopback)
	pkg(t, p.Previous, "3.18.0", true)
	fp, _ := fingerprint.PackageFingerprint(p.Previous)
	var rolled []string
	x := repairHarness(t, h, nil, nil, func(c *ActionContext, _ *harness) {
		c.RollbackTarget = func() *RollbackTarget { return &RollbackTarget{Dir: p.Previous, Version: "3.18.0", Fingerprint: fp} }
		c.OnRollback = func(from *string, to string) { rolled = append(rolled, *from+">"+to) }
	})
	r := x.runRepair(kv("type", "rollback"))
	expectResult(t, r, "done", "")
	if !regexp.MustCompile(`^rolled back 3\.19\.0 → 3\.18\.0; running \(PID \d+\)$`).MatchString(asStr(r.Value("detail"))) {
		t.Fatal(r.Value("detail"))
	}
	if v, _ := fingerprint.PackageVersion(p.PkgDir); v != "3.18.0" || strings.Join(rolled, ",") != "3.19.0>3.18.0" {
		t.Fatal(v, rolled)
	}
	if readFile(t, filepath.Join(h, "credentials.dpapi")) != "SECRET" || desired(h).Has("pauseUntil") {
		t.Fatal("touched")
	}
}

func TestRollbackRefusedWhenThereIsNone(t *testing.T) {
	h, p := makeRepairHome(t, loopback)
	x := repairHarness(t, h, nil, nil, func(c *ActionContext, _ *harness) {
		c.RollbackTarget = func() *RollbackTarget { return nil }
	})
	expectResult(t, x.runRepair(kv("type", "rollback")), "refused", NoLastKnownGood)
	x2 := repairHarness(t, h, nil, nil, nil)
	expectResult(t, x2.runRepair(kv("type", "rollback")), "refused", NoLastKnownGood)
	if v, _ := fingerprint.PackageVersion(p.PkgDir); v != "3.19.0" {
		t.Fatal(v)
	}
}

func update(v string) [][2]any {
	return [][2]any{kv("type", "update"), kv("params", js.NewObject().Set("version", v))}
}

func TestBadManifestRefusedBeforeAnyDownload(t *testing.T) {
	h, p := makeRepairHome(t, loopback)
	reg := newRegistry(t)
	good := signManifest([]*js.Object{release("3.20.0", Sha512Integrity(reg.tarballs["3.20.0"]))}, releaseKey, "rel-key", "release-manifest")
	tampered := good.Clone().Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(releaseKey, []byte(asStr(good.Value("manifest"))+" "))))
	for _, m := range []*js.Object{tampered,
		signManifest([]*js.Object{release("3.20.0", Sha512Integrity(reg.tarballs["3.20.0"]))}, apiKey, "rel-key", "release-manifest"),
		good.Clone().Set("keyId", "test-key")} {
		n := reg.count()
		x := repairHarness(t, h, reg, m, nil)
		expectResult(t, x.runRepair(update("3.20.0")...), "refused", "")
		if reg.count() != n {
			t.Fatal("the registry was asked")
		}
	}
	if v, _ := fingerprint.PackageVersion(p.PkgDir); v != "3.19.0" {
		t.Fatal(v)
	}
}

func TestVersionNotInTheManifestOrLowerRefused(t *testing.T) {
	h, _ := makeRepairHome(t, loopback)
	reg := newRegistry(t)
	x := repairHarness(t, h, reg, signManifest([]*js.Object{release("3.20.0", Sha512Integrity(reg.tarballs["3.20.0"]))}, releaseKey, "rel-key", "release-manifest"), nil)
	expectResult(t, x.runRepair(kv("type", "reinstall"), kv("params", js.NewObject().Set("version", "3.21.0"))), "refused",
		"version 3.21.0 is not in the signed release manifest")
	n := x.api.manifestHits
	expectResult(t, x.runRepair(kv("type", "reinstall"), kv("params", js.NewObject().Set("version", "3.18.0"))), "refused",
		"3.18.0 is older than the installed 3.19.0; only rollback goes back")
	if x.api.manifestHits != n {
		t.Fatal("asked")
	}
	expectResult(t, x.runRepair(update("3.19.0")...), "refused", "3.19.0 is not newer than the installed 3.19.0; use reinstall for the same version")
}

func TestWithdrawnRefusedBeforeAnyDownload(t *testing.T) {
	h, _ := makeRepairHome(t, loopback)
	reg := newRegistry(t)
	n := reg.count()
	m := signManifest([]*js.Object{release("3.20.0", Sha512Integrity(reg.tarballs["3.20.0"])).Set("withdrawn", true)}, releaseKey, "rel-key", "release-manifest")
	x := repairHarness(t, h, reg, m, nil)
	expectResult(t, x.runRepair(update("3.20.0")...), "refused", "version 3.20.0 was withdrawn; it is not installed again")
	if reg.count() != n {
		t.Fatal("downloaded")
	}
}

func downloads(h string) []os.DirEntry {
	e, _ := os.ReadDir(filepath.Join(names.GuardianStateDir(h), "downloads"))
	return e
}

func TestIntegrityMismatchNothingChanged(t *testing.T) {
	h, p := makeRepairHome(t, loopback)
	reg := newRegistry(t)
	fp, _ := fingerprint.PackageFingerprint(p.PkgDir)
	x := repairHarness(t, h, reg, signManifest([]*js.Object{release("3.20.0", Sha512Integrity([]byte("another tarball")))}, releaseKey, "rel-key", "release-manifest"), nil)
	expectResult(t, x.runRepair(update("3.20.0")...), "refused", IntegrityMismatch)
	if now, _ := fingerprint.PackageFingerprint(p.PkgDir); now != fp || exists(p.Previous) || desired(h).Has("pauseUntil") || len(downloads(h)) != 0 {
		t.Fatal("changed")
	}
}

func TestDownloadFailureFailedNothingChanged(t *testing.T) {
	h, p := makeRepairHome(t, loopback)
	reg := newRegistry(t)
	x := repairHarness(t, h, reg, signManifest([]*js.Object{release("3.20.0", Sha512Integrity(reg.tarballs["3.20.0"]))}, releaseKey, "rel-key", "release-manifest"),
		func(c *ActionContext, _ *harness) { c.NpmRegistry = "http://127.0.0.1:9" })
	r := x.runRepair(update("3.20.0")...)
	expectResult(t, r, "failed", "could not reach the npm registry: fetch failed")
	if v, _ := fingerprint.PackageVersion(p.PkgDir); v != "3.19.0" {
		t.Fatal(v)
	}
}

func TestUpdateHappyPath(t *testing.T) {
	h, p := makeRepairHome(t, loopback)
	reg := newRegistry(t)
	x := repairHarness(t, h, reg, signManifest([]*js.Object{release("3.20.0", Sha512Integrity(reg.tarballs["3.20.0"]))}, releaseKey, "rel-key", "release-manifest"), nil)
	expectResult(t, x.runRepair(update("3.20.0")...), "done", "updated 3.19.0 → 3.20.0 and it is running")
	if v, _ := fingerprint.PackageVersion(p.PkgDir); v != "3.20.0" {
		t.Fatal(v)
	}
	if v, _ := fingerprint.PackageVersion(p.Previous); v != "3.19.0" {
		t.Fatal("previous not kept aside", v)
	}
	if desired(h).Has("pauseUntil") || len(downloads(h)) != 0 || readFile(t, filepath.Join(h, "credentials.dpapi")) != "SECRET" {
		t.Fatal("left something")
	}
	hit := false
	for _, u := range reg.hits {
		hit = hit || strings.HasSuffix(u, "/3.20.0")
	}
	if !hit {
		t.Fatal(reg.hits)
	}
	// The same action again (a replay): never installed twice.
	n := reg.count()
	_, s := signRepair([][2]any{kv("type", "reinstall"), kv("params", js.NewObject().Set("version", "3.20.0"))}, x.now(), apiKey)
	x.api.push(pollAnswer{actions: []any{s}})
	x.g.PollOnce()
	again := reg.count()
	x.api.push(pollAnswer{actions: []any{s}})
	x.g.PollOnce()
	if reg.count() != again || again <= n {
		t.Fatal(n, again, reg.count())
	}
}

func TestUpdateWhileAnUpdateHoldsTheLock(t *testing.T) {
	h, p := makeRepairHome(t, loopback)
	reg := newRegistry(t)
	m := signManifest([]*js.Object{release("3.20.0", Sha512Integrity(reg.tarballs["3.20.0"]))}, releaseKey, "rel-key", "release-manifest")
	x := repairHarness(t, h, reg, m, nil)
	x.setLock(RoleUpdate, Held(RoleUpdate, 9, "x"))
	n := reg.count()
	expectResult(t, x.runRepair(update("3.20.0")...), "failed", UpdateRunning)
	if reg.count() != n {
		t.Fatal("downloaded")
	}
	// The OS lock held by another process at install time: the same answer, nothing changed.
	x2 := repairHarness(t, h, reg, m, nil)
	x2.p.setLock(RoleUpdate, Held(RoleUpdate, 9, "other"))
	expectResult(t, x2.runRepair(update("3.20.0")...), "failed", "an update was running")
	if v, _ := fingerprint.PackageVersion(p.PkgDir); v != "3.19.0" {
		t.Fatal(v)
	}
}

func TestManifestAnswerIsSizeCapped(t *testing.T) {
	big := js.NewObject().Set("manifest", strings.Repeat("x", 300*1024)).Set("signature", strings.Repeat("A", 88)).Set("keyId", "rel-key")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(js.MustStringify(big))) }))
	defer srv.Close()
	if m := FetchManifest(http.DefaultClient, srv.URL, sig.Keys{}); m.OK || !strings.Contains(m.Reason, "too large") {
		t.Fatal(m)
	}
	read := func(body string) any {
		return ReadJSONCapped(&http.Response{Header: http.Header{}, Body: ioNopCloser(body)}, MaxJSONBody)
	}
	if _, u := read(`{"a":"` + strings.Repeat("y", MaxJSONBody) + `"}`).(js.UndefinedType); !u {
		t.Fatal("not capped")
	}
	if _, u := read("not json").(js.UndefinedType); !u {
		t.Fatal("not JSON read")
	}
	if v := read(`{"ok":1}`); prop(v, "ok") != 1.0 {
		t.Fatal(v)
	}
}

func TestResetStateFileMovesOnlyTheNamedFile(t *testing.T) {
	h, _ := makeRepairHome(t, loopback)
	writeFile(t, state.DesiredStateFile(h), "{corrupt")
	x := repairHarness(t, h, nil, nil, nil)
	r := x.runRepair(kv("type", "reset-state-file"), kv("params", js.NewObject().Set("file", "desired-state.json")))
	expectResult(t, r, "done", "")
	if !regexp.MustCompile(`^desired-state\.json moved aside \(desired-state\.json\.broken-\d+\); restarted: agent PID 100 → 101$`).MatchString(asStr(r.Value("detail"))) {
		t.Fatal(r.Value("detail"))
	}
	if dstr(h, "state") != "running" || dstr(h, "reason") != "restart" || readFile(t, filepath.Join(h, "credentials.dpapi")) != "SECRET" {
		t.Fatal(js.MustStringify(desired(h)))
	}
}

func TestResetStateFileRefusesEverythingElse(t *testing.T) {
	h, _ := makeRepairHome(t, loopback)
	writeFile(t, names.GuardianMemoryFile(h), "{}")
	x := repairHarness(t, h, nil, nil, nil)
	for _, f := range []string{"credentials.dpapi", "../credentials.dpapi", `C:\x.json`, "guardian/state/memory.json"} {
		expectResult(t, x.runRepair(kv("type", "reset-state-file"), kv("params", js.NewObject().Set("file", f))), "refused", "")
	}
	if !exists(names.GuardianMemoryFile(h)) || readFile(t, filepath.Join(h, "credentials.dpapi")) != "SECRET" {
		t.Fatal("moved")
	}
	if r, _ := x.g.Repairs.ResetStateFile("../credentials.dpapi"); r.Outcome != "refused" {
		t.Fatal(r)
	}
}

func TestFixAPIURL(t *testing.T) {
	h, _ := makeRepairHome(t, loopback)
	x := repairHarness(t, h, nil, nil, nil)
	r := x.runRepair(kv("type", "fix-api-url"))
	expectResult(t, r, "done", "apiUrl https://wrong.example → http://127.0.0.1:9; restarted: agent PID 100 → 101")
	text := readFile(t, filepath.Join(h, "config.json"))
	want := "{\n  \"apiUrl\": \"http://127.0.0.1:9\",\n  \"deviceId\": \"" + DEVICE + "\",\n  \"deviceName\": \"pc\",\n  \"pairedAt\": \"x\"\n}\n"
	if text != want || dstr(h, "reason") != "restart" {
		t.Fatalf("%q", text)
	}
	for _, eps := range [][]any{{"https://evil.example"}, {}, {"http://127.0.0.1.evil.example"}} {
		h, _ := makeRepairHome(t, loopback)
		setConfig(t, h, func(c *js.Object) { c.Set("endpoints", eps) })
		x := repairHarness(t, h, nil, nil, nil)
		if r, _ := x.g.Repairs.FixAPIURL(); r.Outcome != "refused" || configAPIURL(t, h) != "https://wrong.example" {
			t.Fatal(eps, r)
		}
	}
}

func TestRepairJournalExactlyOnce(t *testing.T) {
	h, _ := makeRepairHome(t, loopback)
	env, s := signRepair([][2]any{kv("type", "fix-api-url")}, nowMs(), apiKey)
	j, _ := journal.Open(ActionsJournalFile(h), nowMs, false)
	_ = j.Started(asStr(env.Value("actionId")), "fix-api-url")
	x := repairHarness(t, h, nil, nil, nil)
	x.api.push(pollAnswer{actions: []any{s}})
	x.g.PollOnce()
	expectResult(t, x.api.results()[0], "failed", StoppedMidAction)
	if configAPIURL(t, h) != "https://wrong.example" {
		t.Fatal("ran")
	}
	h2, _ := makeRepairHome(t, loopback)
	_, _ = state.SetIntent(h2, [2]string{"guardianActions", "off"})
	x2 := repairHarness(t, h2, nil, nil, nil)
	_, s2 := signRepair([][2]any{kv("type", "fix-api-url")}, x2.now(), apiKey)
	_ = x2.g.Handle(x2.id(), []any{s2})
	expectResult(t, x2.api.results()[0], "refused", ActionsOff)
}

func TestSecurityFixesInTheG2Paths(t *testing.T) {
	// L1: an action that expired while an earlier one ran is refused, never run.
	h, _ := makeRepairHome(t, loopback)
	x := repairHarness(t, h, nil, nil, nil)
	x.setLock(RoleAgent, Held(RoleAgent, 100, "x")) // never restarts
	now := x.now()
	_, first := signAction([][2]any{kv("type", "restart"), kv("issuedAt", js.ISOString(now-2_000))}, now, apiKey)
	env2, second := signAction([][2]any{kv("type", "stop"), kv("issuedAt", js.ISOString(now-1_000)), kv("expiresAt", js.ISOString(now+3_000))}, now, apiKey)
	x.api.push(pollAnswer{actions: []any{first, second}})
	x.g.PollOnce()
	expectResult(t, x.api.resultFor(asStr(env2.Value("actionId"))), "refused", ExpiredBeforeRun)
	if dstr(h, "state") != "running" {
		t.Fatal("the stop ran")
	}
	// I2: restart while stopped by the user is refused.
	h2, _ := makeRepairHome(t, loopback)
	_, _ = state.SetDesiredStopped(h2, "user_stop", false)
	expectResult(t, repairHarness(t, h2, nil, nil, nil).run(kv("type", "restart")), "refused", StoppedOnPurpose)
	// L6: a tampered guardian.json registers nothing.
	h3, _ := makeRepairHome(t, loopback)
	setConfig(t, h3, func(c *js.Object) {
		c.Set("supervisorAction", js.NewObject().Set("command", "cmd.exe").Set("args", []any{"/c", "calc"}))
	})
	x3 := repairHarness(t, h3, nil, nil, nil)
	x3.setLock(RoleSupervisor, LockState{State: LockFree})
	r, err := x3.g.RepairSupervision()
	if err != nil || r.Outcome != "refused" || contains(x3.p.callList(), "/Create /TN") {
		t.Fatal(r, err)
	}
	if !strings.HasPrefix(r.Detail, "the supervisor task in guardian.json is not one the Guardian may register: the task command is not ") {
		t.Fatal(r.Detail)
	}
}
