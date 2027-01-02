package guardian

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/fingerprint"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/redact"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// Constants of diagnostics.ts.
const (
	// DiagnosticsMaxBytes is DIAGNOSTICS_MAX_BYTES (= the protocol's GUARDIAN_DIAGNOSTICS_MAX_BYTES).
	DiagnosticsMaxBytes = 1_048_576
	// LogLines is LOG_LINES.
	LogLines      = 500
	tailBytes     = 512 * 1024
	maxLine       = 4000
	maxStateFile  = 64 * 1024
	redactedValue = "[not included]"
)

// DiagnosticLogs is DIAGNOSTIC_LOGS (relative to the state folder; plus hosts/*.log).
var DiagnosticLogs = []string{"agent.log", "supervisor.log", "guardian/guardian.log", "deploy.log"}

// DiagnosticStateFiles is DIAGNOSTIC_STATE_FILES.
var DiagnosticStateFiles = []string{"desired-state.json", "intent.json", "supervisor.json",
	"guardian/guardian.json", "guardian/state/memory.json", "guardian/state/health.json"}

// forbidden is FORBIDDEN: never in a bundle (checked again on every file read).
var forbidden = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\.dpapi$`),
	regexp.MustCompile(`(?i)(^|[\\/])credentials?(\.|$)`),
	regexp.MustCompile(`(?i)env\.json$`),
	regexp.MustCompile(`(?i)(^|[\\/])(vault|integrations|attachments|sessions|transcripts?)([\\/]|$)`),
	regexp.MustCompile(`(?i)secret`),
	regexp.MustCompile(`(?i)\.launch$`),
}

// IsForbidden is isForbidden(rel).
func IsForbidden(rel string) bool {
	for _, r := range forbidden {
		if r.MatchString(rel) {
			return true
		}
	}
	return false
}

// ProcessEntry is one of the bundle's processes (never its command line).
type ProcessEntry struct {
	PID  int64  `js:"pid"`
	PPID int64  `js:"ppid"`
	Name string `js:"name"`
}

// Disk is the bundle's disk (MB, null when unknown).
type Disk struct {
	FreeMb  *int64 `js:"freeMb"`
	TotalMb *int64 `js:"totalMb"`
}

// Check is a network check's result.
type Check struct {
	OK     bool    `js:"ok"`
	Status *int    `js:"status,omitempty"`
	Ms     *int64  `js:"ms,omitempty"`
	Error  *string `js:"error,omitempty"`
}

// Network is the bundle's network checks.
type Network struct {
	DNS   Check `js:"dns"`
	HTTPS Check `js:"https"`
}

// Bundle is DiagnosticsBundle: versions, state, logs and truncated are objects in insertion
// order (string or null values, arrays of lines, counts).
type Bundle struct {
	Schema      int            `js:"schema"`
	GeneratedAt string         `js:"generatedAt"`
	Versions    *js.Object     `js:"versions"`
	State       *js.Object     `js:"state"`
	Logs        *js.Object     `js:"logs"`
	Processes   []ProcessEntry `js:"processes"`
	Disk        Disk           `js:"disk"`
	Network     *Network       `js:"network"`
	Truncated   *js.Object     `js:"truncated"`
}

// DiagnosticsContext is DiagnosticsContext (diagnostics.ts). APIURL nil is null.
type DiagnosticsContext struct {
	Home            string
	Cfg             *Config
	APIURL          *string
	GuardianVersion string
	LastKnownGood   *string
	HTTP            HTTPDoer
	Platform        Platform
	DiagnosticsSeams
}

// TailLines is tailLines(file, n): the last n lines of a file (reading at most its last 512 KB),
// each at most 4000 UTF-16 units (then "…").
func TailLines(file string, n int) []string {
	f, err := os.Open(file)
	if err != nil {
		return []string{}
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return []string{}
	}
	size := st.Size()
	start := size - tailBytes
	if start < 0 {
		start = 0
	}
	buf := make([]byte, size-start)
	if _, err := f.ReadAt(buf, start); err != nil && !errors.Is(err, io.EOF) {
		return []string{}
	}
	lines := regexp.MustCompile(`\r?\n`).Split(js.DecodeUTF8(buf), -1)
	if start > 0 {
		lines = lines[1:] // a partial first line
	}
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	out := make([]string, len(lines))
	for i, l := range lines {
		if js.Len16(l) > maxLine {
			l = js.Slice16(l, 0, maxLine) + "…"
		}
		out[i] = l
	}
	return out
}

func relPath(home, rel string) string {
	return winpath.Join(append([]string{home}, strings.Split(rel, "/")...)...)
}

// readState is readState(home, rel, red): an allow-listed state file, redacted; supervisor.json
// keeps only the names of its env variables, guardian.json loses its userId.
func readState(home, rel string, red func(string) string) any {
	if IsForbidden(rel) {
		return nil
	}
	b, err := os.ReadFile(relPath(home, rel))
	if err != nil {
		return nil
	}
	text := js.Slice16(js.DecodeUTF8(b), 0, maxStateFile)
	rewrite := func(edit func(o *js.Object)) {
		v, err := js.Parse(text)
		if err != nil || v == nil {
			return // keep the text (redacted)
		}
		if o, ok := v.(*js.Object); ok {
			edit(o)
		}
		if s, err := js.StringifyIndent(v, "  "); err == nil {
			text = s
		}
	}
	switch rel {
	case "supervisor.json":
		rewrite(func(c *js.Object) {
			if env, ok := c.Value("env").(*js.Object); ok {
				names := js.NewObject()
				for _, k := range env.Keys() {
					names.Set(k, redactedValue)
				}
				c.Set("env", names)
			}
		})
	case "guardian/guardian.json":
		rewrite(func(c *js.Object) {
			if js.Truthy(c.Value("userId")) {
				c.Set("userId", "<user>")
			}
		})
	}
	return red(text)
}

var (
	roleGuardian   = regexp.MustCompile(`(?i)guardian\.js`)
	roleSupervisor = regexp.MustCompile(`(?i)supervisor(-main)?\.js`)
	roleHost       = regexp.MustCompile(`(?i)host-main\.js|session-host`)
	roleAgent      = regexp.MustCompile(`(?i)cli\.js"?\s+start\b`)
	roleCommand    = regexp.MustCompile(`(?i)cli\.js`)
	exeRe          = regexp.MustCompile(`^\s*"([^"]+)"|^\s*(\S+)`)
	pocketAgentRe  = regexp.MustCompile(`(?i)pocket-agent`)
	driveRe        = regexp.MustCompile(`^[A-Za-z]:`)
)

// role is role(cmd): what a process is.
func role(cmd string) string {
	switch {
	case roleGuardian.MatchString(cmd):
		return "guardian"
	case roleSupervisor.MatchString(cmd):
		return "supervisor"
	case roleHost.MatchString(cmd):
		return "session-host"
	case roleAgent.MatchString(cmd):
		return "agent"
	case roleCommand.MatchString(cmd):
		return "pocket-agent command"
	}
	exe := "unknown"
	if m := exeRe.FindStringSubmatch(cmd); m != nil {
		if m[1] != "" {
			exe = m[1]
		} else if m[2] != "" {
			exe = m[2]
		}
	}
	// path.basename (win32) of the path with backslashes as slashes.
	p := driveRe.ReplaceAllString(strings.ReplaceAll(exe, `\`, "/"), "")
	p = strings.TrimRight(p, "/")
	if i := strings.LastIndex(p, "/"); i >= 0 {
		p = p[i+1:]
	}
	return p
}

func processes(c DiagnosticsContext) []ProcessEntry {
	var rows []ProcRow
	if c.ProcessTable != nil {
		rows = c.ProcessTable()
	} else if c.Platform != nil {
		rows = c.Platform.ProcessTable()
	}
	marks := []string{js.ToLower(c.Home)}
	if c.Cfg != nil && c.Cfg.Prefix != "" {
		marks = append(marks, js.ToLower(names.Packages(c.Cfg.Prefix).PkgDir))
	}
	out := []ProcessEntry{}
	for _, r := range rows {
		cmd := js.ToLower(r.Cmd)
		keep := pocketAgentRe.MatchString(cmd)
		for _, m := range marks {
			keep = keep || (m != "" && strings.Contains(cmd, m))
		}
		if keep && len(out) < 200 {
			out = append(out, ProcessEntry{PID: r.PID, PPID: r.PPID, Name: role(r.Cmd)})
		}
	}
	return out
}

// errCode is a Node error code for what a lookup or connection failed with (ENOTFOUND,
// ECONNREFUSED, ...), "" when there is none.
func errCode(err error) string {
	var dnsErr *net.DNSError
	switch {
	case errors.As(err, &dnsErr) && dnsErr.IsNotFound:
		return "ENOTFOUND"
	case errors.As(err, &dnsErr) && dnsErr.IsTimeout:
		return "ETIMEOUT"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "ECONNREFUSED"
	case errors.Is(err, syscall.ECONNRESET):
		return "ECONNRESET"
	case errors.Is(err, syscall.ETIMEDOUT):
		return "ETIMEDOUT"
	}
	return ""
}

func network(c DiagnosticsContext) *Network {
	if c.APIURL == nil || *c.APIURL == "" {
		return nil
	}
	u, err := url.Parse(*c.APIURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil
	}
	ms := func(t time.Time) *int64 { v := time.Since(t).Milliseconds(); return &v }
	clip := func(s string) *string { s = js.Slice16(s, 0, 100); return &s }
	out := &Network{}
	t := time.Now()
	lookup := c.DNSLookup
	if lookup == nil {
		lookup = func(host string) error {
			_, err := net.DefaultResolver.LookupHost(context.Background(), host)
			return err
		}
	}
	if err := lookup(u.Hostname()); err != nil {
		code := errCode(err)
		if code == "" {
			code = err.Error()
		}
		out.DNS = Check{Ms: ms(t), Error: clip(code)}
	} else {
		out.DNS = Check{OK: true, Ms: ms(t)}
	}
	t = time.Now()
	doer := c.HTTP
	if doer == nil {
		doer = http.DefaultClient
	}
	target, _ := resolve(*c.APIURL, "/health")
	res, err := fetch(doer, http.MethodGet, target, nil, nil, 10*time.Second)
	if err != nil {
		// err.cause?.code ?? err.name: the system error code, else TypeError / TimeoutError.
		code := errCode(err)
		if code == "" {
			code = "TypeError"
			if errors.Is(err, context.DeadlineExceeded) {
				code = "TimeoutError"
			}
		}
		out.HTTPS = Check{Ms: ms(t), Error: clip(code)}
	} else {
		status := res.StatusCode
		out.HTTPS = Check{OK: res.ok(), Status: &status, Ms: ms(t)}
		res.Close()
	}
	return out
}

func bundleSize(b *Bundle) int { return len(js.EncodeUTF8(js.MustStringify(b))) }

func lineBytes(l any) int { return len(js.EncodeUTF8(js.ToString(l))) + 3 }

// CapBundle is capBundle(b, maxBytes): keeps the bundle under the limit, the oldest lines of the
// biggest log first; then (no logs left) the state files, biggest first.
func CapBundle(b *Bundle, maxBytes int) *Bundle {
	over := bundleSize(b) - maxBytes
	for over > 0 {
		biggest, most := "", 0
		for _, name := range b.Logs.Keys() {
			lines, _ := b.Logs.Value(name).([]any)
			n := 0
			for _, l := range lines {
				n += lineBytes(l)
			}
			if len(lines) > 0 && n > most {
				biggest, most = name, n
			}
		}
		if biggest == "" {
			break
		}
		lines, _ := b.Logs.Value(biggest).([]any)
		// Roughly what is over, at least one line, from the start (the oldest).
		drop, freed := 0, 0
		for drop < len(lines) && (freed < over || drop == 0) {
			freed += lineBytes(lines[drop])
			drop++
		}
		b.Logs.Set(biggest, append([]any{}, lines[drop:]...))
		b.Truncated.Set(biggest, js.ToNumber(nullishZero(b.Truncated.Value(biggest)))+float64(drop))
		over = bundleSize(b) - maxBytes
	}
	for bundleSize(b) > maxBytes {
		keys := b.State.Keys()
		length := func(k string) int {
			if s, ok := b.State.Value(k).(string); ok {
				return js.Len16(s)
			}
			return 0
		}
		sort.SliceStable(keys, func(i, j int) bool { return length(keys[i]) > length(keys[j]) })
		if len(keys) == 0 || b.State.Value(keys[0]) == nil {
			break
		}
		b.State.Set(keys[0], nil)
		b.Truncated.Set(keys[0], 1.0)
	}
	return b
}

func nullishZero(v any) any {
	switch v.(type) {
	case nil, js.UndefinedType:
		return 0.0
	}
	return v
}

// nodeArch is os.arch() for Go's GOARCH; nodePlatform os.platform() for GOOS.
func nodeArch() string {
	switch runtime.GOARCH {
	case "amd64":
		return "x64"
	case "386":
		return "ia32"
	}
	return runtime.GOARCH
}

func nodePlatform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

// BuildDiagnostics is buildDiagnostics(ctx): the bundle and its size as JSON (bytes).
func BuildDiagnostics(c DiagnosticsContext) (*Bundle, int) {
	red := func(s string) string { return redact.Redact(s, c.UserNames) }
	logs := js.NewObject()
	list := append([]string{}, DiagnosticLogs...)
	if entries, err := os.ReadDir(filepath.Join(c.Home, "hosts")); err == nil {
		var hosts []string
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".log") {
				hosts = append(hosts, e.Name())
			}
		}
		sort.SliceStable(hosts, func(i, j int) bool { return js.Compare16(hosts[i], hosts[j]) < 0 })
		for _, f := range hosts {
			list = append(list, "hosts/"+f)
		}
	}
	for _, rel := range list {
		if IsForbidden(rel) {
			continue
		}
		file := relPath(c.Home, rel)
		if !exists(file) {
			continue
		}
		lines := []any{}
		for _, l := range TailLines(file, LogLines) {
			lines = append(lines, red(l))
		}
		logs.Set(rel, lines)
	}
	st := js.NewObject()
	for _, rel := range DiagnosticStateFiles {
		st.Set(rel, readState(c.Home, rel, red))
	}
	disk := Disk{}
	if c.Platform != nil {
		if free, total, err := c.Platform.DiskSpace(c.Home); err == nil {
			f, t := int64(jsRound(free/1048576)), int64(jsRound(total/1048576))
			disk = Disk{FreeMb: &f, TotalMb: &t}
		}
	}
	var installed, with any
	if c.Cfg != nil {
		if v, ok := fingerprint.PackageVersion(names.Packages(c.Cfg.Prefix).PkgDir); ok {
			installed = v
		}
		with = c.Cfg.Version
	}
	versions := js.NewObject().Set("guardian", c.GuardianVersion).Set("installed", installed).
		Set("guardianInstalledWith", with).Set("lastKnownGood", nullable(c.LastKnownGood)).
		Set("node", nodeVersion(c)).
		Set("os", nodePlatform()+" "+osRelease(c.Platform)+" "+nodeArch())
	b := &Bundle{
		Schema: 1, GeneratedAt: js.ISOString(time.Now().UnixMilli()), Versions: versions, State: st, Logs: logs,
		Processes: processes(c), Disk: disk, Network: network(c), Truncated: js.NewObject(),
	}
	max := c.MaxBytes
	if max == 0 {
		max = DiagnosticsMaxBytes
	}
	CapBundle(b, max)
	return b, bundleSize(b)
}

// nodeVersion stands for process.version: the TypeScript Guardian runs on guardian.json's
// nodePath, so the Go one reports that node's `--version` (null when it does not answer).
func nodeVersion(c DiagnosticsContext) any {
	if c.Cfg == nil || c.Platform == nil {
		return nil
	}
	r := c.Platform.ExecFile(c.Cfg.NodePath, []string{"--version"}, ExecOptions{Timeout: 10 * time.Second})
	if r.Err != nil {
		return nil
	}
	return js.Trim(r.Stdout)
}

func osRelease(p Platform) string {
	if p == nil {
		return ""
	}
	return p.OSRelease()
}

// DiagnosticsText is diagnosticsText(bundle, userNames): what leaves the PC, the whole bundle
// (JSON with 1-space indent) redacted once more as text.
func DiagnosticsText(b *Bundle, userNames []string) string {
	text, _ := js.StringifyIndent(b, " ")
	return redact.Redact(text, userNames)
}
