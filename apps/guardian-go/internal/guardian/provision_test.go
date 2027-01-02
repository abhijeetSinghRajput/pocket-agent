package guardian

// provision-runtime with fakes: a fake "nodejs.org" (httptest behind a transport that keeps the
// request's nodejs.org URL), a signed manifest with runtimes, a fake platform whose node.exe
// answers its version and whose signatures are configurable.

import (
	"archive/zip"
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/authenticode"
)

const testNode = "24.12.0"

// zipOf builds a zip: name → content ("" with a trailing / in the name: a folder).
func zipOf(t *testing.T, files [][2]string, modify func(w *zip.Writer)) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for _, f := range files {
		fw, err := w.Create(f[0])
		if err != nil {
			t.Fatal(err)
		}
		_, _ = fw.Write([]byte(f[1]))
	}
	if modify != nil {
		modify(w)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func nodeZip(t *testing.T, node string) []byte {
	root := "node-v" + node + "-win-x64/"
	return zipOf(t, [][2]string{{root, ""}, {root + "node.exe", "fake node " + node},
		{root + "node_modules/npm/bin/npm-cli.js", "// npm"}, {root + "LICENSE", "MIT"}}, nil)
}

func sha(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

// fakeNodejs is "nodejs.org": it serves archives by path; hits are counted.
type fakeNodejs struct {
	srv   *httptest.Server
	mu    sync.Mutex
	files map[string][]byte
	hits  int
	// serve overrides the answer for a path (redirects, more bytes).
	serve func(w http.ResponseWriter, r *http.Request) bool
}

func newFakeNodejs(t *testing.T) *fakeNodejs {
	f := &fakeNodejs{files: map[string][]byte{}}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.hits++
		b, ok := f.files[r.URL.Path]
		serve := f.serve
		f.mu.Unlock()
		if serve != nil && serve(w, r) {
			return
		}
		if !ok {
			w.WriteHeader(404)
			return
		}
		_, _ = w.Write(b)
	}))
	t.Cleanup(f.srv.Close)
	return f
}

// client: requests to https://nodejs.org go to the fake, the answer keeps the nodejs.org URL.
func (f *fakeNodejs) client() *http.Client {
	target, _ := url.Parse(f.srv.URL)
	return &http.Client{
		Transport:     rewrite{target},
		CheckRedirect: nodejsClient.CheckRedirect,
	}
}

type rewrite struct{ target *url.URL }

func (r rewrite) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Host != NodeHost {
		return nil, errors.New("no network in tests: " + req.URL.Host)
	}
	c := req.Clone(req.Context())
	c.URL.Scheme, c.URL.Host = r.target.Scheme, r.target.Host
	res, err := http.DefaultTransport.RoundTrip(c)
	if res != nil {
		res.Request = req
	}
	return res, err
}

func runtimeEntry(node, sum string, size int, extra ...[2]any) *js.Object {
	e := js.NewObject().Set("node", node).Set("platform", "win32").Set("arch", "x64").
		Set("url", "https://nodejs.org/dist/v"+node+"/node-v"+node+"-win-x64.zip").
		Set("sha256", sum).Set("size", float64(size)).Set("publishedAt", "2026-12-20T00:00:00.000Z")
	for _, kv := range extra {
		e.Set(kv[0].(string), kv[1])
	}
	return e
}

func signRuntimes(entries ...*js.Object) *js.Object {
	rs := []any{}
	for _, e := range entries {
		rs = append(rs, e)
	}
	m := js.NewObject().Set("v", 1.0).Set("kind", "release-manifest").Set("package", "@mrcodium/pocket-agent").
		Set("issuedAt", js.ISOString(nowMs())).Set("releases", []any{}).Set("runtimes", rs)
	text := js.MustStringify(m)
	return js.NewObject().Set("manifest", text).
		Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(releaseKey, []byte(text)))).Set("keyId", "rel-key")
}

type provSetup struct {
	t       *testing.T
	x       *harness
	h       string
	nodejs  *fakeNodejs
	archive []byte
	broken  string // guardian.json's (broken) system node
}

// newProv: a paired home whose system node does not run (its file is gone), a signed manifest
// listing Node 24.12.0 for win32-x64, the archive on the fake nodejs.org, and a supervisor that
// comes up when its task is run.
func newProv(t *testing.T, edit func(s *provSetup)) *provSetup {
	api := newFakeAPI(t)
	h, _ := makeRepairHome(t, api.srv.URL)
	s := &provSetup{t: t, h: h, nodejs: newFakeNodejs(t), archive: nodeZip(t, testNode)}
	s.broken = filepath.Join(h, "gone", "node.exe")
	setConfig(t, h, func(c *js.Object) {
		c.Set("nodePath", s.broken).Set("futureField", "kept")
		c.Set("supervisorAction", js.NewObject().Set("command", conhost()).
			Set("args", []any{"--headless", s.broken, SupervisorScript(h), "--home", h}))
		c.Set("guardianAction", js.NewObject().Set("command", conhost()).
			Set("args", []any{"--headless", s.broken, filepath.Join(names.GuardianSlotDir(h, "a"), "guardian.js"), "--home", h}))
	})
	writeFile(t, filepath.Join(h, "supervisor.json"), js.MustStringify(js.NewObject().Set("version", "t").
		Set("nodePath", s.broken).Set("cliPath", "cli.js")))
	s.nodejs.files["/dist/v"+testNode+"/node-v"+testNode+"-win-x64.zip"] = s.archive
	api.manifest = signRuntimes(runtimeEntry(testNode, sha(s.archive), len(s.archive)))
	if edit != nil {
		edit(s)
	}
	s.x = newHarness(t, h, api, func(c *ActionContext, x *harness) {
		delete(x.locks, RoleSupervisor)
		c.RuntimeHTTP = s.nodejs.client()
		c.RuntimeSystem = func() (string, string) { return "win32", "x64" }
		c.Waits = Waits{EffectMs: 2_000, StepMs: 500, OnlineMs: 2_000, RollbackMs: 2_000, RuntimeMs: 5_000}
	})
	p := s.x.p
	p.signAll = authenticode.NodeOrganization
	p.nodeRun = func(cmd string, args []string, o ExecOptions) (ExecResult, bool) {
		if len(args) != 1 || args[0] != "--version" {
			return ExecResult{}, false
		}
		b, err := os.ReadFile(cmd)
		if err != nil {
			return ExecResult{Code: 1, Err: err}, true
		}
		if !o.CleanEnv || o.Dir == "" {
			t.Error("node --version without a minimal environment")
		}
		return ExecResult{Stdout: "v" + strings.TrimPrefix(string(b), "fake node ") + "\r\n"}, true
	}
	// The supervisor comes up only on a node that is there.
	p.onRun = func(name string) {
		if name == "Pocket Agent unit-test" && exists(supervisorNodePath(h)) {
			s.x.setLock(RoleSupervisor, Held(RoleSupervisor, 77, "3.19.0"))
		}
	}
	return s
}

func (s *provSetup) run(node any) *js.Object {
	return s.x.runRepair(kv("type", "provision-runtime"), kv("params", js.NewObject().Set("node", node)))
}

func (s *provSetup) runtimeNode() string {
	return filepath.Join(s.h, "runtime", "node-"+testNode+"-win32-x64", "node.exe")
}

func (s *provSetup) cfg() *js.Object {
	v, err := readJSONFile(names.GuardianConfigFile(s.h))
	if err != nil {
		s.t.Fatal(err)
	}
	return v.(*js.Object)
}

func (s *provSetup) unchanged() {
	s.t.Helper()
	if c := s.cfg(); c.Value("nodePath") != s.broken {
		s.t.Errorf("guardian.json changed: %s", js.MustStringify(c))
	}
	if supervisorNodePath(s.h) != s.broken {
		s.t.Error("supervisor.json changed")
	}
	if exists(filepath.Join(s.h, "runtime", "node-"+testNode+"-win32-x64")) {
		s.t.Error("a runtime was placed")
	}
	if ReadRuntimeState(s.h).Current != nil {
		s.t.Error("runtime.json has a current runtime")
	}
}

func outcome(r *js.Object) (string, string) {
	return asStr(r.Value("outcome")), asStr(r.Value("detail"))
}

func TestProvisionSwitchesWhenSystemNodeIsBroken(t *testing.T) {
	s := newProv(t, nil)
	o, d := outcome(s.run(testNode))
	if o != "done" || !strings.Contains(d, "Node 24.12.0 provisioned (runtime/node-24.12.0-win32-x64); supervisor running on it") {
		t.Fatal(o, d)
	}
	node := s.runtimeNode()
	c := s.cfg()
	if !samePath(asStr(c.Value("nodePath")), node) || c.Value("futureField") != "kept" {
		t.Fatal(js.MustStringify(c))
	}
	for _, k := range []string{"supervisorAction", "guardianAction"} {
		if a := prop(c.Value(k), "args").([]any); !samePath(asStr(a[1]), node) {
			t.Errorf("%s: %v", k, a)
		}
	}
	if !samePath(supervisorNodePath(s.h), node) {
		t.Error("supervisor.json")
	}
	spec := s.x.p.specs["Pocket Agent unit-test"]
	if spec.UserID != `PC\me` || !samePath(spec.Args[1], node) {
		t.Fatalf("task %+v", spec)
	}
	st := ReadRuntimeState(s.h)
	if st.Current == nil || st.Current.Node != testNode || st.Current.SHA256 != sha(s.archive) || st.Switching != nil ||
		st.SystemNodePath == nil || *st.SystemNodePath != s.broken {
		t.Fatalf("%+v", st)
	}
	if _, err := os.Stat(filepath.Join(s.h, "runtime", "node-"+testNode+"-win32-x64", "node_modules", "npm", "bin", "npm-cli.js")); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(filepath.Join(s.h, "runtime"))
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".staging-") {
			t.Error("staging left behind")
		}
	}
	// The task's node is the verified runtime: checkTaskAction accepts it (TS and Go agree).
	if chk := names.CheckTaskAction(c.Value("supervisorAction"), TaskTrust(s.x.p, ReadConfig(s.h)), systemRoot()); !chk.OK {
		t.Fatal(chk.Reason)
	}
	// Again: in place and verified, nothing downloaded.
	hits := s.nodejs.hits
	o, d = outcome(s.run(testNode))
	if o != "done" || s.nodejs.hits != hits {
		t.Fatal(o, d, s.nodejs.hits)
	}
}

func TestProvisionRefusesWhatTheManifestDoesNotPin(t *testing.T) {
	for name, edit := range map[string]func(s *provSetup){
		"bad sha256": func(s *provSetup) {
			s.nodejs.files["/dist/v24.12.0/node-v24.12.0-win-x64.zip"] = append(append([]byte{}, s.archive[:len(s.archive)-1]...), s.archive[len(s.archive)-1]^1)
		},
		"more bytes": func(s *provSetup) {
			s.nodejs.files["/dist/v24.12.0/node-v24.12.0-win-x64.zip"] = append(append([]byte{}, s.archive...), 0)
		},
		"fewer bytes": func(s *provSetup) {
			s.nodejs.files["/dist/v24.12.0/node-v24.12.0-win-x64.zip"] = s.archive[:len(s.archive)-10]
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newProv(t, edit)
			if o, d := outcome(s.run(testNode)); o != "refused" || d != RuntimeMismatch {
				t.Fatal(o, d)
			}
			s.unchanged()
		})
	}
}

func TestProvisionStaysOnNodejsOrg(t *testing.T) {
	s := newProv(t, func(s *provSetup) {
		s.nodejs.serve = func(w http.ResponseWriter, r *http.Request) bool {
			http.Redirect(w, r, "https://evil.example/node.zip", http.StatusFound)
			return true
		}
	})
	if o, d := outcome(s.run(testNode)); o != "refused" || !strings.Contains(d, "redirected away from nodejs.org") {
		t.Fatal(o, d)
	}
	s.unchanged()
}

func TestProvisionRefusedBeforeAnyDownload(t *testing.T) {
	for name, c := range map[string]struct {
		entries []*js.Object
		node    string
		want    string
	}{
		"not listed": {[]*js.Object{runtimeEntry("24.11.0", strings.Repeat("a", 64), 10)}, testNode,
			"Node 24.12.0 for win32-x64 is not in the signed release manifest"},
		"withdrawn": {[]*js.Object{runtimeEntry(testNode, strings.Repeat("a", 64), 10, [2]any{"withdrawn", true})}, testNode,
			"Node 24.12.0 for win32-x64 was withdrawn; it is not provisioned again"},
		"another host": {[]*js.Object{runtimeEntry(testNode, strings.Repeat("a", 64), 10, [2]any{"url", "https://evil.example/node.zip"})}, testNode,
			"Node 24.12.0 for win32-x64 is not in the signed release manifest"},
	} {
		t.Run(name, func(t *testing.T) {
			s := newProv(t, func(s *provSetup) {})
			s.x.api.manifest = signRuntimes(c.entries...)
			if o, d := outcome(s.run(c.node)); o != "refused" || d != c.want {
				t.Fatal(o, d)
			}
			if s.nodejs.hits != 0 {
				t.Fatal("downloaded")
			}
			s.unchanged()
		})
	}
	// A manifest signed by another key: refused as a whole.
	s := newProv(t, nil)
	m := s.x.api.manifest.(*js.Object)
	m.Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(apiKey, []byte(asStr(m.Value("manifest"))))))
	if o, d := outcome(s.run(testNode)); o != "refused" || d != "the release manifest has a bad signature" || s.nodejs.hits != 0 {
		t.Fatal(o, d)
	}
}

func TestProvisionVerifiesTheUnpackedNode(t *testing.T) {
	cases := map[string]struct {
		edit func(s *provSetup)
		want string
	}{
		"unsigned": {func(s *provSetup) { s.x.p.signAll = "" }, "node.exe is not validly signed (the signature does not verify: not signed); nothing was changed"},
		"another signer": {func(s *provSetup) { s.x.p.signAll = "Evil Corp" },
			`node.exe is signed by "Evil Corp", not the OpenJS Foundation; nothing was changed`},
		"another version inside": {func(s *provSetup) {
			b := zipOf(s.t, [][2]string{{"node-v24.12.0-win-x64/node.exe", "fake node 24.11.0"},
				{"node-v24.12.0-win-x64/node_modules/npm/bin/npm-cli.js", "x"}}, nil)
			s.useArchive(b)
		}, "the Node runtime does not answer v24.12.0 (got v24.11.0); nothing was changed"},
		"no npm": {func(s *provSetup) {
			s.useArchive(zipOf(s.t, [][2]string{{"node-v24.12.0-win-x64/node.exe", "fake node 24.12.0"}}, nil))
		}, "the Node runtime has no npm; nothing was changed"},
		"no node": {func(s *provSetup) {
			s.useArchive(zipOf(s.t, [][2]string{{"node-v24.12.0-win-x64/README.md", "x"}}, nil))
		}, "the Node runtime has no node binary; nothing was changed"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			s := newProv(t, nil)
			c.edit(s)
			if o, d := outcome(s.run(testNode)); o != "refused" || d != c.want {
				t.Fatalf("%s: %s", o, d)
			}
			s.unchanged()
		})
	}
}

// useArchive serves b as the 24.12.0 archive and pins it in the manifest.
func (s *provSetup) useArchive(b []byte) {
	s.nodejs.files["/dist/v24.12.0/node-v24.12.0-win-x64.zip"] = b
	s.x.api.manifest = signRuntimes(runtimeEntry(testNode, sha(b), len(b)))
}

func TestProvisionRefusesUnsafeArchives(t *testing.T) {
	root := "node-v24.12.0-win-x64/"
	cases := map[string][]byte{
		"zip-slip":         zipOf(t, [][2]string{{root + "node.exe", "x"}, {root + "../../evil.txt", "x"}}, nil),
		"outside the root": zipOf(t, [][2]string{{root + "node.exe", "x"}, {"other/evil.txt", "x"}}, nil),
		"absolute":         zipOf(t, [][2]string{{"/" + root + "evil.txt", "x"}}, nil),
		"backslash":        zipOf(t, [][2]string{{root + `..\evil.txt`, "x"}}, nil),
		"drive letter":     zipOf(t, [][2]string{{root + "C:/evil.txt", "x"}}, nil),
		"alternate stream": zipOf(t, [][2]string{{root + "node.exe:evil", "x"}}, nil),
		"symlink": zipOf(t, [][2]string{{root + "node.exe", "x"}}, func(w *zip.Writer) {
			h := &zip.FileHeader{Name: root + "link"}
			h.SetMode(os.ModeSymlink | 0o777)
			fw, _ := w.CreateHeader(h)
			_, _ = fw.Write([]byte("../../../Windows"))
		}),
		"duplicate": zipOf(t, [][2]string{{root + "node.exe", "a"}, {root + "node.exe", "b"}}, nil),
		"not a zip": []byte("PK definitely not a zip"),
	}
	for name, b := range cases {
		t.Run(name, func(t *testing.T) {
			s := newProv(t, nil)
			s.useArchive(b)
			o, d := outcome(s.run(testNode))
			if o != "refused" || !strings.HasPrefix(d, "the Node archive was refused: ") {
				t.Fatal(o, d)
			}
			t.Log(d)
			s.unchanged()
			for _, p := range []string{filepath.Join(s.h, "evil.txt"), filepath.Join(s.h, "runtime", "evil.txt"), filepath.Join(filepath.Dir(s.h), "evil.txt")} {
				if exists(p) {
					t.Fatal("written outside:", p)
				}
			}
		})
	}
}

func TestUnpackZipCaps(t *testing.T) {
	root := "node-v1.0.0-win-x64/"
	dir := t.TempDir()
	write := func(b []byte) string {
		f := filepath.Join(dir, "a"+js.ToString(float64(len(b)))+".zip")
		_ = os.WriteFile(f, b, 0o600)
		return f
	}
	big := zipOf(t, [][2]string{{root + "a", strings.Repeat("x", 2000)}}, nil)
	if r, err := UnpackZip(write(big), filepath.Join(dir, "s1"), "node-v1.0.0-win-x64", 1000, 10); err != nil || !strings.Contains(r, "unpacks to more than") {
		t.Fatal(r, err)
	}
	many := zipOf(t, [][2]string{{root + "a", ""}, {root + "b", ""}, {root + "c", ""}}, nil)
	if r, err := UnpackZip(write(many), filepath.Join(dir, "s2"), "node-v1.0.0-win-x64", 1000, 2); err != nil || !strings.Contains(r, "more than 2 entries") {
		t.Fatal(r, err)
	}
	if r, err := UnpackZip(write(many), filepath.Join(dir, "s3"), "node-v1.0.0-win-x64", 1000, 3); err != nil || r != "" {
		t.Fatal(r, err)
	}
}

func TestProvisionKeepsAWorkingSystemNode(t *testing.T) {
	s := newProv(t, nil)
	sys := filepath.Join(s.h, "system", "node.exe")
	writeFile(t, sys, "fake node 22.20.0")
	setConfig(t, s.h, func(c *js.Object) { c.Set("nodePath", sys) })
	o, d := outcome(s.run(testNode))
	if o != "done" || !strings.Contains(d, "not switched: this PC's Node") || !strings.Contains(d, notSwitchedNote) {
		t.Fatal(o, d)
	}
	if asStr(s.cfg().Value("nodePath")) != sys || len(s.x.p.specs) != 0 {
		t.Fatal("switched")
	}
	st := ReadRuntimeState(s.h)
	if st.Current != nil || st.Ready == nil || st.Ready.Node != testNode || !exists(s.runtimeNode()) {
		t.Fatalf("%+v", st)
	}
	// System Node breaks later: the next provisioning reuses the placed copy and switches.
	_ = os.Remove(sys)
	hits := s.nodejs.hits
	if o, d := outcome(s.run(testNode)); o != "done" || !strings.Contains(d, "supervisor running on it") || s.nodejs.hits != hits {
		t.Fatal(o, d)
	}
}

func TestProvisionPutsBackWhenTheSupervisorDoesNotComeUp(t *testing.T) {
	s := newProv(t, nil)
	s.x.p.onRun = nil // the supervisor never starts
	o, d := outcome(s.run(testNode))
	if o != "failed" || !strings.Contains(d, "was not switched to: the supervisor did not come up on it") || !strings.Contains(d, "restored nodePath "+s.broken) {
		t.Fatal(o, d)
	}
	c := s.cfg()
	if c.Value("nodePath") != s.broken || supervisorNodePath(s.h) != s.broken || c.Value("futureField") != "kept" {
		t.Fatal(js.MustStringify(c))
	}
	for _, k := range []string{"supervisorAction", "guardianAction"} {
		if a := prop(c.Value(k), "args").([]any); a[1] != s.broken {
			t.Errorf("%s: %v", k, a)
		}
	}
	st := ReadRuntimeState(s.h)
	if st.Current != nil || st.Switching != nil {
		t.Fatalf("%+v", st)
	}
	// The task was registered again with the restored action (never left on the new node).
	if spec := s.x.p.specs["Pocket Agent unit-test"]; spec.Args[1] != s.broken {
		t.Fatalf("%+v", spec)
	}
	// The verified copy stays (a later attempt reuses it).
	if !exists(s.runtimeNode()) {
		t.Fatal("the runtime was removed")
	}
}

func TestProvisionKeepsThePreviousRuntimeAndPrunesOlder(t *testing.T) {
	s := newProv(t, nil)
	if o, d := outcome(s.run(testNode)); o != "done" {
		t.Fatal(o, d)
	}
	for _, v := range []string{"24.13.0", "24.14.0"} {
		b := nodeZip(t, v)
		s.nodejs.files["/dist/v"+v+"/node-v"+v+"-win-x64.zip"] = b
		s.x.api.manifest = signRuntimes(runtimeEntry(v, sha(b), len(b)))
		s.x.setLock(RoleSupervisor, LockState{State: LockFree})
		if o, d := outcome(s.run(v)); o != "done" {
			t.Fatal(v, o, d)
		}
	}
	st := ReadRuntimeState(s.h)
	if st.Current.Node != "24.14.0" || st.Previous.Node != "24.13.0" {
		t.Fatalf("%+v %+v", st.Current, st.Previous)
	}
	if exists(filepath.Join(s.h, "runtime", "node-24.12.0-win32-x64")) || !exists(filepath.Join(s.h, "runtime", "node-24.13.0-win32-x64")) {
		t.Fatal("prune")
	}
	// The system node is still the one before the first switch.
	if *st.SystemNodePath != s.broken {
		t.Fatal(*st.SystemNodePath)
	}
}

func TestProvisionWaitsForAnUpdate(t *testing.T) {
	s := newProv(t, nil)
	s.x.p.locks[RoleUpdate] = Held(RoleUpdate, 9, "cli")
	if o, d := outcome(s.run(testNode)); o != "failed" || d != "an update was running" {
		t.Fatal(o, d)
	}
	s.unchanged()
}

func TestASwitchCutShortIsPutBack(t *testing.T) {
	s := newProv(t, nil)
	if o, _ := outcome(s.run(testNode)); o != "done" {
		t.Fatal(o)
	}
	// As if the Guardian had stopped between the files and the confirmation.
	st := ReadRuntimeState(s.h)
	to := *st.Current
	st.Switching = &RuntimeSwitch{To: to, At: "x", PrevNodePath: s.broken, PrevSupervisorNodePath: s.broken}
	st.Current = &to
	_ = st.Save(s.h)
	s.x.setLock(RoleSupervisor, LockState{State: LockFree})
	s.x.p.onRun = nil
	s.x.g.Repairs.ResumeRuntimeSwitch()
	if c := s.cfg(); c.Value("nodePath") != s.broken || supervisorNodePath(s.h) != s.broken {
		t.Fatal(js.MustStringify(c))
	}
	if st := ReadRuntimeState(s.h); st.Switching != nil || st.Current != nil {
		t.Fatalf("%+v", st)
	}
	// Confirmed instead when the supervisor runs on the new node.
	s2 := newProv(t, nil)
	_, _ = outcome(s2.run(testNode))
	st = ReadRuntimeState(s2.h)
	st.Switching = &RuntimeSwitch{To: *st.Current, At: "x", PrevNodePath: s2.broken}
	_ = st.Save(s2.h)
	s2.x.g.Repairs.ResumeRuntimeSwitch()
	if st := ReadRuntimeState(s2.h); st.Switching != nil || st.Current == nil || !samePath(asStr(s2.cfg().Value("nodePath")), s2.runtimeNode()) {
		t.Fatalf("%+v", st)
	}
}

// ── The automatic trigger ──

func TestNodeMissingIsReportedThenProvisionedOnItsOwn(t *testing.T) {
	nodejs := newFakeNodejs(t)
	archive := nodeZip(t, testNode)
	nodejs.files["/dist/v24.12.0/node-v24.12.0-win-x64.zip"] = archive
	var broken string
	l := newLoop(t, func(h string, p *fakePlatform) {
		broken = filepath.Join(h, "gone", "node.exe")
		setConfig(t, h, func(c *js.Object) {
			c.Set("nodePath", broken)
			c.Set("supervisorAction", js.NewObject().Set("command", conhost()).
				Set("args", []any{"--headless", broken, SupervisorScript(h), "--home", h}))
		})
		writeFile(t, TestReleaseKeysFile(h), js.MustStringify(js.NewObject().Set("rel-key", spki(releaseKey))))
		delete(p.locks, RoleSupervisor)
		delete(p.locks, RoleAgent)
		p.signAll = authenticode.NodeOrganization
		p.nodeRun = func(cmd string, args []string, _ ExecOptions) (ExecResult, bool) {
			if len(args) != 1 || args[0] != "--version" {
				return ExecResult{}, false
			}
			b, err := os.ReadFile(cmd)
			if err != nil {
				return ExecResult{Code: 1, Err: err}, true
			}
			return ExecResult{Stdout: "v" + strings.TrimPrefix(string(b), "fake node ")}, true
		}
	})
	l.api.manifestAnswer = signRuntimes(runtimeEntry(testNode, sha(archive), len(archive)))
	l.p.onRun = func(name string) {
		if name == "Pocket Agent unit-test" && exists(supervisorNodePath(l.home)) {
			l.p.setLock(RoleSupervisor, Held(RoleSupervisor, 77, "3.19.0"))
			l.p.setLock(RoleAgent, Held(RoleAgent, 78, "3.19.0"))
		}
	}
	if ok, err := l.g.Start(Options{Actions: func(c *ActionContext) {
		c.Sleep = func(ms int64) { l.advance(ms) }
		c.RuntimeHTTP = nodejs.client()
		c.RuntimeSystem = func() (string, string) { return "win32", "x64" }
		c.Waits = Waits{StepMs: 500, RuntimeMs: 5_000}
	}}); !ok || err != nil {
		t.Fatal(ok, err)
	}
	l.g.syncProvision = true
	tick := func() *Health {
		h, _ := l.tick()
		l.advance(nodeProbeGapMs)
		return h
	}
	for i := 1; i <= 2; i++ {
		h := tick()
		if h.Condition != NodeMissing || h.Note == nil || !strings.Contains(*h.Note, "is missing or does not run") {
			t.Fatalf("tick %d: %s %v", i, h.Condition, h.Note)
		}
		if nodejs.hits != 0 {
			t.Fatal("provisioned before 3 failed probes")
		}
	}
	tick() // the third failed probe: provisioned
	if nodejs.hits != 1 || l.event("runtime-provisioned") == nil {
		t.Fatalf("hits %d, log:\n%s", nodejs.hits, l.log())
	}
	if !samePath(ReadConfig(l.home).NodePath, filepath.Join(l.home, "runtime", "node-24.12.0-win32-x64", "node.exe")) {
		t.Fatal(ReadConfig(l.home).NodePath)
	}
	if st := ReadRuntimeState(l.home); len(st.Attempts) != 1 {
		t.Fatalf("%+v", st)
	}
	if h := tick(); h.Condition == NodeMissing {
		t.Fatal("still node-missing on the provisioned runtime")
	}
}

func TestAutoProvisionLimits(t *testing.T) {
	l := newLoop(t, nil)
	now := l.now()
	view := brainSnapshot{supervisorFree: true, desiredState: "running", supervisionOn: true, guardianOn: true}
	l.g.actions = &Actions{}
	if why := l.g.autoProvisionBlocked(view, now); why != "" {
		t.Fatal(why)
	}
	for _, c := range []struct {
		v    brainSnapshot
		want string
	}{
		{brainSnapshot{supervisorFree: true, desiredState: "running", guardianOn: true}, "supervision is off"},
		{brainSnapshot{supervisorFree: true, desiredState: "stopped", supervisionOn: true, guardianOn: true}, "Pocket Agent is stopped on purpose"},
		{brainSnapshot{desiredState: "running", supervisionOn: true, guardianOn: true}, "the supervisor is running"},
	} {
		if why := l.g.autoProvisionBlocked(c.v, now); why != c.want {
			t.Error(why)
		}
	}
	st := ReadRuntimeState(l.home)
	st.Attempts = []int64{now - autoGapMs + 1}
	_ = st.Save(l.home)
	if why := l.g.autoProvisionBlocked(view, now); why != "tried less than 6 hours ago" {
		t.Fatal(why)
	}
	st.Attempts = []int64{now - 3*autoGapMs, now - 2*autoGapMs, now - autoGapMs - 1}
	_ = st.Save(l.home)
	if why := l.g.autoProvisionBlocked(view, now); why != "tried 3 times this week; only the app can ask again" {
		t.Fatal(why)
	}
	st.Attempts = []int64{now - weekMs - 1, now - 2*autoGapMs, now - autoGapMs - 1}
	_ = st.Save(l.home)
	if why := l.g.autoProvisionBlocked(view, now); why != "" {
		t.Fatal(why)
	}
}

func TestUpdateSwitchesBackToAWorkingSystemNode(t *testing.T) {
	s := newProv(t, nil)
	if o, d := outcome(s.run(testNode)); o != "done" {
		t.Fatal(o, d)
	}
	// Nothing to switch back to while this PC's Node is still broken.
	if back := s.x.g.Repairs.PreferSystemNode(); back != "" {
		t.Fatal(back)
	}
	writeFile(t, s.broken, "fake node 24.20.0") // this PC's Node works again
	back := s.x.g.Repairs.PreferSystemNode()
	if !strings.Contains(back, "switched back to this PC's Node") {
		t.Fatal(back)
	}
	c := s.cfg()
	if c.Value("nodePath") != s.broken || supervisorNodePath(s.h) != s.broken {
		t.Fatal(js.MustStringify(c))
	}
	if spec := s.x.p.specs["Pocket Agent unit-test"]; spec.Args[1] != s.broken {
		t.Fatalf("%+v", spec)
	}
	st := ReadRuntimeState(s.h)
	if st.Current != nil || st.Ready == nil || !exists(s.runtimeNode()) {
		t.Fatalf("%+v", st)
	}
}
