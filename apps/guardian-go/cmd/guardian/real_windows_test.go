//go:build windows

package main

// The binary for real, against a temp home and a local fake API: real DPAPI key, real named-pipe
// lock, real process table and Task Scheduler queries (supervision is off in this home, so no
// task is ever registered or run). One run: the lock is held by the child, health.json is
// written by a tick, a signed heartbeat arrives, a signed "status" action is answered, and the
// lock frees when the process ends. Skipped with -short.

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/guardian"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/dpapi"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
)

const realDevice = "0190c1a0-0000-7000-8000-00000000d001"

func uuid() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func put(t *testing.T, file, text string) {
	t.Helper()
	must(t, os.MkdirAll(filepath.Dir(file), 0o777))
	must(t, os.WriteFile(file, []byte(text), 0o600))
}

// buildBinary builds this command into dir (go from this toolchain).
func buildBinary(t *testing.T, dir string) string {
	t.Helper()
	exe := filepath.Join(dir, "guardian.exe")
	out, err := exec.Command(filepath.Join(runtime.GOROOT(), "bin", "go"), "build", "-o", exe, ".").CombinedOutput()
	if err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	return exe
}

type realAPI struct {
	mu      sync.Mutex
	beats   []*js.Object
	results map[string]*js.Object
	actions []any
	pub     ed25519.PublicKey
}

func (a *realAPI) serve(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	v, _ := js.Parse(string(b))
	payload, _ := js.Parse(fmt.Sprint(prop(v, "payload")))
	sigb, _ := base64.StdEncoding.DecodeString(fmt.Sprint(prop(v, "signature")))
	ok := ed25519.Verify(a.pub, []byte(fmt.Sprint(prop(v, "payload"))), sigb)
	a.mu.Lock()
	defer a.mu.Unlock()
	switch {
	case r.URL.Path == guardian.HeartbeatPath && ok:
		a.beats = append(a.beats, payload.(*js.Object))
		w.WriteHeader(204)
	case r.URL.Path == guardian.PollPath && ok:
		acts := a.actions
		a.actions = nil
		if acts == nil {
			acts = []any{}
		}
		_, _ = w.Write([]byte(js.MustStringify(js.NewObject().Set("actions", acts))))
	case strings.HasSuffix(r.URL.Path, "/result") && ok:
		a.results[r.URL.Path] = payload.(*js.Object)
		w.WriteHeader(204)
	default:
		w.WriteHeader(404)
	}
}

func prop(v any, k string) any {
	if o, ok := v.(*js.Object); ok {
		return o.Value(k)
	}
	return nil
}

func TestRealRun(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the binary")
	}
	root := t.TempDir()
	exe := buildBinary(t, root)
	home := filepath.Join(root, "home")

	// The Guardian's key, for real (DPAPI), registered.
	pubText, err := dpapi.EnsureGuardianKey(home)
	must(t, err)
	der, _ := base64.StdEncoding.DecodeString(pubText)
	pk, err := x509.ParsePKIXPublicKey(der)
	must(t, err)
	put(t, guardian.RegisteredFile(home), js.ISOString(time.Now().UnixMilli())+"\n"+pubText+"\n")

	api := &realAPI{results: map[string]*js.Object{}, pub: pk.(ed25519.PublicKey)}
	srv := httptest.NewServer(http.HandlerFunc(api.serve))
	defer srv.Close()

	// The API's action key (a test key: honoured with a loopback API only).
	actPub, actKey, _ := ed25519.GenerateKey(rand.Reader)
	spki, _ := x509.MarshalPKIXPublicKey(actPub)
	put(t, guardian.TestActionKeysFile(home), js.MustStringify(js.NewObject().Set("real-test", base64.StdEncoding.EncodeToString(spki))))

	tag := hex.EncodeToString(der[len(der)-4:])
	// A working Node: with none, the Guardian rightly reports node-missing after its third probe,
	// and the condition this test reads would depend on how fast the PC is (seen on CI).
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("no node on PATH")
	}
	cfg := js.NewObject().Set("schema", 1.0).Set("slot", "a").Set("version", "t").Set("home", home).
		Set("nodePath", nodePath).Set("prefix", filepath.Join(root, "npm")).Set("userId", `PC\me`).
		Set("supervisorTask", "PA Go real-run "+tag).Set("guardianTask", "PA Go real-run Guardian "+tag).
		Set("endpoints", []any{srv.URL})
	put(t, names.GuardianConfigFile(home), js.MustStringify(cfg))
	put(t, filepath.Join(home, "config.json"), js.MustStringify(js.NewObject().Set("apiUrl", srv.URL).Set("deviceId", realDevice)))
	must(t, dpapi.SaveDeviceSecret(home, "real-run-secret"))
	put(t, filepath.Join(home, "guardian", "test-timing.json"), `{"tickMs":1000}`)
	_, err = state.SetIntent(home, [2]string{"supervision", "off"}, [2]string{"guardian", "on"}, [2]string{"guardianActions", "on"})
	must(t, err)
	put(t, names.GuardianMemoryFile(home), `{"starts":[],"bad":[],"fromNode":"kept"}`)

	// A signed status action, waiting at the first poll.
	now := time.Now()
	id := uuid()
	text := js.MustStringify(js.NewObject().Set("v", 1.0).Set("actionId", id).Set("deviceId", realDevice).
		Set("type", "status").Set("params", js.NewObject()).Set("requestedBy", uuid()).
		Set("issuedAt", js.ISOString(now.UnixMilli())).Set("expiresAt", js.ISOString(now.Add(time.Minute).UnixMilli())).
		Set("keyId", "real-test"))
	api.actions = []any{js.NewObject().Set("action", text).
		Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(actKey, []byte(text))))}

	p, _ := newPlatform()
	cmd := exec.Command(exe, "--home", home)
	must(t, cmd.Start())
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	defer func() { _ = cmd.Process.Kill() }()

	wait := func(what string, cond func() bool) {
		t.Helper()
		deadline := time.Now().Add(40 * time.Second)
		for !cond() {
			if time.Now().After(deadline) {
				log, _ := os.ReadFile(names.GuardianLogFile(home))
				t.Fatalf("timed out waiting for %s\nlog:\n%s", what, log)
			}
			time.Sleep(200 * time.Millisecond)
		}
	}
	wait("the lock", func() bool {
		l := p.QueryLock(home, guardian.RoleGuardian)
		return l.State == guardian.LockHeld && l.Info.PID == int64(cmd.Process.Pid) && l.Info.Version == guardian.Version
	})
	wait("health.json", func() bool { _, err := os.Stat(names.GuardianHealthFile(home)); return err == nil })
	wait("a heartbeat", func() bool { api.mu.Lock(); defer api.mu.Unlock(); return len(api.beats) > 0 })
	wait("the status result", func() bool { api.mu.Lock(); defer api.mu.Unlock(); return len(api.results) > 0 })

	h, err := os.ReadFile(names.GuardianHealthFile(home))
	must(t, err)
	hv, _ := js.Parse(string(h))
	if c := prop(hv, "condition"); c != "supervision-off" {
		t.Errorf("condition %v\n%s", c, h)
	}
	api.mu.Lock()
	beat := api.beats[0]
	var result *js.Object
	for path, r := range api.results {
		if strings.Contains(path, id) {
			result = r
		}
	}
	api.mu.Unlock()
	if beat.Value("deviceId") != realDevice || prop(beat.Value("health"), "condition") == nil {
		t.Errorf("heartbeat %s", js.MustStringify(beat))
	}
	if result == nil || result.Value("outcome") != "done" {
		t.Errorf("status result %v", js.MustStringify(result))
	}
	t.Logf("health: %s", strings.TrimSpace(string(h)))
	t.Logf("result: %s", js.MustStringify(result))

	// memory.json written by this Guardian (not just the file the test put there) keeps a field
	// only the Node Guardian knows: a switch back loses nothing. Wait for the rewrite (a fast
	// runner reads it before the first one: seen on CI), then check the parsed value.
	original := `{"starts":[],"bad":[],"fromNode":"kept"}`
	wait("memory.json rewritten", func() bool {
		m, err := os.ReadFile(names.GuardianMemoryFile(home))
		return err == nil && strings.TrimSpace(string(m)) != original
	})

	// The process ends: the OS frees the lock.
	must(t, cmd.Process.Kill())
	<-exited
	wait("the lock to free", func() bool { return p.QueryLock(home, guardian.RoleGuardian).State == guardian.LockFree })
	mem, _ := os.ReadFile(names.GuardianMemoryFile(home))
	if mv, err := js.Parse(string(mem)); err != nil || prop(mv, "fromNode") != "kept" {
		t.Errorf("memory lost a field: %s", mem)
	}
	if s := p.Task("PA Go real-run " + tag).Status(); s.Installed {
		t.Error("a supervisor task was registered")
	}
}

// FinalPath for real: a file reached through a junction has another final path.
func TestFinalPathResolvesJunctions(t *testing.T) {
	root := t.TempDir()
	real := filepath.Join(root, "real")
	put(t, filepath.Join(real, "node.exe"), "MZ")
	link := filepath.Join(root, "link")
	if out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", link, real).CombinedOutput(); err != nil {
		t.Skipf("no junction: %v %s", err, out)
	}
	p := winPlatform{}
	direct, err := p.FinalPath(filepath.Join(real, "node.exe"))
	must(t, err)
	if !strings.EqualFold(filepath.Clean(direct), filepath.Join(evalRoot(t, root), "real", "node.exe")) {
		t.Errorf("direct: %s", direct)
	}
	via, err := p.FinalPath(filepath.Join(link, "node.exe"))
	must(t, err)
	if !strings.EqualFold(via, direct) {
		t.Errorf("through the junction: %s, want %s", via, direct)
	}
	if _, err := p.FinalPath(filepath.Join(root, "missing.exe")); err == nil {
		t.Error("a missing file has a final path")
	}
}

// evalRoot is root with its own links resolved (TEMP may sit under a short or linked path).
func evalRoot(t *testing.T, root string) string {
	r, err := winPlatform{}.FinalPath(root)
	must(t, err)
	return r
}
