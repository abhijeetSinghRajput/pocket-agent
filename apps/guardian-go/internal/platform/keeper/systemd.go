package keeper

import (
	"fmt"
	"os"
	"os/user"
	"path"
	"regexp"
	"strconv"
	"strings"
)

// systemdMark is the first line of every unit Pocket Agent writes.
const systemdMark = "# Written by Pocket Agent. Remove it with: pocket-agent autostart disable"

var systemdPlain = regexp.MustCompile(`^[A-Za-z0-9_@%+=:,./-]+$`)

// SystemdQuote is systemdQuote: one ExecStart word, plain when safe, else double-quoted with
// C-style escapes; % is doubled and $ doubled (no specifier or variable expansion).
func SystemdQuote(word string) string {
	esc := strings.ReplaceAll(strings.ReplaceAll(word, "%", "%%"), "$", "$$")
	if systemdPlain.MatchString(esc) {
		return esc
	}
	return `"` + strings.ReplaceAll(strings.ReplaceAll(esc, `\`, `\\`), `"`, `\"`) + `"`
}

// SystemdEnv is systemdEnv: an Environment= assignment, quoted, % doubled, \ and " escaped.
func SystemdEnv(key, value string) (string, error) {
	if !envName.MatchString(key) {
		return "", fmt.Errorf("Bad variable name: %s", key)
	}
	v := key + "=" + value
	v = strings.ReplaceAll(v, "%", "%%")
	v = strings.ReplaceAll(v, `\`, `\\`)
	v = strings.ReplaceAll(v, `"`, `\"`)
	return `Environment="` + v + `"`, nil
}

// RenderUnit is renderUnit: Restart=always with no start limit (systemd's default gives up after
// 5 starts in 10 s), KillMode=process (stopping the unit ends only the kept process, never what it
// started), WantedBy=default.target.
func RenderUnit(spec Spec) (string, error) {
	if err := assertPrintable([]string{spec.Command}, spec.Args, []string{spec.WorkingDirectory, spec.Description}, envValues(spec.Env)); err != nil {
		return "", err
	}
	if !path.IsAbs(spec.Command) {
		return "", fmt.Errorf("systemd needs an absolute program path: %s", spec.Command)
	}
	var env []string
	for _, k := range sortedEnvKeys(spec.Env) {
		e, err := SystemdEnv(k, spec.Env[k])
		if err != nil {
			return "", err
		}
		env = append(env, e)
	}
	words := make([]string, 0, 1+len(spec.Args))
	for _, w := range append([]string{spec.Command}, spec.Args...) {
		words = append(words, SystemdQuote(w))
	}
	lines := []string{
		systemdMark,
		"[Unit]",
		"Description=" + strings.ReplaceAll(spec.Description, "%", "%%"),
		"StartLimitIntervalSec=0",
		"",
		"[Service]",
		"Type=simple",
		"ExecStart=" + strings.Join(words, " "),
		"WorkingDirectory=" + SystemdQuote(spec.WorkingDirectory),
	}
	lines = append(lines, env...)
	lines = append(lines,
		"Restart=always",
		"RestartSec=5",
		"KillMode=process",
		"KillSignal=SIGTERM",
		"TimeoutStopSec=30",
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	)
	return strings.Join(lines, "\n"), nil
}

// UserUnitDir is userUnitDir: $XDG_CONFIG_HOME/systemd/user, else ~/.config/systemd/user.
func UserUnitDir(getenv func(string) string, home string) string {
	base := getenv("XDG_CONFIG_HOME")
	if base == "" {
		base = path.Join(home, ".config")
	}
	return path.Join(base, "systemd", "user")
}

// SystemdService is SystemdUserService.
type SystemdService struct {
	name string
	file string
	user string
	run  Runner
	// Linger: whether Install asks loginctl for linger (Node always does; tests turn it off).
	Linger bool
}

// NewSystemd is new SystemdUserService(name, run, unitDir, user). "" for unitDir and user: the
// user's unit folder and login name.
func NewSystemd(name string, run Runner, unitDir, userName string) *SystemdService {
	if run == nil {
		run = DefaultRunner
	}
	if unitDir == "" {
		unitDir = UserUnitDir(os.Getenv, homeDir())
	}
	if userName == "" {
		userName = currentUser()
	}
	return &SystemdService{name: name, file: path.Join(unitDir, name), user: userName, run: run, Linger: true}
}

func currentUser() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return os.Getenv("USER")
}

func (s *SystemdService) Backend() Backend { return Systemd }
func (s *SystemdService) Name() string     { return s.name }
func (s *SystemdService) File() string     { return s.file }

// Render is RenderUnit.
func (s *SystemdService) Render(spec Spec) (string, error) { return RenderUnit(spec) }

func (s *SystemdService) ctl(args ...string) Result {
	return s.run("systemctl", append([]string{"--user"}, args...), "")
}

func (s *SystemdService) onDisk() (string, bool) { return readText(s.file) }

// show is `systemctl --user show -p LoadState,ActiveState,SubState,UnitFileState,MainPID,
// NeedDaemonReload <name>`, as a map (empty when systemctl failed: no user bus).
func (s *SystemdService) show() map[string]string {
	r := s.ctl("show", "-p", "LoadState,ActiveState,SubState,UnitFileState,MainPID,NeedDaemonReload", s.name)
	out := map[string]string{}
	if r.Code != 0 {
		return out
	}
	for _, line := range strings.Split(r.Stdout, "\n") {
		if i := strings.Index(line, "="); i > 0 {
			out[line[:i]] = jsTrim(line[i+1:])
		}
	}
	return out
}

// IsCurrent is isCurrent: the file is exactly Render(spec) and the unit is loaded and enabled.
func (s *SystemdService) IsCurrent(spec Spec) bool {
	want, err := s.Render(spec)
	text, ok := s.onDisk()
	if err != nil || !ok || text != want {
		return false
	}
	st := s.show()
	return st["UnitFileState"] == "enabled" && st["LoadState"] == "loaded"
}

// Install is install: refuses the user's own mask unless explicit (then unmasks); writes the unit
// atomically; daemon-reload (an error if refused), enable (an error if refused), reset-failed,
// start (a note if refused), then linger (a note).
func (s *SystemdService) Install(spec Spec, explicit bool) ([]string, error) {
	text, err := s.Render(spec)
	if err != nil {
		return nil, err
	}
	notes := []string{}
	masked := s.isMaskLink()
	if masked && !explicit {
		return nil, fmt.Errorf("%s is masked (turned off by you).", s.name)
	}
	if masked {
		s.ctl("unmask", s.name)
	}
	if err := writeFileAtomic(s.file, text); err != nil {
		return nil, err
	}
	if r := s.ctl("daemon-reload"); r.Code != 0 {
		return nil, fmt.Errorf("systemd refused the unit: %s", firstOfOr(r))
	}
	if r := s.ctl("enable", s.name); r.Code != 0 {
		return nil, fmt.Errorf("Could not enable %s: %s", s.name, firstOfOr(r))
	}
	s.ctl("reset-failed", s.name)
	if r := s.ctl("start", s.name); r.Code != 0 {
		notes = append(notes, "systemd did not start it yet: "+firstOfOr(r))
	}
	if s.Linger {
		if n := s.EnsureLinger(); n != "" {
			notes = append(notes, n)
		}
	}
	return notes, nil
}

// firstOfOr is (stderr || stdout).trim(): stderr when not empty (before trimming), else stdout.
func firstOfOr(r Result) string {
	if r.Stderr != "" {
		return jsTrim(r.Stderr)
	}
	return jsTrim(r.Stdout)
}

// EnsureLinger is ensureLinger: "" when linger is already on, else a note (turned on, or why not). Never
// turned off again: linger is shared with anything else the user runs.
func (s *SystemdService) EnsureLinger() string {
	q := s.run("loginctl", []string{"show-user", s.user, "-p", "Linger", "--value"}, "")
	if q.Code == 0 && jsTrim(q.Stdout) == "yes" {
		return ""
	}
	r := s.run("loginctl", []string{"enable-linger", s.user}, "")
	if r.Code == 0 {
		return "Linger turned on: Pocket Agent also runs after you log out and from boot."
	}
	why := firstOfOr(r)
	if why == "" {
		why = "refused"
	}
	return "Linger is off (" + why + "): Pocket Agent runs only while you are logged in. To change that: sudo loginctl enable-linger " + s.user
}

// isMaskLink: the user's own mask is a symlink to /dev/null at our path.
func (s *SystemdService) isMaskLink() bool {
	fi, err := os.Lstat(s.file)
	if err != nil || fi.Mode()&os.ModeSymlink == 0 {
		return false
	}
	target, _ := os.Readlink(s.file)
	if !path.IsAbs(target) {
		target = path.Join(path.Dir(s.file), target)
	}
	return path.Clean(target) == "/dev/null"
}

// Remove is remove: false when neither the file nor a loaded unit is there; else disable --now
// (KillMode=process: only the kept process stops), the file removed (never the user's mask),
// daemon-reload, reset-failed.
func (s *SystemdService) Remove() (bool, error) {
	st := s.show()
	_, onDisk := s.onDisk()
	ls, known := st["LoadState"]
	if !onDisk && !(known && ls != "not-found") {
		return false, nil
	}
	s.ctl("disable", "--now", s.name)
	if !s.isMaskLink() {
		_ = os.Remove(s.file)
	}
	s.ctl("daemon-reload")
	s.ctl("reset-failed", s.name)
	return true, nil
}

// RunNow is `systemctl --user start`.
func (s *SystemdService) RunNow() bool { return s.ctl("start", s.name).Code == 0 }

// End is `systemctl --user kill --signal=SIGTERM --kill-whom=main` (Restart=always brings it back).
func (s *SystemdService) End() { s.ctl("kill", "--signal=SIGTERM", "--kill-whom=main", s.name) }

var execStartLine = regexp.MustCompile(`(?m)^ExecStart=([^\r\n\x{2028}\x{2029}]*)`)

// Status is status: installed when the manager knows the unit or the file is there; disabled
// for LoadState=masked, UnitFileState disabled/masked/masked-runtime, or a mask link.
func (s *SystemdService) Status() Status {
	st := s.show()
	text, onDisk := s.onDisk()
	ls, known := st["LoadState"]
	installed := onDisk
	if known {
		installed = ls != "not-found" || onDisk
	}
	if !installed {
		return Status{}
	}
	ufs := st["UnitFileState"]
	out := Status{Installed: true}
	out.Disabled = ls == "masked" || ufs == "disabled" || ufs == "masked" || ufs == "masked-runtime" || s.isMaskLink()
	if known {
		out.Status = st["ActiveState"] + "/" + st["SubState"]
	} else {
		out.Status = "unknown (no systemd user bus)"
	}
	if onDisk {
		if m := execStartLine.FindStringSubmatch(text); m != nil {
			out.Command = m[1]
		}
	}
	if pid, err := strconv.Atoi(st["MainPID"]); err == nil && pid > 0 {
		out.Pid = pid
	}
	return out
}
