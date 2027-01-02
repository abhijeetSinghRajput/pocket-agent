package guardian

import (
	"net/url"
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// TestRuntimeBaseFile is <home>\guardian\test-runtime-base.json, {"base":"http://127.0.0.1:<port>"}:
// where a test Guardian downloads Node runtimes from instead of https://nodejs.org (e2e only).
func TestRuntimeBaseFile(home string) string {
	return winpath.Join(names.GuardianDir(home), "test-runtime-base.json")
}

// TestRuntimeBase is the loopback origin of test-runtime-base.json, or nil. Honoured only when
// TestOverridesAllowed (the Guardian's API is a loopback URL, as for test-release-keys.json), and
// only for a bare http(s) origin that is itself loopback (no user info, path, query or fragment).
// It changes where the bytes come from, nothing else: the manifest entry (signed, canonical
// nodejs.org URL), its size cap and its sha256 still decide whether they are used.
func TestRuntimeBase(home string, log func(string)) *url.URL {
	if !exists(TestRuntimeBaseFile(home)) || !TestOverridesAllowed(home, log, "test-runtime-base.json") {
		return nil
	}
	v, err := readJSONFile(TestRuntimeBaseFile(home))
	o, ok := v.(*js.Object)
	if err != nil || !ok {
		return nil
	}
	s, _ := o.Value("base").(string)
	u, err := url.Parse(strings.TrimSuffix(s, "/"))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Path != "" ||
		u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" || !IsLoopbackURL(s) {
		if log != nil {
			log("test-runtime-base.json ignored: base must be a loopback http(s) origin")
		}
		return nil
	}
	return &url.URL{Scheme: u.Scheme, Host: u.Host}
}

// runtimeSource is where downloadRuntime fetches e.URL from: the canonical nodejs.org URL, or
// (test Guardians only) the same path on the test base. scheme and host are what the final
// response must come from.
func (r *Repairs) runtimeSource(canonical string) (src, scheme, host string) {
	c := r.ctx()
	base := TestRuntimeBase(c.Home, func(m string) { c.Log("warn", m) })
	if base == nil {
		return canonical, "https", NodeHost
	}
	u, err := url.Parse(canonical)
	if err != nil {
		return canonical, "https", NodeHost
	}
	u.Scheme, u.Host = base.Scheme, base.Host
	c.Log("warn", "test-runtime-base.json: downloading "+u.String()+" instead of "+canonical)
	return u.String(), base.Scheme, base.Host
}
