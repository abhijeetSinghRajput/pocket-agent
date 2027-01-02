package guardian

// test-runtime-base.json: a test Guardian (loopback API only) downloads runtimes from a loopback
// origin instead of https://nodejs.org; the signed manifest's size and sha256 still decide.

import (
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

func writeRuntimeBase(t *testing.T, h, base string) {
	t.Helper()
	writeFile(t, TestRuntimeBaseFile(h), js.MustStringify(js.NewObject().Set("base", base)))
}

func TestRuntimeBaseIgnoredWithoutALoopbackAPI(t *testing.T) {
	ResetTestOverrideWarnings()
	t.Cleanup(ResetTestOverrideWarnings)
	h := makeHome(t, "https://pocket-agent-api.onrender.com")
	writeRuntimeBase(t, h, "http://127.0.0.1:9")
	var logs []string
	if b := TestRuntimeBase(h, func(m string) { logs = append(logs, m) }); b != nil {
		t.Fatalf("honoured with a production API: %v", b)
	}
	want := "test-runtime-base.json ignored: test overrides are honoured only when the API is a loopback URL"
	if len(logs) != 1 || logs[0] != want {
		t.Fatalf("logs %q", logs)
	}
	// Said once per file.
	_ = TestRuntimeBase(h, func(m string) { logs = append(logs, m) })
	if len(logs) != 1 {
		t.Fatalf("logged again: %q", logs)
	}
}

func TestRuntimeBaseOnlyALoopbackOrigin(t *testing.T) {
	h := makeHome(t, loopback)
	if b := TestRuntimeBase(h, nil); b != nil {
		t.Fatal("no file, yet a base")
	}
	for _, bad := range []string{"https://nodejs.example", "http://10.0.0.1:80", "file:///C:/node.zip",
		"http://u:p@127.0.0.1:9", "http://127.0.0.1:9/mirror", "http://127.0.0.1:9?x=1", "127.0.0.1:9", ""} {
		writeRuntimeBase(t, h, bad)
		if b := TestRuntimeBase(h, nil); b != nil {
			t.Errorf("%q honoured as %v", bad, b)
		}
	}
	writeRuntimeBase(t, h, "http://127.0.0.1:9/")
	if b := TestRuntimeBase(h, nil); b == nil || b.String() != "http://127.0.0.1:9" {
		t.Fatalf("loopback origin: %v", b)
	}
}

// provFromBase: newProv with the archive served from a loopback base and the production
// download client (no rewrite to the fake nodejs.org).
func provFromBase(t *testing.T, edit func(s *provSetup)) *provSetup {
	s := newProv(t, func(s *provSetup) {
		writeRuntimeBase(t, s.h, s.nodejs.srv.URL)
		if edit != nil {
			edit(s)
		}
	})
	s.x.g.ctx.RuntimeHTTP = nil
	return s
}

func TestRuntimeBaseHonouredWithALoopbackAPI(t *testing.T) {
	s := provFromBase(t, nil)
	o, d := outcome(s.run(testNode))
	if o != "done" || !strings.Contains(d, "supervisor running on it") {
		t.Fatal(o, d)
	}
	if s.nodejs.hits != 1 {
		t.Fatalf("hits %d", s.nodejs.hits)
	}
	if !samePath(asStr(s.cfg().Value("nodePath")), s.runtimeNode()) {
		t.Fatal(js.MustStringify(s.cfg()))
	}
	canonical := "https://nodejs.org/dist/v" + testNode + "/node-v" + testNode + "-win-x64.zip"
	found := false
	for _, l := range s.x.logs {
		if strings.Contains(l, "test-runtime-base.json: downloading "+s.nodejs.srv.URL+"/dist/v"+testNode+"/") &&
			strings.HasSuffix(l, " instead of "+canonical) {
			found = true
		}
	}
	if !found {
		t.Fatalf("no log of the test base: %q", s.x.logs)
	}
	// What is recorded is the signed entry, never the test base.
	if st := ReadRuntimeState(s.h); st.Current == nil || st.Current.SHA256 != sha(s.archive) {
		t.Fatalf("%+v", st.Current)
	}
}

func TestRuntimeBaseShaMismatchStillRefused(t *testing.T) {
	s := provFromBase(t, func(s *provSetup) {
		a := append([]byte{}, s.archive...)
		a[len(a)/2] ^= 1
		s.nodejs.files["/dist/v"+testNode+"/node-v"+testNode+"-win-x64.zip"] = a
	})
	if o, d := outcome(s.run(testNode)); o != "refused" || d != RuntimeMismatch {
		t.Fatal(o, d)
	}
	if s.nodejs.hits != 1 {
		t.Fatalf("hits %d", s.nodejs.hits)
	}
	s.unchanged()
	if m, _ := filepath.Glob(filepath.Join(s.h, "runtime", ".download", "*.part")); len(m) != 0 {
		t.Fatalf("download left behind: %v", m)
	}
}

func TestRuntimeBaseRedirectRefused(t *testing.T) {
	s := provFromBase(t, func(s *provSetup) {
		s.nodejs.serve = func(w http.ResponseWriter, r *http.Request) bool {
			http.Redirect(w, r, "https://evil.example/node.zip", http.StatusFound)
			return true
		}
	})
	if o, d := outcome(s.run(testNode)); o != "refused" || !strings.Contains(d, "nothing was changed") {
		t.Fatal(o, d)
	}
	s.unchanged()
}
