//go:build windows

package main

// provision-runtime for real, without the internet: a zip built here from this PC's own
// node.exe (Authenticode-signed by the OpenJS Foundation), served by a local "nodejs.org" and
// pinned by a manifest signed with a test release key, provisioned into a temp home with the
// real platform: real download path, zip unpack, WinVerifyTrust, `node --version`. This PC's
// Node works, so (owner default) the runtime is placed and verified but nothing is switched:
// no task is touched. Skipped with -short or without node.exe on PATH.

import (
	"archive/zip"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/guardian"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
)

type toLocal struct{ target *url.URL }

func (r toLocal) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Host != guardian.NodeHost {
		return nil, errors.New("no network in this test: " + req.URL.Host)
	}
	c := req.Clone(req.Context())
	c.URL.Scheme, c.URL.Host = r.target.Scheme, r.target.Host
	res, err := http.DefaultTransport.RoundTrip(c)
	if res != nil {
		res.Request = req
	}
	return res, err
}

func TestRealProvisionFromALocalZip(t *testing.T) {
	if testing.Short() {
		t.Skip("copies node.exe (about 90 MB)")
	}
	sysNode, err := exec.LookPath("node.exe")
	if err != nil {
		t.Skip("no node.exe on PATH")
	}
	out, err := exec.Command(sysNode, "--version").Output()
	must(t, err)
	version := strings.TrimPrefix(strings.TrimSpace(string(out)), "v")

	root := t.TempDir()
	home := filepath.Join(root, "home")
	// The archive, as nodejs.org lays it out (stored, not compressed: fast).
	nodeBytes, err := os.ReadFile(sysNode)
	must(t, err)
	archive := nodeArchive(t, version, nodeBytes)
	sum := sha256.Sum256(archive)

	nodejs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/dist/v"+version+"/node-v"+version+"-win-x64.zip" {
			w.WriteHeader(404)
			return
		}
		_, _ = w.Write(archive)
	}))
	defer nodejs.Close()
	target, _ := url.Parse(nodejs.URL)

	// The manifest, signed by a test release key (honoured with a loopback API only).
	relPub, relKey, _ := ed25519.GenerateKey(rand.Reader)
	spki, _ := x509.MarshalPKIXPublicKey(relPub)
	entry := js.NewObject().Set("node", version).Set("platform", "win32").Set("arch", "x64").
		Set("url", "https://nodejs.org/dist/v"+version+"/node-v"+version+"-win-x64.zip").
		Set("sha256", hex.EncodeToString(sum[:])).Set("size", float64(len(archive))).
		Set("publishedAt", "2026-12-20T00:00:00.000Z")
	text := js.MustStringify(js.NewObject().Set("v", 1.0).Set("kind", "release-manifest").
		Set("package", "@mrcodium/pocket-agent").Set("issuedAt", "2026-12-27T00:00:00.000Z").
		Set("releases", []any{}).Set("runtimes", []any{entry}))
	manifest := js.MustStringify(js.NewObject().Set("manifest", text).
		Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(relKey, []byte(text)))).Set("keyId", "real-rel"))
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == guardian.ReleaseManifestPath {
			_, _ = w.Write([]byte(manifest))
			return
		}
		w.WriteHeader(404)
	}))
	defer api.Close()

	put(t, guardian.TestReleaseKeysFile(home), js.MustStringify(js.NewObject().Set("real-rel", base64.StdEncoding.EncodeToString(spki))))
	cfg := js.NewObject().Set("schema", 1.0).Set("slot", "a").Set("version", "t").Set("home", home).
		Set("nodePath", sysNode).Set("prefix", filepath.Join(root, "npm")).Set("userId", `PC\me`).
		Set("supervisorTask", "PA Go real-provision (never registered)").Set("guardianTask", "x").
		Set("endpoints", []any{api.URL})
	put(t, names.GuardianConfigFile(home), js.MustStringify(cfg))
	before, _ := os.ReadFile(names.GuardianConfigFile(home))

	p, _ := newPlatform()
	a, err := guardian.NewActions(guardian.ActionContext{
		Home: home, Cfg: func() *guardian.Config { return guardian.ReadConfig(home) }, Platform: p,
		RuntimeHTTP: &http.Client{Transport: toLocal{target}},
		Log:         func(level, msg string) { t.Logf("%s %s", level, msg) },
	})
	must(t, err)
	res, err := a.Repairs.Provision(&version, api.URL)
	must(t, err)
	t.Logf("%s: %s", res.Outcome, res.Detail)
	if res.Outcome != guardian.Done || !strings.Contains(res.Detail, "not switched: this PC's Node") {
		t.Fatalf("%+v", res)
	}
	placed := filepath.Join(home, "runtime", "node-"+version+"-win32-x64", "node.exe")
	got, err := exec.Command(placed, "--version").Output()
	must(t, err)
	if strings.TrimSpace(string(got)) != "v"+version {
		t.Fatalf("placed node answers %q", got)
	}
	if after, _ := os.ReadFile(names.GuardianConfigFile(home)); string(after) != string(before) {
		t.Fatal("guardian.json changed")
	}
	if st := guardian.ReadRuntimeState(home); st.Ready == nil || st.Ready.SHA256 != hex.EncodeToString(sum[:]) || st.Current != nil {
		t.Fatalf("%+v", st)
	}

	// The same archive with node.exe changed by one byte (and pinned as such): the hash passes,
	// Authenticode refuses, nothing is placed.
	home2 := filepath.Join(root, "home2")
	tampered := append([]byte{}, nodeBytes...)
	i := strings.Index(string(tampered), "This program cannot be run in DOS mode")
	if i < 0 {
		t.Fatal("no DOS stub in node.exe")
	}
	tampered[i+len("This program cannot")] ^= 0x20
	b := nodeArchive(t, version, tampered)
	sum2 := sha256.Sum256(b)
	archive = b
	entry.Set("sha256", hex.EncodeToString(sum2[:]))
	text = js.MustStringify(js.NewObject().Set("v", 1.0).Set("kind", "release-manifest").
		Set("package", "@mrcodium/pocket-agent").Set("issuedAt", "2026-12-27T00:00:00.000Z").
		Set("releases", []any{}).Set("runtimes", []any{entry}))
	manifest = js.MustStringify(js.NewObject().Set("manifest", text).
		Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(relKey, []byte(text)))).Set("keyId", "real-rel"))
	put(t, guardian.TestReleaseKeysFile(home2), js.MustStringify(js.NewObject().Set("real-rel", base64.StdEncoding.EncodeToString(spki))))
	put(t, names.GuardianConfigFile(home2), js.MustStringify(cfg.Clone().Set("home", home2).Set("nodePath", filepath.Join(root, "gone.exe"))))
	a2, err := guardian.NewActions(guardian.ActionContext{
		Home: home2, Cfg: func() *guardian.Config { return guardian.ReadConfig(home2) }, Platform: p,
		RuntimeHTTP: &http.Client{Transport: toLocal{target}},
	})
	must(t, err)
	res, err = a2.Repairs.Provision(&version, api.URL)
	must(t, err)
	t.Logf("tampered: %s: %s", res.Outcome, res.Detail)
	if res.Outcome != guardian.RefusedResult || !strings.Contains(res.Detail, "node.exe is not validly signed") {
		t.Fatalf("%+v", res)
	}
	if _, err := os.Stat(filepath.Join(home2, "runtime", "node-"+version+"-win32-x64")); err == nil {
		t.Fatal("a tampered runtime was placed")
	}
}

// nodeArchive is nodejs.org's zip layout around node (stored, not compressed).
func nodeArchive(t *testing.T, version string, node []byte) []byte {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	top := "node-v" + version + "-win-x64/"
	for _, f := range []struct {
		name string
		data []byte
	}{{"node.exe", node}, {"node_modules/npm/bin/npm-cli.js", []byte("// npm")}, {"LICENSE", []byte("MIT")}} {
		w, err := zw.CreateHeader(&zip.FileHeader{Name: top + f.name, Method: zip.Store})
		must(t, err)
		_, err = w.Write(f.data)
		must(t, err)
	}
	must(t, zw.Close())
	return buf.Bytes()
}
