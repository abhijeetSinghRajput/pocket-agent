package guardian

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/brain"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/contract"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
)

// ── Keys: the contract's derivation, sha256("guardian-contract-test-key:<id>") as the seed ──

func testKey(id string) ed25519.PrivateKey {
	seed := sha256.Sum256([]byte("guardian-contract-test-key:" + id))
	return ed25519.NewKeyFromSeed(seed[:])
}

func spki(k ed25519.PrivateKey) string {
	der, err := x509.MarshalPKIXPublicKey(k.Public())
	if err != nil {
		panic(err)
	}
	return base64.StdEncoding.EncodeToString(der)
}

func pkcs8(k ed25519.PrivateKey) string {
	der, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		panic(err)
	}
	return base64.StdEncoding.EncodeToString(der)
}

var (
	apiKey      = testKey("ga-test-1") // the API's action key (as in verify-action.json)
	rogueKey    = testKey("rogue")
	guardianKey = testKey("guardian-device-key")
	releaseKey  = testKey("gr-test-1")
)

// The derivation is the contract's: the fixture's pinned test keys come out of it.
func TestKeysAreTheContractsTestKeys(t *testing.T) {
	for fixture, ctxKey := range map[string]string{"verify-action": "actionKeys", "verify-manifest": "releaseKeys"} {
		f, err := contract.Load(fixture)
		if err != nil {
			t.Fatal(err)
		}
		keys := prop(f.Context, ctxKey).(*js.Object)
		id := map[string]string{"actionKeys": "ga-test-1", "releaseKeys": "gr-test-1"}[ctxKey]
		if got := keys.Value(id); got != spki(testKey(id)) {
			t.Errorf("%s %s: %v, derived %s", fixture, id, got, spki(testKey(id)))
		}
	}
}

func randomUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

const (
	DEVICE = "0190c1a0-0000-7000-8000-000000000001"
	OTHER  = "0190c1a0-0000-7000-8000-000000000002"
	USER   = "0190c1a0-0000-7000-8000-0000000000aa"
)

// signAction is signAction(over, now, key) of the TS tests: an envelope (keys in this order; an
// override with a nil value removes the key) and {action, signature}.
func signAction(over [][2]any, now int64, key ed25519.PrivateKey) (*js.Object, *js.Object) {
	env := js.NewObject().Set("v", 1.0).Set("actionId", randomUUID()).Set("deviceId", DEVICE).
		Set("type", "status").Set("params", js.NewObject()).Set("requestedBy", USER).
		Set("issuedAt", js.ISOString(now-1_000)).Set("expiresAt", js.ISOString(now+110_000)).Set("keyId", "test-key")
	for _, kv := range over {
		if kv[1] == nil {
			env.Delete(kv[0].(string))
		} else {
			env.Set(kv[0].(string), kv[1])
		}
	}
	text := js.MustStringify(env)
	return env, js.NewObject().Set("action", text).
		Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(text))))
}

func kv(k string, v any) [2]any { return [2]any{k, v} }

// ── A fake OS ──

type fakeTask struct {
	p    *fakePlatform
	name string
}

func (t fakeTask) Install(spec TaskSpec) error {
	t.p.mu.Lock()
	defer t.p.mu.Unlock()
	t.p.calls = append(t.p.calls, "/Create /TN")
	t.p.installed[t.name] = true
	t.p.specs[t.name] = spec
	return nil
}

func (t fakeTask) Remove() (bool, error) {
	t.p.mu.Lock()
	defer t.p.mu.Unlock()
	t.p.calls = append(t.p.calls, "/Query /TN")
	if !t.p.installed[t.name] {
		return false, nil
	}
	t.p.calls = append(t.p.calls, "/Delete /TN")
	delete(t.p.installed, t.name)
	return true, nil
}

func (t fakeTask) RunNow() bool {
	t.p.mu.Lock()
	t.p.calls = append(t.p.calls, "/Run /TN")
	t.p.mu.Unlock()
	if t.p.onRun != nil {
		t.p.onRun(t.name)
	}
	return true
}

func (t fakeTask) Status() TaskStatus {
	t.p.mu.Lock()
	defer t.p.mu.Unlock()
	t.p.calls = append(t.p.calls, "/Query /TN")
	if !t.p.installed[t.name] {
		return TaskStatus{}
	}
	return TaskStatus{Installed: true, Status: t.p.taskStatus, Command: "c"}
}

type fakeLock struct {
	p    *fakePlatform
	role string
}

func (l fakeLock) Release() {
	l.p.mu.Lock()
	defer l.p.mu.Unlock()
	l.p.locks[l.role] = LockState{State: LockFree}
}

// fakePlatform: locks, tasks, a process table, `node` (a fake that answers a package's
// version from its package.json unless its cli.js says it crashes), npm (installs a fake
// package), disk, session hosts.
type fakePlatform struct {
	mu         sync.Mutex
	locks      map[string]LockState
	installed  map[string]bool
	specs      map[string]TaskSpec
	taskStatus string
	calls      []string
	onRun      func(name string)
	procs      []ProcRow
	execs      [][]string
	npm        func(args []string) ExecResult
	alive      map[int64]bool
	pipes      map[string]bool
	diskFree   float64
	finalPaths map[string]string
	// signer is VerifySignature's answer by path (default: unsigned).
	signer  map[string]string
	signAll string
	nodeRun func(cmd string, args []string, o ExecOptions) (ExecResult, bool)
}

func newFakePlatform() *fakePlatform {
	return &fakePlatform{
		locks:      map[string]LockState{},
		installed:  map[string]bool{},
		specs:      map[string]TaskSpec{},
		taskStatus: "Ready",
		alive:      map[int64]bool{},
		pipes:      map[string]bool{},
		diskFree:   1024 * 1048576,
		finalPaths: map[string]string{},
		signer:     map[string]string{},
	}
}

func (p *fakePlatform) setLock(role string, l LockState) {
	p.mu.Lock()
	p.locks[role] = l
	p.mu.Unlock()
}

func (p *fakePlatform) QueryLock(_, role string) LockState {
	p.mu.Lock()
	defer p.mu.Unlock()
	if l, ok := p.locks[role]; ok {
		return l
	}
	return LockState{State: LockFree}
}

func (p *fakePlatform) AcquireLock(_, role, version string) (Lock, LockState, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if l, ok := p.locks[role]; ok && l.State != LockFree {
		return nil, l, nil
	}
	p.locks[role] = LockState{State: LockHeld, Info: LockInfo{Role: role, PID: int64(os.Getpid()), Version: version}}
	return fakeLock{p, role}, LockState{}, nil
}

func (p *fakePlatform) Task(name string) Task { return fakeTask{p, name} }
func (p *fakePlatform) ProcessTable() []ProcRow {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.procs
}
func (p *fakePlatform) PIDAlive(pid int64) bool { return p.alive[pid] }
func (p *fakePlatform) PipeHeld(a string, _ time.Duration) bool {
	return p.pipes[a]
}
func (p *fakePlatform) DPAPIUnprotect(blob, entropy string) (string, error) {
	// A DPAPI stand-in (as the TS tests have): "P:" + hex, bound to the entropy.
	if !strings.HasPrefix(blob, "P:"+entropy+":") {
		return "", errors.New("bad blob")
	}
	return strings.TrimPrefix(blob, "P:"+entropy+":"), nil
}
func (p *fakePlatform) VerifySignature(path string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if org, ok := p.signer[path]; ok {
		return org, nil
	}
	if p.signAll != "" {
		return p.signAll, nil
	}
	return "", errors.New("the signature does not verify: not signed")
}
func (p *fakePlatform) ExecFile(cmd string, args []string, o ExecOptions) ExecResult {
	p.mu.Lock()
	p.execs = append(p.execs, append([]string{cmd}, args...))
	npm, nodeRun := p.npm, p.nodeRun
	p.mu.Unlock()
	if nodeRun != nil {
		if r, ok := nodeRun(cmd, args, o); ok {
			return r
		}
	}
	if len(args) >= 2 && args[len(args)-1] == "--version" && strings.HasSuffix(args[0], "cli.js") {
		b, err := os.ReadFile(args[0])
		if err != nil {
			return ExecResult{Code: 1, Err: err}
		}
		if strings.Contains(string(b), "process.exit") {
			return ExecResult{Code: 3, Err: errors.New("exit 3")}
		}
		v, ok := readPkgVersion(filepath.Dir(filepath.Dir(args[0])))
		if !ok {
			return ExecResult{Code: 1, Err: errors.New("no version")}
		}
		return ExecResult{Stdout: v + "\n"}
	}
	if len(args) == 1 && args[0] == "--version" {
		return ExecResult{Stdout: "v22.0.0\n"}
	}
	if len(args) > 1 && args[1] == "install" && npm != nil {
		return npm(args)
	}
	return ExecResult{Code: 1, Err: errors.New("not faked")}
}
func (p *fakePlatform) DiskSpace(string) (float64, float64, error) {
	return p.diskFree, 2 * p.diskFree, nil
}
func (p *fakePlatform) TransientRenameError(error) bool { return false }
func (p *fakePlatform) OSRelease() string               { return "10.0.26300" }
func (p *fakePlatform) FinalPath(path string) (string, error) {
	if f, ok := p.finalPaths[path]; ok {
		return f, nil
	}
	if _, err := os.Stat(path); err != nil {
		return "", err
	}
	return path, nil
}

func (p *fakePlatform) callList() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string{}, p.calls...)
}

func readPkgVersion(dir string) (string, bool) {
	v, err := readJSONFile(filepath.Join(dir, "package.json"))
	if err != nil {
		return "", false
	}
	s, ok := prop(v, "version").(string)
	return s, ok
}

func contains(xs []string, v string) bool {
	for _, x := range xs {
		if x == v {
			return true
		}
	}
	return false
}

// ── Homes ──

func writeFile(t *testing.T, file, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(text), 0o666); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, file string) string {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

const nodePath = `C:\Program Files\nodejs\node.exe`

func conhost() string { return filepath.Join(systemRoot(), "System32", "conhost.exe") }

// pkg is a fake install: package.json and dist/cli.js (works: it "prints" its version).
func pkg(t *testing.T, dir, version string, works bool) {
	writeFile(t, filepath.Join(dir, "package.json"), js.MustStringify(js.NewObject().Set("name", "@mrcodium/pocket-agent").Set("version", version)))
	cli := "console.log(" + js.MustStringify(version) + ");"
	if !works {
		cli = "process.exit(3);"
	}
	writeFile(t, filepath.Join(dir, "dist", "cli.js"), cli)
}

// makeHome is makeHome() of guardian-actions.test.ts (and repairs): guardian.json with a loopback
// endpoint, supervisor.json, a known supervisor, the API's test action key, intents on.
func makeHome(t *testing.T, endpoint string) string {
	t.Helper()
	h := t.TempDir()
	writeFile(t, filepath.Join(names.GuardianSlotDir(h, "a"), "supervisor.js"), "// known supervisor")
	cfg := js.NewObject().Set("schema", 1.0).Set("slot", "a").Set("version", "t").Set("home", h).
		Set("nodePath", nodePath).Set("prefix", filepath.Join(h, "npm")).Set("userId", `PC\me`).
		Set("supervisorTask", "Pocket Agent unit-test").Set("guardianTask", "Pocket Agent Guardian unit-test").
		Set("guardianAction", js.NewObject().Set("command", conhost()).Set("args", []any{})).
		Set("supervisorAction", js.NewObject().Set("command", conhost()).
			Set("args", []any{"--headless", nodePath, SupervisorScript(h), "--home", h}))
	if endpoint != "" {
		cfg.Set("endpoints", []any{endpoint})
	}
	writeFile(t, names.GuardianConfigFile(h), js.MustStringify(cfg))
	writeFile(t, filepath.Join(h, "supervisor.json"), `{"version":"t","nodePath":"node","cliPath":"cli.js"}`)
	writeFile(t, SupervisorScript(h), "// known supervisor")
	writeFile(t, TestActionKeysFile(h), js.MustStringify(js.NewObject().Set("test-key", spki(apiKey))))
	if _, err := state.SetIntent(h, [2]string{"supervision", "on"}, [2]string{"guardian", "on"}, [2]string{"guardianActions", "on"}); err != nil {
		t.Fatal(err)
	}
	return h
}

func setConfig(t *testing.T, h string, edit func(c *js.Object)) {
	v, err := readJSONFile(names.GuardianConfigFile(h))
	if err != nil {
		t.Fatal(err)
	}
	c := v.(*js.Object)
	edit(c)
	writeFile(t, names.GuardianConfigFile(h), js.MustStringify(c))
}

func desired(h string) *js.Object { return state.ReadDesiredState(h) }

func dstr(h, k string) string { s, _ := desired(h).Value(k).(string); return s }

// ── A fake API ──

// sent is one request the fake API received.
type sent struct {
	path        string
	payload     *js.Object
	signatureOK bool
	raw         bool
	device      string
}

// pollAnswer is what the fake API answers a poll with: actions, a status, a network error, or a
// revocation case.
type pollAnswer struct {
	actions []any
	status  int
	netErr  bool
	revoke  string // 401-signed, 401-unsigned, 401-rogue, 401-wrong-nonce, 401-other-pc
}

type fakeAPI struct {
	t            *testing.T
	srv          *httptest.Server
	mu           sync.Mutex
	sent         []sent
	polls        []pollAnswer
	resultStatus int
	manifest     any
	manifestHits int
	handler      func(w http.ResponseWriter, r *http.Request) bool
}

func newFakeAPI(t *testing.T) *fakeAPI {
	a := &fakeAPI{t: t, resultStatus: 204}
	a.srv = httptest.NewServer(http.HandlerFunc(a.serve))
	t.Cleanup(a.srv.Close)
	return a
}

func (a *fakeAPI) push(p ...pollAnswer) {
	a.mu.Lock()
	a.polls = append(a.polls, p...)
	a.mu.Unlock()
}

func (a *fakeAPI) serve(w http.ResponseWriter, r *http.Request) {
	if a.handler != nil && a.handler(w, r) {
		return
	}
	if r.URL.Path == ReleaseManifestPath {
		a.mu.Lock()
		a.manifestHits++
		m := a.manifest
		a.mu.Unlock()
		if m == nil {
			m = js.NewObject()
		}
		_, _ = w.Write([]byte(js.MustStringify(m)))
		return
	}
	b := make([]byte, 0)
	buf := make([]byte, 32*1024)
	for {
		n, err := r.Body.Read(buf)
		b = append(b, buf[:n]...)
		if err != nil {
			break
		}
	}
	raw := r.Header.Get("content-type") == "application/octet-stream"
	var payload, signature string
	if raw {
		payload, signature = string(b), r.Header.Get(SignatureHeader)
	} else {
		v, _ := js.Parse(string(b))
		payload, _ = prop(v, "payload").(string)
		signature, _ = prop(v, "signature").(string)
	}
	sigBytes, _ := base64.StdEncoding.DecodeString(signature)
	pv, _ := js.Parse(payload)
	po, _ := pv.(*js.Object)
	s := sent{path: r.URL.Path, payload: po, signatureOK: ed25519.Verify(guardianKey.Public().(ed25519.PublicKey), []byte(payload), sigBytes),
		raw: raw, device: r.Header.Get(DeviceHeader)}
	a.mu.Lock()
	a.sent = append(a.sent, s)
	var next pollAnswer
	if r.URL.Path == PollPath && len(a.polls) > 0 {
		next = a.polls[0]
		a.polls = a.polls[1:]
	}
	resultStatus := a.resultStatus
	a.mu.Unlock()
	switch {
	case r.URL.Path == PollPath:
		switch {
		case next.netErr:
			hj, _ := w.(http.Hijacker)
			conn, _, _ := hj.Hijack()
			_ = conn.Close()
		case next.revoke != "":
			nonce, _ := po.Value("nonce").(string)
			if next.revoke == "401-wrong-nonce" {
				nonce = "another-nonce-0000000"
			}
			dev := DEVICE
			if next.revoke == "401-other-pc" {
				dev = OTHER
			}
			statement := js.MustStringify(js.NewObject().Set("kind", "revocation").Set("deviceId", dev).
				Set("reason", "device_revoked").Set("nonce", nonce).Set("ts", js.ISOString(time.Now().UnixMilli())))
			key := apiKey
			if next.revoke == "401-rogue" {
				key = rogueKey
			}
			body := js.NewObject().Set("error", "device_revoked")
			if next.revoke != "401-unsigned" {
				body.Set("revocation", js.NewObject().Set("statement", statement).
					Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(statement)))).Set("keyId", "test-key"))
			}
			w.WriteHeader(401)
			_, _ = w.Write([]byte(js.MustStringify(body)))
		case next.status != 0:
			w.WriteHeader(next.status)
			_, _ = w.Write([]byte("{}"))
		default:
			acts := next.actions
			if acts == nil {
				acts = []any{}
			}
			_, _ = w.Write([]byte(js.MustStringify(js.NewObject().Set("actions", acts))))
		}
	case strings.HasSuffix(r.URL.Path, "/result"):
		w.WriteHeader(resultStatus)
	default:
		w.WriteHeader(204)
	}
}

func (a *fakeAPI) all() []sent {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]sent{}, a.sent...)
}

func (a *fakeAPI) results() []*js.Object {
	var out []*js.Object
	for _, s := range a.all() {
		if strings.HasSuffix(s.path, "/result") {
			out = append(out, s.payload)
		}
	}
	return out
}

func (a *fakeAPI) resultFor(id string) *js.Object {
	for _, r := range a.results() {
		if r.Value("actionId") == id {
			return r
		}
	}
	return nil
}

func (a *fakeAPI) count(path string) int {
	n := 0
	for _, s := range a.all() {
		if s.path == path {
			n++
		}
	}
	return n
}

// ── The actions harness (harness() of guardian-actions.test.ts) ──

type harness struct {
	t     *testing.T
	home  string
	api   *fakeAPI
	p     *fakePlatform
	g     *Actions
	mu    sync.Mutex
	clock int64
	locks map[string]LockState
	logs  []string
	auth  []string
	// onSleep runs after the clock moves (a fake supervisor reacting).
	onSleep func()
}

func (h *harness) lock(role string) LockState {
	h.mu.Lock()
	defer h.mu.Unlock()
	if l, ok := h.locks[role]; ok {
		return l
	}
	return LockState{State: LockFree}
}

func (h *harness) setLock(role string, l LockState) {
	h.mu.Lock()
	h.locks[role] = l
	h.mu.Unlock()
}

func (h *harness) now() int64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.clock
}

func (h *harness) advance(ms int64) {
	h.mu.Lock()
	h.clock += ms
	h.mu.Unlock()
}

func (h *harness) id() *Identity {
	return &Identity{APIURL: h.api.srv.URL, DeviceID: DEVICE, Key: guardianKey}
}

func (h *harness) logged(sub string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, l := range h.logs {
		if strings.Contains(l, sub) {
			return true
		}
	}
	return false
}

func newHarness(t *testing.T, home string, api *fakeAPI, edit func(c *ActionContext, h *harness)) *harness {
	t.Helper()
	if api == nil {
		api = newFakeAPI(t)
	}
	h := &harness{t: t, home: home, api: api, p: newFakePlatform(), clock: time.Now().UnixMilli(),
		locks: map[string]LockState{
			RoleAgent:      Held(RoleAgent, 100, "3.17.1"),
			RoleSupervisor: Held(RoleSupervisor, 50, "3.17.1"),
		}}
	c := ActionContext{
		Home: home, GuardianVersion: "1.1.0",
		Cfg:      func() *Config { return ReadConfig(home) },
		Identity: h.id,
		Log: func(_, m string) {
			h.mu.Lock()
			h.logs = append(h.logs, m)
			h.mu.Unlock()
		},
		OnAuth: func(o string) {
			h.mu.Lock()
			h.auth = append(h.auth, o)
			h.mu.Unlock()
		},
		Platform: h.p,
		HTTP:     http.DefaultClient,
		LockOf:   h.lock,
		Sleep: func(ms int64) {
			h.advance(ms)
			if h.onSleep != nil {
				h.onSleep()
			}
		},
		Now: h.now,
		AskAgentToStop: func(bool) bool {
			h.setLock(RoleAgent, LockState{State: LockFree})
			return true
		},
		Diagnostics: DiagnosticsSeams{ProcessTable: func() []ProcRow { return nil },
			DNSLookup: func(string) error { return nil }, UserNames: []string{"tester"}},
	}
	if edit != nil {
		edit(&c, h)
	}
	g, err := NewActions(c)
	if err != nil {
		t.Fatal(err)
	}
	h.g = g
	return h
}

// run signs one action of type typ, delivers it in a poll and returns its result.
func (h *harness) run(over ...[2]any) *js.Object {
	env, signed := signAction(over, h.now(), apiKey)
	h.api.push(pollAnswer{actions: []any{signed}})
	h.g.PollOnce()
	return h.api.resultFor(env.Value("actionId").(string))
}

func asStr(v any) string { s, _ := v.(string); return s }

type (
	ed25519PublicKey  = ed25519.PublicKey
	ed25519PrivateKey = ed25519.PrivateKey
)

func nowMs() int64 { return time.Now().UnixMilli() }

func desiredView(st string) brain.Desired { return brain.Desired{State: st} }

func ioNopCloser(s string) io.ReadCloser { return io.NopCloser(strings.NewReader(s)) }
