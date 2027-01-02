// Package keeper is the service manager behind the Guardian's "task": what the OS uses to keep one
// of Pocket Agent's long-running processes alive (start it at login, start it again when it dies,
// let the user turn it off). It reproduces apps/local-agent/src/keepers/*.ts (branch
// xplat-supervision) byte for byte, so a Go Guardian and the Node runtime/CLI read, replace and
// remove each other's units:
//
//   - systemd: a `systemd --user` unit (Linux);
//   - cron: one marked crontab line every minute (Linux without a user manager);
//   - launchd: a LaunchAgent in the user's gui domain (macOS);
//   - schtasks: the Windows Task Scheduler task (package schtasks), behind the same interface.
//
// The verbs map one to one onto the Windows task's: Install (schtasks /Create), Remove (/Delete),
// RunNow (/Run), End (/End), Status (/Query, with Disabled for the user's own off).
package keeper

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Backend is KeeperBackend (plus "schtasks" for the Windows adapter).
type Backend string

const (
	Systemd  Backend = "systemd"
	Launchd  Backend = "launchd"
	Cron     Backend = "cron"
	Schtasks Backend = "schtasks"
)

// Role is KeeperRole: which process it keeps.
type Role string

const (
	Supervisor Role = "supervisor"
	Guardian   Role = "guardian"
)

// Spec is KeeperSpec.
type Spec struct {
	// Command is the program's absolute path (node, or the Go Guardian).
	Command string
	Args    []string
	// Env is what the kept process gets (PATH, POCKET_AGENT_HOME, POCKET_AGENT_KEEPER ...).
	Env              map[string]string
	Description      string
	WorkingDirectory string
	// LogFile is where launchd sends stdout/stderr ("" for <workingDirectory>/<label>.log).
	LogFile string
}

// Status is KeeperStatus.
type Status struct {
	// Installed: its file (unit, plist, crontab line) is there, or the OS has it loaded.
	Installed bool
	// Status as the OS says it: "active/running", "running", "waiting", "every minute" ...
	Status string
	// Disabled: turned off by the user outside Pocket Agent (systemctl disable/mask, launchctl
	// disable, the crontab line commented out, the Windows task disabled). A choice: never undone
	// by recovery.
	Disabled bool
	// Command is the command line it runs.
	Command string
	// Pid is the kept process when the OS knows it (0 otherwise).
	Pid   int
	Notes []string
}

// Keeper is the Keeper interface of keepers/types.ts.
type Keeper interface {
	Backend() Backend
	// Name is the unit name, launchd label, crontab marker or task name.
	Name() string
	// File is the file it owns (the unit, the plist; "crontab" for cron; "" for a task).
	File() string
	// Render is the exact text Install writes.
	Render(spec Spec) (string, error)
	// IsCurrent: on disk exactly as Render(spec), and enabled.
	IsCurrent(spec Spec) bool
	// Install writes, enables and starts it. explicit: the user asked now (undoes their own off).
	Install(spec Spec, explicit bool) (notes []string, err error)
	// Remove removes it (stopping the kept process, never what that process started).
	Remove() (bool, error)
	// RunNow starts it now, through the OS (outside the caller's process tree).
	RunNow() bool
	// End ends the running instance; the keeper brings it back (stop for good: Remove).
	End()
	Status() Status
}

// Result is what a Runner returns.
type Result struct {
	Code   int
	Stdout string
	Stderr string
}

// Runner is PosixRun: runs a tool with optional stdin.
type Runner func(cmd string, args []string, input string) Result

// RunTimeout is posixRun's limit.
const RunTimeout = 30 * time.Second

// DefaultRunner is posixRun: 30 s (then SIGKILL, code 124 and "<cmd> timed out" appended to
// stderr), 127 when the tool can't start, 1 when it was killed by a signal. systemctl --user and
// launchctl need the user's runtime dir, which a process started by cron or su may lack: on Linux
// XDG_RUNTIME_DIR is filled in from the uid when missing.
func DefaultRunner(cmd string, args []string, input string) Result {
	ctx, cancel := context.WithTimeout(context.Background(), RunTimeout)
	defer cancel()
	c := exec.CommandContext(ctx, cmd, args...)
	env := os.Environ()
	if runtime.GOOS == "linux" && os.Getenv("XDG_RUNTIME_DIR") == "" && os.Getuid() >= 0 {
		env = append(env, "XDG_RUNTIME_DIR=/run/user/"+strconv.Itoa(os.Getuid()))
	}
	c.Env = env
	c.Stdin = strings.NewReader(input)
	var out, errb bytes.Buffer
	c.Stdout, c.Stderr = &out, &errb
	err := c.Run()
	r := Result{Stdout: out.String(), Stderr: errb.String()}
	switch {
	case err == nil:
	case ctx.Err() != nil:
		r.Code = 124
		r.Stderr += "\n" + cmd + " timed out"
	default:
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			r.Code = ee.ExitCode()
			if r.Code < 0 {
				r.Code = 1 // killed by a signal: Node's `code ?? 1`
			}
		} else {
			r.Code = 127
			r.Stderr += err.Error()
		}
	}
	return r
}

var baseNames = map[Backend]map[Role]string{
	Systemd: {Supervisor: "pocket-agent-supervisor", Guardian: "pocket-agent-guardian"},
	Launchd: {Supervisor: "com.mrcodium.pocket-agent.supervisor", Guardian: "com.mrcodium.pocket-agent.guardian"},
	Cron:    {Supervisor: "pocket-agent-supervisor", Guardian: "pocket-agent-guardian"},
}

// CanonicalHome is instance-lock.ts canonicalHome on POSIX: the real path of the resolved home
// (symlinks followed, never case-folded), or the resolved path when it does not exist yet.
func CanonicalHome(home string) string {
	abs, err := filepath.Abs(home)
	if err != nil {
		abs = filepath.Clean(home)
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		if r, err := filepath.Abs(real); err == nil {
			return r
		}
	}
	return abs
}

// Name is keeperName: the plain name for the default home; any other gets "-<8 hex>" ("." for
// launchd) of sha256(canonical home), so a test home never touches the real one. systemd names end
// in ".service".
func Name(b Backend, role Role, home, defaultHome string) string {
	base := baseNames[b][role]
	a := CanonicalHome(home)
	name := base
	if a != CanonicalHome(defaultHome) {
		sum := sha256.Sum256([]byte(a))
		sep := "-"
		if b == Launchd {
			sep = "."
		}
		name = base + sep + hex.EncodeToString(sum[:])[:8]
	}
	if b == Systemd {
		return name + ".service"
	}
	return name
}

// Probes are the checks PosixBackend makes (nil: the real ones).
type Probes struct {
	Systemd func() bool
	Crontab func() bool
}

// PosixBackend is posixKeeperBackend: Linux has a systemd user manager, else cron, else none
// (""); macOS has launchd; POCKET_AGENT_SUPERVISION=systemd|cron|none picks one by hand (only
// "none" applies on macOS).
func PosixBackend(goos string, getenv func(string) string, p Probes) Backend {
	forced := getenv("POCKET_AGENT_SUPERVISION")
	if forced == "none" {
		return ""
	}
	if goos == "darwin" {
		return Launchd
	}
	if goos != "linux" {
		return ""
	}
	if forced == "systemd" || forced == "cron" {
		return Backend(forced)
	}
	sys := p.Systemd
	if sys == nil {
		sys = func() bool { return SystemdUserAvailable(getenv) }
	}
	if sys() {
		return Systemd
	}
	cr := p.Crontab
	if cr == nil {
		cr = func() bool { return CrontabAvailable(getenv) }
	}
	if cr() {
		return Cron
	}
	return ""
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// CrontabAvailable is crontabAvailable: `crontab` in PATH, /usr/bin, /bin or /usr/local/bin.
func CrontabAvailable(getenv func(string) string) bool {
	dirs := append(strings.Split(getenv("PATH"), ":"), "/usr/bin", "/bin", "/usr/local/bin")
	for _, d := range dirs {
		if d != "" && exists(filepath.Join(d, "crontab")) {
			return true
		}
	}
	return false
}

// SystemdUserAvailable is systemdUserAvailable: systemd is PID 1 (/run/systemd/system) and this
// user's manager answers ($XDG_RUNTIME_DIR, else /run/user/<uid>, has systemd/ or bus).
func SystemdUserAvailable(getenv func(string) string) bool {
	if !exists("/run/systemd/system") {
		return false
	}
	uid := os.Getuid()
	if uid < 0 {
		return false
	}
	rt := getenv("XDG_RUNTIME_DIR")
	if rt == "" {
		rt = "/run/user/" + strconv.Itoa(uid)
	}
	return exists(filepath.Join(rt, "systemd")) || exists(filepath.Join(rt, "bus"))
}

// New is keeperFor: the keeper for a backend and role (nil run: DefaultRunner).
func New(b Backend, role Role, home, defaultHome string, run Runner) (Keeper, error) {
	name := Name(b, role, home, defaultHome)
	switch b {
	case Systemd:
		return NewSystemd(name, run, "", ""), nil
	case Launchd:
		return NewLaunchd(name, run, "", -1), nil
	case Cron:
		return NewCron(name, run, nil), nil
	}
	return nil, fmt.Errorf("keeper: no backend %q", b)
}

// assertPrintable throws on characters no keeper file can carry safely (a newline ends the line).
func assertPrintable(values ...[]string) error {
	for _, vs := range values {
		for _, v := range vs {
			if strings.ContainsAny(v, "\x00\r\n") {
				q, _ := jsonString(v)
				return fmt.Errorf("A path or value contains a line break: %s", q)
			}
		}
	}
	return nil
}

func jsonString(s string) (string, error) {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u%04x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String(), nil
}

func envValues(env map[string]string) []string {
	out := make([]string, 0, len(env))
	for _, v := range env {
		out = append(out, v)
	}
	return out
}

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// sortedEnvKeys is Object.entries(env).sort(([a], [b]) => a.localeCompare(b)): ICU root collation,
// which for variable names ([A-Za-z0-9_]) puts "_" before digits before letters, letters
// case-insensitively first, then lowercase before uppercase. Not byte order ("A_B" < "AB").
func sortedEnvKeys(env map[string]string) []string {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.SliceStable(keys, func(i, j int) bool { return localeCompare(keys[i], keys[j]) < 0 })
	return keys
}

func primary(r rune) int {
	switch {
	case r == '_':
		return 1
	case r >= '0' && r <= '9':
		return 10 + int(r-'0')
	case r >= 'a' && r <= 'z':
		return 100 + int(r-'a')
	case r >= 'A' && r <= 'Z':
		return 100 + int(r-'A')
	}
	return 1000 + int(r) // outside variable names: code point order (never reached: names are checked)
}

func localeCompare(a, b string) int {
	ra, rb := []rune(a), []rune(b)
	for i := 0; i < len(ra) && i < len(rb); i++ {
		if pa, pb := primary(ra[i]), primary(rb[i]); pa != pb {
			if pa < pb {
				return -1
			}
			return 1
		}
	}
	if len(ra) != len(rb) {
		if len(ra) < len(rb) {
			return -1
		}
		return 1
	}
	for i := range ra { // tertiary: lowercase before uppercase
		ua, ub := ra[i] >= 'A' && ra[i] <= 'Z', rb[i] >= 'A' && rb[i] <= 'Z'
		if ua != ub {
			if ub {
				return -1
			}
			return 1
		}
	}
	return 0
}

// jsS is JavaScript's \s as a regexp class body.
const jsS = `\t\n\x0b\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

func jsSpace(r rune) bool {
	switch r {
	case 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

func jsTrimEnd(s string) string { return strings.TrimRightFunc(s, jsSpace) }

func jsTrim(s string) string { return strings.TrimFunc(s, jsSpace) }

// writeFileAtomic is writeFileSync(`${file}.tmp`, text, {mode: 0o644}); renameSync(...).
func writeFileAtomic(file, text string) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o777); err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", []byte(text), 0o644); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

func readText(file string) (string, bool) {
	b, err := os.ReadFile(file)
	if err != nil {
		return "", false
	}
	return string(b), true
}

func homeDir() string {
	if h, err := os.UserHomeDir(); err == nil {
		return h
	}
	return "/"
}
