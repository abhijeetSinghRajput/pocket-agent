package guardian

// provision-runtime (docs/guardian-node-runtime.md §4): a pinned Node from nodejs.org, checked
// against the signed release manifest (size and sha256), unpacked under <home>\runtime only,
// verified (Authenticode, `node --version`, npm present), then switched to in a fixed order
// (runtime.json, guardian.json, supervisor.json, the supervisor task) and confirmed, or put
// back. The Node Guardian refuses this repair (it runs on the Node it would replace).

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/authenticode"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/runtimes"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

const (
	// RuntimeMismatch: the archive is not the one the signed manifest lists.
	RuntimeMismatch = "the downloaded runtime does not match the signed manifest; nothing was changed"
	// NodeHost is the only host a runtime is downloaded from.
	NodeHost         = "nodejs.org"
	maxUnpackedBytes = 400 * 1024 * 1024
	maxUnpackEntries = 20_000
	downloadTimeout  = 20 * time.Minute
	nodeCheckTimeout = 15 * time.Second

	// The automatic trigger (§5): node-missing on this many probes, at least this far apart; at
	// most one attempt per autoGapMs and autoPerWeek per week.
	nodeProbes      = 3
	nodeProbeGapMs  = 120_000
	autoGapMs       = 6 * 60 * 60_000
	autoPerWeek     = 3
	weekMs          = 7 * 24 * 60 * 60_000
	NodeMissing     = "node-missing"
	notSwitchedNote = "the private runtime is used only when this PC's Node does not work"
)

// RuntimeSystem is this PC's {platform, arch} as the manifest names them (GOOS/GOARCH).
func RuntimeSystem() (platform, arch string) {
	platform = goruntime.GOOS
	if platform == "windows" {
		platform = "win32"
	}
	arch = goruntime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	return platform, arch
}

// nodejsClient downloads runtimes: a redirect may only stay on https://nodejs.org.
var nodejsClient = &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
	if req.URL.Scheme != "https" || req.URL.Host != NodeHost || len(via) >= 5 {
		return http.ErrUseLastResponse
	}
	return nil
}}

func homeJoin(home, rel string) string {
	return winpath.Join(append([]string{home}, strings.Split(rel, "/")...)...)
}

// isUnder: p is inside dir (after resolve, case-insensitive).
func isUnder(p, dir string) bool {
	n := func(s string) string { return js.ToLower(strings.TrimRight(winpath.Resolve(s), `\/`)) }
	return strings.HasPrefix(n(p), n(dir)+winpath.Sep)
}

// NodeWorks: `node --version` answers a version within 15 s (a minimal environment).
func NodeWorks(p Platform, nodePath string) (string, bool) {
	if nodePath == "" {
		return "", false
	}
	r := p.ExecFile(nodePath, []string{"--version"}, nodeExecOptions(filepath.Dir(nodePath)))
	v := strings.TrimSpace(r.Stdout)
	return v, r.Err == nil && strings.HasPrefix(v, "v")
}

func nodeExecOptions(dir string) ExecOptions {
	sys := systemRoot()
	return ExecOptions{Timeout: nodeCheckTimeout, Dir: dir, CleanEnv: true,
		Env: []string{"SystemRoot=" + sys, "PATH=" + winpath.Join(sys, "System32")}}
}

// ProvisionRuntime is provision-runtime from the app: exactly the Node version named.
func (r *Repairs) ProvisionRuntime(node string) (Result, error) {
	apiURL := ""
	if c := r.ctx(); c.Identity != nil {
		if id := c.Identity(); id != nil {
			apiURL = id.APIURL
		}
	}
	if apiURL == "" {
		apiURL = GuardianAPIURL(r.ctx().Home)
	}
	return r.Provision(&node, apiURL)
}

// Provision runs §4 steps 1–9: node nil picks the newest listed (the Guardian on its own).
func (r *Repairs) Provision(node *string, apiURL string) (Result, error) {
	c := r.ctx()
	cfg := c.Cfg()
	if cfg == nil {
		return Result{Failed, noConfig}, nil
	}
	lock, _, err := c.Platform.AcquireLock(c.Home, RoleUpdate, "guardian")
	if err != nil || lock == nil {
		return Result{Failed, "an update was running"}, nil
	}
	defer lock.Release()

	keys := ReleaseKeys(c.Home, func(m string) { c.Log("warn", m) })
	if len(keys) == 0 {
		return Result{RefusedResult, NoReleaseKey}, nil
	}
	m := FetchManifest(c.HTTP, apiURL, keys)
	if !m.OK {
		return Result{RefusedResult, m.Reason}, nil
	}
	plat, arch := RuntimeSystem()
	if c.RuntimeSystem != nil {
		plat, arch = c.RuntimeSystem()
	}
	sel := runtimes.Select(m.Manifest, plat, arch, node)
	if !sel.OK {
		return Result{RefusedResult, sel.Reason}, nil
	}
	for _, s := range sel.Skipped {
		c.Log("warn", "runtime entry "+strconv.Itoa(s.Index)+" skipped: "+s.Reason)
	}
	if plat != "win32" {
		return Result{RefusedResult, "provisioning a Node runtime is supported on Windows only for now"}, nil
	}
	e, l := sel.Entry, sel.Layout
	rec := RuntimeRecord{Node: e.Node, Platform: e.Platform, Arch: e.Arch, Dir: l.Dir, SHA256: e.SHA256, At: js.ISOString(c.Now())}
	dir := homeJoin(c.Home, l.Dir)
	nodeAbs := homeJoin(c.Home, l.NodePath)
	root := homeJoin(c.Home, runtimes.Dir)
	st := ReadRuntimeState(c.Home)

	// Steps 3–6: in place already (verified by an earlier run, same sha256), or downloaded,
	// unpacked into a staging folder, verified there and moved in.
	reused := false
	if exists(dir) {
		if st.knows(rec) && r.verifyRuntime(dir, e, l) == "" {
			reused = true
			c.Log("info", "Node "+e.Node+": "+l.Dir+" is already in place and verified")
		} else {
			aside := dir + ".broken-" + strconv.FormatInt(c.Now(), 10)
			if err := os.Rename(dir, aside); err != nil {
				return Result{Failed, "could not move the unverified " + l.Dir + " aside: " + err.Error()}, nil
			}
			c.Log("warn", "Node "+e.Node+": "+l.Dir+" did not verify; moved aside")
		}
	}
	if !reused {
		stamp := strconv.FormatInt(c.Now(), 10)
		part := winpath.Join(root, ".download", filepath.Base(dir)+"-"+stamp+".part")
		staging := winpath.Join(root, ".staging-"+stamp)
		defer func() {
			_ = os.Remove(part)
			_ = os.RemoveAll(staging)
		}()
		c.Log("info", "Node "+e.Node+": downloading "+e.URL)
		if reason, retry := r.downloadRuntime(e, part); reason != "" {
			if retry {
				return Result{Failed, reason}, nil
			}
			return Result{RefusedResult, reason}, nil
		}
		if reason, err := UnpackZip(part, staging, l.ArchiveRoot, maxUnpackedBytes, maxUnpackEntries); err != nil {
			return Result{Failed, "could not unpack Node: " + err.Error()}, nil
		} else if reason != "" {
			return Result{RefusedResult, "the Node archive was refused: " + reason + "; nothing was changed"}, nil
		}
		if reason := r.verifyRuntime(staging, e, l); reason != "" {
			return Result{RefusedResult, reason + "; nothing was changed"}, nil
		}
		if err := os.Rename(staging, dir); err != nil {
			return Result{Failed, "could not place Node: " + err.Error()}, nil
		}
		c.Log("info", "Node "+e.Node+": verified and placed in "+l.Dir)
	}

	// Owner default: the private runtime is used only when this PC's Node does not work (or
	// when the Node in use is already a private one: a version change).
	if !isUnder(cfg.NodePath, root) {
		if v, ok := NodeWorks(c.Platform, cfg.NodePath); ok {
			st.Ready = &rec
			if err := st.Save(c.Home); err != nil {
				return Result{}, err
			}
			c.event("runtime-ready", js.NewObject().Set("node", e.Node).Set("systemNode", v))
			return Result{Done, "Node " + e.Node + " provisioned (" + l.Dir + "); not switched: this PC's Node (" +
				cfg.NodePath + ", " + v + ") works, and " + notSwitchedNote}, nil
		}
	}
	return r.switchRuntime(cfg, st, rec, nodeAbs)
}

// knows: rec (same node/platform/arch and sha256) was verified and recorded by an earlier run.
func (s *RuntimeState) knows(rec RuntimeRecord) bool {
	for _, r := range []*RuntimeRecord{s.Current, s.Previous, s.Ready} {
		if r != nil && r.Node == rec.Node && r.Platform == rec.Platform && r.Arch == rec.Arch && r.SHA256 == rec.SHA256 {
			return true
		}
	}
	return false
}

// downloadRuntime streams e.URL into dest: at most e.Size bytes, then exactly e.Size bytes with
// e.SHA256. It returns why not ("" when fine) and whether a retry may help.
func (r *Repairs) downloadRuntime(e runtimes.Entry, dest string) (string, bool) {
	c := r.ctx()
	doer := c.RuntimeHTTP
	if doer == nil {
		doer = nodejsClient
	}
	ctx, cancel := context.WithTimeout(context.Background(), downloadTimeout)
	defer cancel()
	// https://nodejs.org, or a loopback test base (test-runtime-base.json; same checks after).
	src, scheme, host := r.runtimeSource(e.URL)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, src, nil)
	if err != nil {
		return "bad runtime url", false
	}
	res, err := doer.Do(req)
	if err != nil {
		return js.Slice16("could not download Node: "+err.Error(), 0, 300), true
	}
	defer res.Body.Close()
	if res.Request != nil && (res.Request.URL.Scheme != scheme || res.Request.URL.Host != host) {
		return "the Node download left " + host + "; nothing was changed", false
	}
	if res.StatusCode >= 300 && res.StatusCode < 400 {
		return "the Node download was redirected away from " + host + "; nothing was changed", false
	}
	if res.StatusCode != http.StatusOK {
		return host + " answered " + strconv.Itoa(res.StatusCode), true
	}
	size := int64(e.Size)
	if res.ContentLength > size {
		return RuntimeMismatch, false
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o777); err != nil {
		return "could not download Node: " + err.Error(), true
	}
	f, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return "could not download Node: " + err.Error(), true
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(res.Body, size+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return js.Slice16("could not download Node: "+err.Error(), 0, 300), true
	}
	if n != size || hex.EncodeToString(h.Sum(nil)) != e.SHA256 {
		return RuntimeMismatch, false
	}
	return "", false
}

// UnpackZip unpacks nodejs.org's zip into staging (a new folder): every member under root/,
// that prefix stripped. Refused (reason set): a member outside root, an absolute path, a drive
// letter or ":" (alternate streams), a backslash, "." / ".." segments, control characters, a
// symlink or any non-regular file, a duplicate, more than maxEntries members or more than
// maxBytes unpacked. Nothing is ever written outside staging. err: the archive could not be
// read or written (a zip checksum error is refused, not an error).
func UnpackZip(archive, staging, root string, maxBytes int64, maxEntries int) (reason string, err error) {
	zr, err := zip.OpenReader(archive)
	if err != nil {
		return "not a zip archive (" + err.Error() + ")", nil
	}
	defer zr.Close()
	if len(zr.File) > maxEntries {
		return "it has more than " + strconv.Itoa(maxEntries) + " entries", nil
	}
	if err := os.MkdirAll(filepath.Dir(staging), 0o777); err != nil {
		return "", err
	}
	if err := os.Mkdir(staging, 0o777); err != nil {
		return "", err
	}
	var total int64
	prefix := root + "/"
	for _, f := range zr.File {
		name := f.Name
		if name == prefix || name == root {
			continue
		}
		if !strings.HasPrefix(name, prefix) {
			return "a member is outside " + prefix + ` ("` + js.Slice16(name, 0, 80) + `")`, nil
		}
		rel := strings.TrimSuffix(strings.TrimPrefix(name, prefix), "/")
		if bad := unsafeMember(rel); bad != "" {
			return bad + ` ("` + js.Slice16(name, 0, 80) + `")`, nil
		}
		mode := f.Mode()
		isDir := mode.IsDir() || strings.HasSuffix(name, "/")
		if !isDir && !mode.IsRegular() {
			return `a member is a link or not a regular file ("` + js.Slice16(name, 0, 80) + `")`, nil
		}
		target := filepath.Join(staging, filepath.FromSlash(rel))
		if back, err := filepath.Rel(staging, target); err != nil || back == ".." || strings.HasPrefix(back, ".."+string(filepath.Separator)) || filepath.IsAbs(back) {
			return `a member would land outside the runtime folder ("` + js.Slice16(name, 0, 80) + `")`, nil
		}
		if isDir {
			if err := os.MkdirAll(target, 0o777); err != nil {
				return "", err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o777); err != nil {
			return "", err
		}
		out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o666)
		if errors.Is(err, os.ErrExist) {
			return `a member is listed twice ("` + js.Slice16(name, 0, 80) + `")`, nil
		}
		if err != nil {
			return "", err
		}
		rc, err := f.Open()
		if err != nil {
			out.Close()
			return "a member cannot be read (" + err.Error() + ")", nil
		}
		n, err := io.Copy(out, io.LimitReader(rc, maxBytes-total+1))
		rc.Close()
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		total += n
		if total > maxBytes {
			return "it unpacks to more than " + strconv.FormatInt(maxBytes>>20, 10) + " MiB", nil
		}
		if errors.Is(err, zip.ErrChecksum) || errors.Is(err, zip.ErrFormat) || errors.Is(err, io.ErrUnexpectedEOF) {
			return "a member is corrupt (" + err.Error() + ")", nil
		}
		if err != nil {
			return "", err
		}
	}
	return "", nil
}

// unsafeMember is why a member path (relative, "/" separated, prefix stripped) is refused.
func unsafeMember(rel string) string {
	if rel == "" {
		return "an empty member name"
	}
	if strings.ContainsAny(rel, `\:`) {
		return "a member name has a backslash or a colon"
	}
	for _, r := range rel {
		if r < 0x20 || r == 0x7f {
			return "a member name has a control character"
		}
	}
	for _, part := range strings.Split(rel, "/") {
		if part == "" || part == "." || part == ".." {
			return "a member name has an empty, . or .. segment"
		}
	}
	return ""
}

// verifyRuntime is §4.5 on an unpacked runtime in dir: node.exe a regular file signed by the
// OpenJS Foundation (Authenticode, fail closed), `node --version` exactly v<node>, npm there.
// It returns why not, "" when fine.
func (r *Repairs) verifyRuntime(dir string, e runtimes.Entry, l runtimes.Layout) string {
	c := r.ctx()
	rel := func(p string) string { return strings.TrimPrefix(p, l.Dir+"/") }
	node := homeJoin(dir, rel(l.NodePath))
	if fi, err := os.Lstat(node); err != nil || !fi.Mode().IsRegular() {
		return "the Node runtime has no node binary"
	}
	if !noLinkBelow(c.Platform, dir, node) {
		return "the Node runtime's node binary is reached through a link"
	}
	org, err := c.Platform.VerifySignature(node)
	if err != nil {
		return js.Slice16("node.exe is not validly signed ("+err.Error()+")", 0, 300)
	}
	if org != authenticode.NodeOrganization {
		return js.Slice16(`node.exe is signed by "`+org+`", not the `+authenticode.NodeOrganization, 0, 300)
	}
	res := c.Platform.ExecFile(node, []string{"--version"}, nodeExecOptions(dir))
	if res.Err != nil || strings.TrimSpace(res.Stdout) != "v"+e.Node {
		return js.Slice16("the Node runtime does not answer v"+e.Node+" (got "+strings.TrimSpace(res.Stdout)+")", 0, 300)
	}
	if fi, err := os.Lstat(homeJoin(dir, rel(l.NpmCli))); err != nil || !fi.Mode().IsRegular() {
		return "the Node runtime has no npm"
	}
	return ""
}

// switchRuntime is §4 steps 7–9: runtime.json (switching first), guardian.json, supervisor.json,
// the supervisor task; confirmed (supervisor, and the agent when it should run), or put back.
func (r *Repairs) switchRuntime(cfg *Config, st *RuntimeState, rec RuntimeRecord, nodeAbs string) (Result, error) {
	c := r.ctx()
	before := *st
	prevSup := supervisorNodePath(c.Home)
	st.Switching = &RuntimeSwitch{From: st.Current, To: rec, At: js.ISOString(c.Now()),
		PrevNodePath: cfg.NodePath, PrevSupervisorNodePath: prevSup}
	if err := st.Save(c.Home); err != nil {
		return Result{}, err
	}
	if st.Current != nil && !(st.Current.Node == rec.Node && st.Current.Platform == rec.Platform && st.Current.Arch == rec.Arch) {
		st.Previous = st.Current
	}
	st.Current = &rec
	if st.Ready != nil && st.Ready.Node == rec.Node {
		st.Ready = nil
	}
	if st.SystemNodePath == nil && !isUnder(cfg.NodePath, homeJoin(c.Home, runtimes.Dir)) {
		p := cfg.NodePath
		st.SystemNodePath = &p
	}
	if err := st.Save(c.Home); err != nil {
		return Result{}, err
	}
	revert := func(why string) (Result, error) {
		_ = SetNodePath(c.Home, nodeAbs, before.Switching.orPrev(cfg.NodePath), prevSup)
		st.Current, st.Previous, st.Ready, st.Switching = before.Current, before.Previous, before.Ready, nil
		if err := st.Save(c.Home); err != nil {
			return Result{}, err
		}
		_ = r.registerSupervisor()
		c.event("runtime-not-provisioned", js.NewObject().Set("node", rec.Node).Set("reason", why))
		return Result{Failed, "Node " + rec.Node + " was not switched to: " + why + "; restored nodePath " + cfg.NodePath}, nil
	}
	if err := SetNodePath(c.Home, cfg.NodePath, nodeAbs, nodeAbs); err != nil {
		return revert("could not update guardian.json / supervisor.json: " + err.Error())
	}
	if err := r.registerSupervisor(); err != nil {
		return revert(err.Error())
	}
	// Confirm: the supervisor comes up (on the new node), and the agent too when it should run.
	_, up := waitFor(r.a, c.Waits.RuntimeMs, func() (bool, bool) {
		if c.LockOf(RoleSupervisor).State != LockHeld {
			return false, false
		}
		return true, stopped(c.Home) || c.LockOf(RoleAgent).State == LockHeld
	})
	if !up {
		return revert("the supervisor did not come up on it within " + strconv.FormatInt(c.Waits.RuntimeMs/1000, 10) + " s")
	}
	st.Switching = nil
	if err := st.Save(c.Home); err != nil {
		return Result{}, err
	}
	r.pruneRuntimes(st, nodeAbs)
	c.event("runtime-provisioned", js.NewObject().Set("node", rec.Node).Set("dir", rec.Dir))
	return Result{Done, "Node " + rec.Node + " provisioned (" + rec.Dir + "); supervisor running on it"}, nil
}

// orPrev: the nodePath to put back (PrevNodePath of a switch in progress, else fallback).
func (s *RuntimeSwitch) orPrev(fallback string) string {
	if s != nil && s.PrevNodePath != "" {
		return s.PrevNodePath
	}
	return fallback
}

// registerSupervisor re-registers the supervisor task from guardian.json (through
// checkTaskAction), and starts it when the supervisor is not running.
func (r *Repairs) registerSupervisor() error {
	c := r.ctx()
	cfg := ReadConfig(c.Home)
	if cfg == nil {
		return errors.New(noConfig)
	}
	chk := names.CheckTaskAction(cfg.SupervisorAction, TaskTrust(c.Platform, cfg), systemRoot())
	if !chk.OK {
		return errors.New("the supervisor task is not one the Guardian may register: " + chk.Reason)
	}
	spec := actionOf(cfg.SupervisorAction)
	spec.UserID = cfg.UserID
	task := c.Platform.Task(cfg.SupervisorTask)
	if err := task.Install(spec); err != nil {
		return err
	}
	if c.LockOf(RoleSupervisor).State == LockFree {
		task.RunNow()
	}
	return nil
}

// supervisorNodePath is supervisor.json's nodePath ("" when none).
func supervisorNodePath(home string) string {
	v, _ := readJSONFile(winpath.Join(home, "supervisor.json"))
	s, _ := prop(v, "nodePath").(string)
	return s
}

// SetNodePath points guardian.json (nodePath, the supervisor action's node, and the Guardian's
// own action's node when it is a Node Guardian on `from`) and supervisor.json (nodePath) at to /
// supTo. Every other field is kept; each file is written tmp + rename.
func SetNodePath(home, from, to, supTo string) error {
	file := names.GuardianConfigFile(home)
	v, err := readJSONFile(file)
	o, ok := v.(*js.Object)
	if err != nil || !ok {
		return errors.New("guardian.json is unreadable")
	}
	o = o.Clone().Set("nodePath", to)
	for _, k := range []string{"supervisorAction", "guardianAction"} {
		a, _ := o.Value(k).(*js.Object)
		args, _ := a.Value("args").([]any)
		if a == nil || len(args) < 2 || args[0] != "--headless" {
			continue
		}
		node, _ := args[1].(string)
		if k == "guardianAction" && !samePath(node, from) {
			continue
		}
		next := append([]any{}, args...)
		next[1] = to
		o.Set(k, a.Clone().Set("args", next))
	}
	if err := writeJSON(file, o); err != nil {
		return err
	}
	sup := winpath.Join(home, "supervisor.json")
	if sv, err := readJSONFile(sup); err == nil {
		if so, ok := sv.(*js.Object); ok && supTo != "" {
			return writeJSON(sup, so.Clone().Set("nodePath", supTo))
		}
	}
	return nil
}

// pruneRuntimes keeps the current and previous runtimes (and whatever nodePath points into);
// older node-* folders and leftover staging folders go.
func (r *Repairs) pruneRuntimes(st *RuntimeState, nodeAbs string) {
	c := r.ctx()
	root := homeJoin(c.Home, runtimes.Dir)
	keep := map[string]bool{}
	for _, rec := range []*RuntimeRecord{st.Current, st.Previous, st.Ready} {
		if p := RecordNodePath(c.Home, rec); p != "" {
			keep[js.ToLower(filepath.Base(runtimeDirOf(c.Home, p)))] = true
		}
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, e := range entries {
		name := e.Name()
		full := winpath.Join(root, name)
		switch {
		case strings.HasPrefix(name, ".staging-"):
			_ = os.RemoveAll(full)
		case strings.HasPrefix(name, "node-") && !strings.Contains(name, ".broken-") && !keep[js.ToLower(name)] && !isUnder(nodeAbs, full):
			if err := os.RemoveAll(full); err == nil {
				c.Log("info", "removed the old runtime "+runtimes.Dir+"/"+name)
			}
		}
	}
}

// runtimeDirOf: the runtime/node-… folder holding the node binary p.
func runtimeDirOf(home, p string) string {
	root := homeJoin(home, runtimes.Dir)
	d := filepath.Dir(p)
	for filepath.Dir(d) != d && !samePath(filepath.Dir(d), root) {
		d = filepath.Dir(d)
	}
	return d
}

// ResumeRuntimeSwitch: a switch cut short (the Guardian stopped mid-way) is confirmed when the
// supervisor runs on the new node, else put back. Never leaves a task pointing at a missing node.
func (r *Repairs) ResumeRuntimeSwitch() {
	c := r.ctx()
	st := ReadRuntimeState(c.Home)
	sw := st.Switching
	if sw == nil {
		return
	}
	to := RecordNodePath(c.Home, &sw.To)
	if to != "" && exists(to) && c.LockOf(RoleSupervisor).State == LockHeld && samePath(supervisorNodePath(c.Home), to) {
		st.Switching = nil
		_ = st.Save(c.Home)
		c.Log("info", "the switch to Node "+sw.To.Node+" was confirmed")
		return
	}
	_ = SetNodePath(c.Home, to, sw.PrevNodePath, sw.PrevSupervisorNodePath)
	st.Current, st.Switching = sw.From, nil
	_ = st.Save(c.Home)
	_ = r.registerSupervisor()
	c.Log("warn", "a switch to Node "+sw.To.Node+" was cut short: put back "+sw.PrevNodePath)
	c.event("runtime-not-provisioned", js.NewObject().Set("node", sw.To.Node).Set("reason", "cut short"))
}

// ── The automatic trigger (the Guardian on its own, §5) ──

// nodeWatch is what the tick knows about this PC's Node.
type nodeWatch struct {
	lastProbe int64
	failures  int
	running   bool
	lastTry   string
}

// watchNode probes guardian.json's nodePath (at most every 2 minutes) and, when it has failed
// nodeProbes times in a row and everything else allows it, starts provisioning in the
// background. It returns the condition and note to report instead of the brain's, if any.
func (g *Guardian) watchNode(s brainSnapshot) (condition, note string) {
	cfg := g.config()
	now := g.now()
	g.mu.Lock()
	w := &g.node
	probe := w.lastProbe == 0 || now-w.lastProbe >= g.timing.nodeProbeMs
	g.mu.Unlock()
	if probe {
		_, ok := NodeWorks(g.p, cfg.NodePath)
		g.mu.Lock()
		w.lastProbe = now
		if ok {
			w.failures = 0
		} else {
			w.failures++
		}
		g.mu.Unlock()
	}
	g.mu.Lock()
	failures, running, lastTry := w.failures, w.running, w.lastTry
	g.mu.Unlock()
	if failures == 0 {
		return "", ""
	}
	note = "this PC's Node (" + cfg.NodePath + ") is missing or does not run"
	switch {
	case running:
		note += "; provisioning a private Node runtime"
	case lastTry != "":
		note += "; " + lastTry
	}
	if failures >= nodeProbes && !running {
		if why := g.autoProvisionBlocked(s, now); why == "" {
			g.startAutoProvision(now)
			note = "this PC's Node (" + cfg.NodePath + ") is missing or does not run; provisioning a private Node runtime"
		}
	}
	return NodeMissing, js.Slice16(note, 0, 300)
}

// brainSnapshot is the part of the tick's snapshot the trigger reads.
type brainSnapshot struct {
	supervisorFree bool
	desiredState   string
	supervisionOn  bool
	guardianOn     bool
}

// autoProvisionBlocked is why the Guardian may not provision on its own now ("" when it may).
func (g *Guardian) autoProvisionBlocked(s brainSnapshot, now int64) string {
	if !s.guardianOn || !s.supervisionOn {
		return "supervision is off"
	}
	if s.desiredState == "stopped" {
		return "Pocket Agent is stopped on purpose"
	}
	if !s.supervisorFree {
		return "the supervisor is running"
	}
	if g.actions == nil {
		return "not started"
	}
	st := ReadRuntimeState(g.home)
	recent := 0
	for _, at := range st.Attempts {
		if now-at < autoGapMs {
			return "tried less than 6 hours ago"
		}
		if now-at < weekMs {
			recent++
		}
	}
	if recent >= autoPerWeek {
		return "tried 3 times this week; only the app can ask again"
	}
	return ""
}

// startAutoProvision records the attempt, then provisions the newest listed runtime in the
// background (the tick and the heartbeats go on).
func (g *Guardian) startAutoProvision(now int64) {
	st := ReadRuntimeState(g.home)
	kept := []int64{}
	for _, at := range st.Attempts {
		if now-at < weekMs {
			kept = append(kept, at)
		}
	}
	st.Attempts = append(kept, now)
	if err := st.Save(g.home); err != nil {
		g.Log("error", "guardian: "+err.Error())
		return
	}
	g.mu.Lock()
	g.node.running = true
	g.mu.Unlock()
	g.Log("warn", "this PC's Node does not run: provisioning a private Node runtime")
	g.Event("runtime-provisioning", nil)
	done := func(res Result) {
		g.mu.Lock()
		g.node.running = false
		g.node.lastTry = res.Detail
		if res.Outcome == Done {
			g.node.failures, g.node.lastProbe = 0, 0
		}
		g.mu.Unlock()
		g.Log("info", "provision-runtime (on its own): "+res.Outcome+": "+res.Detail)
	}
	run := func() {
		defer g.recoverTo("provision-runtime stopped: ")
		res, err := g.actions.Repairs.Provision(nil, GuardianAPIURL(g.home))
		if err != nil {
			res = Result{Failed, err.Error()}
		}
		done(res)
	}
	if g.syncProvision {
		run()
		return
	}
	go run()
}

// stateOf: the brain snapshot's desired state and intents, for the trigger.
func triggerView(home string, supervisorFree bool) brainSnapshot {
	in := state.ReadIntent(home)
	on := func(p *string) bool { return p != nil && *p == "on" }
	st, _ := state.ReadDesiredState(home).Value("state").(string)
	return brainSnapshot{supervisorFree: supervisorFree, desiredState: st, supervisionOn: on(in.Supervision), guardianOn: on(in.Guardian)}
}

// PreferSystemNode is the other half of the owner default: when guardian.json runs on the
// private runtime and this PC's own Node (runtime.json's systemNodePath) works again, an
// update or reinstall switches back to it (guardian.json, supervisor.json, the supervisor task),
// as `pocket-agent update` and `guardian on` do by writing their own node. The private runtime
// stays on disk (runtime.json ready) for the next time. It reports what it did ("" nothing).
func (r *Repairs) PreferSystemNode() string {
	c := r.ctx()
	cfg := c.Cfg()
	if cfg == nil || !isUnder(cfg.NodePath, homeJoin(c.Home, runtimes.Dir)) {
		return ""
	}
	st := ReadRuntimeState(c.Home)
	if st.SystemNodePath == nil || isUnder(*st.SystemNodePath, homeJoin(c.Home, runtimes.Dir)) {
		return ""
	}
	sys := *st.SystemNodePath
	v, ok := NodeWorks(c.Platform, sys)
	if !ok {
		return ""
	}
	if err := SetNodePath(c.Home, cfg.NodePath, sys, sys); err != nil {
		c.Log("warn", "could not switch back to this PC's Node: "+err.Error())
		return ""
	}
	if err := r.registerSupervisor(); err != nil {
		_ = SetNodePath(c.Home, sys, cfg.NodePath, cfg.NodePath)
		_ = r.registerSupervisor()
		c.Log("warn", "could not switch back to this PC's Node: "+err.Error())
		return ""
	}
	if st.Current != nil {
		st.Ready, st.Current = st.Current, nil
	}
	if err := st.Save(c.Home); err != nil {
		c.Log("warn", "runtime.json: "+err.Error())
	}
	c.event("runtime-system-node", js.NewObject().Set("nodePath", sys).Set("version", v))
	return "switched back to this PC's Node (" + sys + ", " + v + ")"
}
