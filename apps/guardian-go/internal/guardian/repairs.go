package guardian

import (
	"crypto/sha512"
	"encoding/base64"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/brain"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/fingerprint"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/sig"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// Constants of repairs.ts.
const (
	ReleaseManifestPath = "/releases/manifest"
	// MaxManifestBody is MAX_MANIFEST_BODY.
	MaxManifestBody    = 256 * 1024
	DefaultNpmRegistry = "https://registry.npmjs.org"
	maxTarballBytes    = 200 * 1024 * 1024

	NoLastKnownGood   = "no verified last known good version to roll back to"
	NoReleaseKey      = "this Guardian pins no release key: reinstall and update are not possible yet"
	IntegrityMismatch = "the downloaded package does not match the signed release (integrity mismatch); nothing was changed"
	noConfig          = "the Guardian has no configuration (guardian.json)"
)

// FetchManifest is fetchManifest(apiUrl, keys, fetch): GET /releases/manifest (no auth, 20 s,
// at most 256 KB), verified against the release keys.
func FetchManifest(doer HTTPDoer, apiURL string, keys sig.Keys) sig.ManifestCheck {
	refuse := func(r string) sig.ManifestCheck { return sig.ManifestCheck{Reason: r} }
	u, err := resolve(apiURL, ReleaseManifestPath)
	if err != nil {
		return refuse(js.Slice16("could not get the release manifest: Invalid URL", 0, 200))
	}
	res, err := fetch(doer, http.MethodGet, u, map[string]string{"accept": "application/json"}, nil, 20*time.Second)
	if err != nil {
		return refuse(js.Slice16("could not get the release manifest: "+fetchMessage(err), 0, 200))
	}
	defer res.Close()
	if !res.ok() {
		return refuse("could not get the release manifest (the API answered " + strconv.Itoa(res.StatusCode) + ")")
	}
	body := ReadJSONCapped(res.Response, MaxManifestBody)
	if _, u := body.(js.UndefinedType); u {
		return refuse("the release manifest answer is too large or not JSON")
	}
	return sig.VerifyManifest(body, keys)
}

// Sha512Integrity is sha512Integrity(data): npm's "sha512-<base64>".
func Sha512Integrity(data []byte) string {
	h := sha512.Sum512(data)
	return "sha512-" + base64.StdEncoding.EncodeToString(h[:])
}

// DownloadResult is downloadVerified's answer.
type DownloadResult struct {
	OK        bool
	Bytes     int
	Reason    string
	Retryable bool
}

var httpURL = regexp.MustCompile(`^https?://`)
var trailingSlashes = regexp.MustCompile(`/+$`)

// DownloadVerified is downloadVerified(opts): one version's tarball from the npm registry,
// written to dest only if its sha512 is the one the signed manifest lists.
func DownloadVerified(doer HTTPDoer, registry, version, integrity, dest string) DownloadResult {
	fail := func(reason string, retryable bool) DownloadResult {
		return DownloadResult{Reason: js.Slice16(reason, 0, 300), Retryable: retryable}
	}
	metaURL := trailingSlashes.ReplaceAllString(registry, "") + "/" + strings.Replace(sig.NPMPackage, "/", "%2F", 1) + "/" + version
	res, err := fetch(doer, http.MethodGet, metaURL, map[string]string{"accept": "application/json"}, nil, 30*time.Second)
	if err != nil {
		return fail("could not reach the npm registry: "+fetchMessage(err), true)
	}
	tarball := ""
	func() {
		defer res.Close()
		if res.StatusCode == 404 {
			err = errors.New("404")
			return
		}
		if !res.ok() {
			err = errors.New("status")
			return
		}
		meta := ReadJSONCapped(res.Response, MaxJSONBody)
		if _, u := meta.(js.UndefinedType); u {
			err = errors.New("json")
			return
		}
		tarball, _ = prop(prop(meta, "dist"), "tarball").(string)
	}()
	switch {
	case err != nil && err.Error() == "404":
		return fail("version "+version+" is not on the npm registry", false)
	case err != nil && err.Error() == "status":
		return fail("the npm registry answered "+strconv.Itoa(res.StatusCode), true)
	case err != nil:
		return fail("the npm registry's answer is too large or not JSON", true)
	}
	if !httpURL.MatchString(tarball) {
		return fail("version "+version+" is not on the npm registry", false)
	}
	tr, err := fetch(doer, http.MethodGet, tarball, nil, nil, 10*time.Minute)
	if err != nil {
		return fail("the tarball download failed: "+fetchMessage(err), true)
	}
	defer tr.Close()
	if !tr.ok() {
		return fail("the tarball download answered "+strconv.Itoa(tr.StatusCode), true)
	}
	data, ok, err := ReadBodyCapped(tr.Response, maxTarballBytes)
	if err != nil {
		return fail("the tarball download failed: "+fetchMessage(err), true)
	}
	if !ok {
		return fail("the tarball is larger than allowed", false)
	}
	if Sha512Integrity(data) != integrity {
		return fail(IntegrityMismatch, false)
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o777); err != nil {
		return fail("the tarball download failed: "+err.Error(), true)
	}
	if err := os.WriteFile(dest+".tmp", data, 0o666); err != nil {
		return fail("the tarball download failed: "+err.Error(), true)
	}
	if err := os.Rename(dest+".tmp", dest); err != nil {
		return fail("the tarball download failed: "+err.Error(), true)
	}
	return DownloadResult{OK: true, Bytes: len(data)}
}

// Waits are the waits of ActionContext (actions.ts): for an effect (60 s), the supervisor (30 s),
// between looks (1 s), a reinstalled version to run (120 s), a rollback's starting agent (45 s).
type Waits struct {
	EffectMs     int64
	SupervisorMs int64
	StepMs       int64
	OnlineMs     int64
	RollbackMs   int64
	// RuntimeMs: a provisioned runtime's supervisor (and agent) to come up (120 s).
	RuntimeMs int64
}

func (w Waits) withDefaults() Waits {
	def := func(v, d int64) int64 {
		if v == 0 {
			return d
		}
		return v
	}
	return Waits{def(w.EffectMs, 60_000), def(w.SupervisorMs, 30_000), def(w.StepMs, 1_000),
		def(w.OnlineMs, 120_000), def(w.RollbackMs, 45_000), def(w.RuntimeMs, 120_000)}
}

// Repairs are the G3 repairs (Repairs in repairs.ts), run by GuardianActions.
//
// provision-runtime (Provision, ProvisionRuntime) is in provision.go.
type Repairs struct {
	a *Actions
}

func (r *Repairs) ctx() *ActionContext { return &r.a.ctx }

// stopAgentForInstall asks the agent to stop (chats kept) and waits for its lock.
func (r *Repairs) stopAgentForInstall() bool {
	c := r.ctx()
	if c.LockOf(RoleAgent).State == LockFree {
		return true
	}
	c.AskAgentToStop(true)
	_, ok := waitFor(r.a, c.Waits.EffectMs, func() (bool, bool) { return true, c.LockOf(RoleAgent).State == LockFree })
	return ok
}

// waitRunning: the agent's lock held by a process of version.
func (r *Repairs) waitRunning(version string) (int64, bool) {
	c := r.ctx()
	return waitFor(r.a, c.Waits.OnlineMs, func() (int64, bool) {
		l := c.LockOf(RoleAgent)
		return l.Info.PID, l.State == LockHeld && l.Info.Version == version
	})
}

func (r *Repairs) rollbackDeps(cfg *Config) RollbackDeps {
	c := r.ctx()
	return RollbackDeps{Home: c.Home, Prefix: cfg.Prefix, NodePath: cfg.NodePath,
		Log: func(m string) { c.Log("info", m) }, WaitMs: c.Waits.RollbackMs, Platform: c.Platform}
}

func stopped(home string) bool {
	return js.StrictEqual(state.ReadDesiredState(home).Value("state"), "stopped")
}

// Rollback is rollback(): to the verified last known good backup.
func (r *Repairs) Rollback() (Result, error) {
	c := r.ctx()
	cfg := c.Cfg()
	if cfg == nil {
		return Result{Failed, noConfig}, nil
	}
	var to *RollbackTarget
	if c.RollbackTarget != nil {
		to = c.RollbackTarget()
	}
	if to == nil || !exists(to.Dir) {
		return Result{RefusedResult, NoLastKnownGood}, nil
	}
	pkgDir := names.Packages(cfg.Prefix).PkgDir
	var from *string
	if v, ok := fingerprint.PackageVersion(pkgDir); ok {
		from = &v
	}
	if fingerprintIs(pkgDir, to.Fingerprint) {
		return Result{RefusedResult, "the installed " + to.Version + " is already the last known good version"}, nil
	}
	// Nothing starts the agent while its files change; the running one is asked to stop.
	if err := state.PauseStarts(c.Home, 10*60_000); err != nil {
		return Result{}, err
	}
	if !r.stopAgentForInstall() {
		if err := state.ResumeStarts(c.Home); err != nil {
			return Result{}, err
		}
		return Result{Failed, "the agent did not stop; nothing was changed"}, nil
	}
	deps := r.rollbackDeps(cfg)
	c.event("rollback-started", js.NewObject().Set("from", nullable(from)).Set("to", to.Version).Set("why", "asked from the app"))
	j, err := StartRollback(deps, from, *to)
	if err != nil {
		return Result{}, err
	}
	res := RunRollback(deps, j)
	if !res.OK {
		c.event("rollback-not-done", js.NewObject().Set("reason", res.Reason))
		return Result{Failed, "rollback not done: " + res.Reason}, nil
	}
	if c.OnRollback != nil {
		c.OnRollback(res.From, res.Version)
	}
	c.event("rolled-back", js.NewObject().Set("from", nullable(res.From)).Set("to", res.Version))
	detail := "rolled back to " + res.Version
	if from != nil && *from != "" {
		detail = "rolled back " + *from + " → " + res.Version
	}
	if stopped(c.Home) {
		return Result{Done, detail + "; Pocket Agent stays stopped, as chosen on this PC"}, nil
	}
	if pid, ok := r.waitRunning(res.Version); ok {
		return Result{Done, detail + "; running (PID " + strconv.FormatInt(pid, 10) + ")"}, nil
	}
	return Result{Done, detail + "; not started yet (the supervisor starts it)"}, nil
}

func nullable(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}

// Reinstall is reinstall(type, version, apiUrl): a version from npm, verified against the signed
// release manifest, installed through the safe install.
func (r *Repairs) Reinstall(typ, version, apiURL string) (Result, error) {
	c := r.ctx()
	cfg := c.Cfg()
	if cfg == nil {
		return Result{Failed, noConfig}, nil
	}
	if !sig.VersionRe.MatchString(version) {
		return Result{RefusedResult, "bad params: a version like 3.18.0 is required"}, nil
	}
	pkgDir := names.Packages(cfg.Prefix).PkgDir
	installed, _ := fingerprint.PackageVersion(pkgDir)
	// Never down: only a rollback (to a version this PC verified) goes to an older one.
	if installed != "" && brain.OlderThan(version, installed) {
		return Result{RefusedResult, version + " is older than the installed " + installed + "; only rollback goes back"}, nil
	}
	if typ == "update" && installed != "" && !brain.OlderThan(installed, version) {
		return Result{RefusedResult, version + " is not newer than the installed " + installed + "; use reinstall for the same version"}, nil
	}
	keys := ReleaseKeys(c.Home, func(m string) { c.Log("warn", m) })
	if len(keys) == 0 {
		return Result{RefusedResult, NoReleaseKey}, nil
	}
	m := FetchManifest(c.HTTP, apiURL, keys)
	if !m.OK {
		return Result{RefusedResult, m.Reason}, nil
	}
	var entry *sig.ReleaseEntry
	for i := range m.Releases {
		if m.Releases[i].Version == version {
			entry = &m.Releases[i]
			break
		}
	}
	if entry == nil {
		return Result{RefusedResult, "version " + version + " is not in the signed release manifest"}, nil
	}
	if entry.Withdrawn != nil && *entry.Withdrawn {
		return Result{RefusedResult, "version " + version + " was withdrawn; it is not installed again"}, nil
	}
	if entry.MinFrom != nil && *entry.MinFrom != "" && installed != "" && brain.OlderThan(installed, *entry.MinFrom) {
		return Result{RefusedResult, "version " + version + " needs at least " + *entry.MinFrom + " installed first (this PC has " + installed + ")"}, nil
	}
	// A working system Node again: the update runs on it, and so does everything after.
	if back := r.PreferSystemNode(); back != "" {
		c.Log("info", typ+" "+version+": "+back)
		if c2 := c.Cfg(); c2 != nil {
			cfg = c2
		}
	}
	registry := c.NpmRegistry
	if registry == "" {
		registry = cfg.NpmRegistry
	}
	if registry == "" {
		registry = DefaultNpmRegistry
	}
	dest := winpath.Join(names.GuardianStateDir(c.Home), "downloads",
		"pocket-agent-"+version+"-"+strconv.FormatInt(c.Now(), 10)+".tgz")
	defer func() {
		_ = os.Remove(dest)
		_ = os.Remove(dest + ".tmp")
	}()
	c.Log("info", typ+" "+version+": downloading from "+registry)
	d := DownloadVerified(c.HTTP, registry, version, entry.Integrity, dest)
	if !d.OK {
		if d.Retryable {
			return Result{Failed, d.Reason}, nil
		}
		return Result{RefusedResult, d.Reason}, nil
	}
	c.Log("info", typ+" "+version+": tarball verified ("+strconv.FormatInt(int64(jsRound(float64(d.Bytes)/1024)), 10)+" KB), installing")
	stoppedAgent := false
	res, err := SafeInstallPackage(SafeInstallOptions{
		Home: c.Home, Prefix: cfg.Prefix, NodePath: cfg.NodePath, NpmCli: c.NpmCli, Spec: dest,
		ExpectVersion: version, NpmRegistry: registry, Platform: c.Platform,
		Log: func(msg string) { c.Log("info", typ+": "+msg) },
		StopAgent: func(bool) error {
			// Asked, never killed: if it stays, nothing is changed.
			if !r.stopAgentForInstall() {
				return errors.New("the agent did not stop")
			}
			stoppedAgent = true
			return nil
		},
		WaitOnline: func(v string) bool {
			if stopped(c.Home) {
				return true
			}
			_, ok := r.waitRunning(v)
			return ok
		},
	})
	if err != nil {
		return Result{}, err
	}
	if !res.OK {
		if res.Message == AnotherUpdateRunning {
			return Result{Failed, "an update was running"}, nil
		}
		if stoppedAgent && c.OnInstallChanged != nil {
			c.OnInstallChanged()
		}
		return Result{Failed, res.Message}, nil
	}
	if c.OnInstallChanged != nil {
		c.OnInstallChanged()
	}
	kind, verb := "reinstalled", "reinstalled"
	if typ == "update" {
		kind, verb = "updated", "updated"
	}
	var fromV any
	if installed != "" {
		fromV = installed
	}
	c.event(kind, js.NewObject().Set("from", fromV).Set("to", res.Version))
	detail := verb + " "
	if installed != "" && installed != res.Version {
		detail += installed + " → "
	}
	detail += res.Version
	if stopped(c.Home) {
		detail += "; Pocket Agent stays stopped, as chosen on this PC"
	} else {
		detail += " and it is running"
	}
	return Result{Done, detail}, nil
}

// jsRound is Math.round.
func jsRound(x float64) float64 {
	f := float64(int64(x))
	if x-f >= 0.5 {
		return f + 1
	}
	return f
}

// ResetStateFile is resetStateFile(file): one allow-listed state file moved aside
// (`*.broken-<time>`), then a restart. Never anything else.
func (r *Repairs) ResetStateFile(file string) (Result, error) {
	c := r.ctx()
	allowed := false
	for _, f := range sig.ResettableStateFiles {
		allowed = allowed || f == file
	}
	if !allowed {
		return Result{RefusedResult, "bad params: not a resettable state file"}, nil
	}
	full := winpath.Join(append([]string{c.Home}, strings.Split(file, "/")...)...)
	if !exists(full) {
		return Result{Done, file + " is not there; nothing to reset"}, nil
	}
	aside := full + ".broken-" + strconv.FormatInt(c.Now(), 10)
	if err := os.Rename(full, aside); err != nil {
		return Result{}, err
	}
	c.event("state-file-reset", js.NewObject().Set("file", file))
	moved := file + " moved aside (" + filepath.Base(aside) + ")"
	return r.thenRestart(moved)
}

func (r *Repairs) thenRestart(prefix string) (Result, error) {
	res, err := r.a.restart()
	if err != nil {
		return Result{}, err
	}
	if res.Outcome == Done {
		return Result{Done, prefix + "; " + res.Detail}, nil
	}
	return Result{Failed, prefix + "; restart " + res.Outcome + ": " + res.Detail}, nil
}

// FixAPIURL is fixApiUrl(): config.json's apiUrl set to the Guardian's own endpoint, only when
// that is a pinned Pocket Agent API host or a loopback test API.
func (r *Repairs) FixAPIURL() (Result, error) {
	c := r.ctx()
	endpoint, _ := c.Cfg().Endpoint()
	if endpoint == "" {
		return Result{RefusedResult, "the Guardian has no API endpoint of its own to set"}, nil
	}
	if !(IsPinnedAPIURL(endpoint) || (IsLoopbackURL(endpoint) && TestOverridesAllowed(c.Home, nil, ""))) {
		return Result{RefusedResult, "the Guardian's endpoint " + js.Slice16(endpoint, 0, 80) + " is not a pinned Pocket Agent API host"}, nil
	}
	file := winpath.Join(c.Home, "config.json")
	v, err := readJSONFile(file)
	conf, ok := v.(*js.Object)
	if err != nil || !ok {
		return Result{Failed, "config.json is missing or unreadable (this PC is not paired)"}, nil
	}
	var before any
	if s, ok := conf.Value("apiUrl").(string); ok {
		before = s
	}
	if before == endpoint {
		return Result{Done, "apiUrl is already " + endpoint + "; nothing changed"}, nil
	}
	text, err := js.StringifyIndent(conf.Clone().Set("apiUrl", endpoint), "  ")
	if err != nil {
		return Result{}, err
	}
	if err := writeTextAtomic(file, text+"\n", 0o600); err != nil {
		return Result{}, err
	}
	c.event("api-url-fixed", js.NewObject().Set("from", before).Set("to", endpoint))
	was := "(none)"
	if s, ok := before.(string); ok {
		was = s
	}
	return r.thenRestart("apiUrl " + was + " → " + endpoint)
}
