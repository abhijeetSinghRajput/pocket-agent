package keeper

import (
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

type call struct {
	cmd   string
	args  []string
	input string
}

type fake struct {
	calls  []call
	answer func(cmd string, args []string, input string) Result
}

func (f *fake) run(cmd string, args []string, input string) Result {
	f.calls = append(f.calls, call{cmd, append([]string(nil), args...), input})
	if f.answer == nil {
		return Result{}
	}
	return f.answer(cmd, args, input)
}

func (f *fake) lines() []string {
	out := []string{}
	for _, c := range f.calls {
		out = append(out, strings.Join(append([]string{c.cmd}, c.args...), " "))
	}
	return out
}

func has(lines []string, want string) bool {
	for _, l := range lines {
		if l == want {
			return true
		}
	}
	return false
}

var spec = Spec{
	Command:          "/home/u/.nvm/versions/node/v24.7.0/bin/node",
	Args:             []string{"/home/u/.config/pocket-agent/supervisor/supervisor.js", "--home", "/home/u/.config/pocket-agent"},
	Env:              map[string]string{"PATH": "/home/u/.nvm/versions/node/v24.7.0/bin:/usr/bin:/bin", "POCKET_AGENT_KEEPER": "systemd"},
	Description:      "Pocket Agent supervisor: keeps Pocket Agent running",
	WorkingDirectory: "/home/u/.config/pocket-agent",
}

func TestPosixBackend(t *testing.T) {
	yes := func() bool { return true }
	no := func() bool { return false }
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	cases := []struct {
		goos string
		env  map[string]string
		p    Probes
		want Backend
	}{
		{"linux", nil, Probes{yes, yes}, Systemd},
		{"linux", nil, Probes{no, yes}, Cron},
		{"linux", nil, Probes{no, no}, ""},
		{"linux", map[string]string{"POCKET_AGENT_SUPERVISION": "cron"}, Probes{yes, yes}, Cron},
		{"linux", map[string]string{"POCKET_AGENT_SUPERVISION": "none"}, Probes{yes, yes}, ""},
		{"darwin", nil, Probes{}, Launchd},
		{"darwin", map[string]string{"POCKET_AGENT_SUPERVISION": "none"}, Probes{}, ""},
		{"freebsd", nil, Probes{}, ""},
	}
	for _, c := range cases {
		if got := PosixBackend(c.goos, env(c.env), c.p); got != c.want {
			t.Errorf("%s %v: %q, want %q", c.goos, c.env, got, c.want)
		}
	}
}

func TestNames(t *testing.T) {
	real := "/home/u/.config/pocket-agent"
	if runtime.GOOS == "windows" {
		t.Skip("POSIX paths")
	}
	if n := Name(Systemd, Supervisor, real, real); n != "pocket-agent-supervisor.service" {
		t.Error(n)
	}
	if n := Name(Systemd, Guardian, real, real); n != "pocket-agent-guardian.service" {
		t.Error(n)
	}
	if n := Name(Launchd, Supervisor, real, real); n != "com.mrcodium.pocket-agent.supervisor" {
		t.Error(n)
	}
	if n := Name(Cron, Supervisor, real, real); n != "pocket-agent-supervisor" {
		t.Error(n)
	}
	if !regexp.MustCompile(`^pocket-agent-supervisor-[0-9a-f]{8}\.service$`).MatchString(Name(Systemd, Supervisor, "/tmp/nonexistent-t", real)) {
		t.Error("hashed systemd name")
	}
	if !regexp.MustCompile(`^com\.mrcodium\.pocket-agent\.supervisor\.[0-9a-f]{8}$`).MatchString(Name(Launchd, Supervisor, "/tmp/nonexistent-t", real)) {
		t.Error("hashed launchd name")
	}
	if Name(Systemd, Supervisor, "/tmp/nonexistent-T", real) == Name(Systemd, Supervisor, "/tmp/nonexistent-t", real) {
		t.Error("case folded")
	}
}

func TestLocaleCompareOrder(t *testing.T) {
	env := map[string]string{"PATH": "", "POCKET_AGENT_HOME": "", "AB": "", "A_B": "", "A1": "", "a": "", "A": "", "Path": "", "_X": "", "Z9": ""}
	got := sortedEnvKeys(env)
	// ICU root collation: "_" < digits < letters; case-insensitive first, then lowercase first.
	want := []string{"_X", "a", "A", "A_B", "A1", "AB", "Path", "PATH", "POCKET_AGENT_HOME", "Z9"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("order %v, want %v", got, want)
	}
}

func TestRenderUnit(t *testing.T) {
	unit, err := RenderUnit(spec)
	if err != nil {
		t.Fatal(err)
	}
	for _, re := range []string{`(?m)^\[Unit\]$`, `(?m)^StartLimitIntervalSec=0$`, `(?m)^Restart=always$`, `(?m)^RestartSec=5$`, `(?m)^KillMode=process$`, `(?m)^WantedBy=default\.target$`} {
		if !regexp.MustCompile(re).MatchString(unit) {
			t.Errorf("unit lacks %s", re)
		}
	}
	if !strings.Contains(unit, "ExecStart="+spec.Command+" "+strings.Join(spec.Args, " ")) || !strings.Contains(unit, `Environment="POCKET_AGENT_KEEPER=systemd"`) {
		t.Error(unit)
	}
	if !strings.HasPrefix(unit, systemdMark+"\n[Unit]\n") || !strings.HasSuffix(unit, "WantedBy=default.target\n") {
		t.Error("frame")
	}
	quotes := map[string]string{"/a b/c": `"/a b/c"`, "/a/100%": "/a/100%%", "/a/$HOME": `"/a/$$HOME"`, `/a/"q"`: `"/a/\"q\""`, "": `""`}
	for in, want := range quotes {
		if got := SystemdQuote(in); got != want {
			t.Errorf("SystemdQuote(%q) = %q, want %q", in, got, want)
		}
	}
	if e, _ := SystemdEnv("PATH", "/a b:/c%"); e != `Environment="PATH=/a b:/c%%"` {
		t.Error(e)
	}
	if _, err := SystemdEnv("BAD-NAME", "x"); err == nil {
		t.Error("bad name accepted")
	}
	bad := spec
	bad.Args = []string{"a\nExecStartPre=/bin/evil"}
	if _, err := RenderUnit(bad); err == nil || !strings.Contains(err.Error(), "line break") {
		t.Error("line break accepted", err)
	}
	bad = spec
	bad.Command = "node"
	if _, err := RenderUnit(bad); err == nil || !strings.Contains(err.Error(), "absolute") {
		t.Error("relative program accepted")
	}
}

func TestSystemdInstallStatusRemove(t *testing.T) {
	dir := t.TempDir()
	show := "LoadState=loaded\nUnitFileState=enabled\n"
	f := &fake{answer: func(cmd string, args []string, _ string) Result {
		if cmd == "loginctl" && args[0] == "show-user" {
			return Result{Stdout: "no\n"}
		}
		if cmd == "loginctl" && args[0] == "enable-linger" {
			return Result{Code: 1, Stderr: "Access denied"}
		}
		if len(args) > 1 && args[1] == "show" {
			return Result{Stdout: show}
		}
		return Result{}
	}}
	s := NewSystemd("pocket-agent-supervisor.service", f.run, dir, "u")
	notes, err := s.Install(spec, false)
	if err != nil {
		t.Fatal(err)
	}
	want, _ := RenderUnit(spec)
	if b, _ := os.ReadFile(filepath.Join(dir, "pocket-agent-supervisor.service")); string(b) != want {
		t.Error("file differs from the render")
	}
	if !reflect.DeepEqual(f.lines(), []string{
		"systemctl --user daemon-reload",
		"systemctl --user enable pocket-agent-supervisor.service",
		"systemctl --user reset-failed pocket-agent-supervisor.service",
		"systemctl --user start pocket-agent-supervisor.service",
		"loginctl show-user u -p Linger --value",
		"loginctl enable-linger u",
	}) {
		t.Errorf("calls %q", f.lines())
	}
	if !regexp.MustCompile(`Linger is off.*only while you are logged in`).MatchString(strings.Join(notes, " ")) {
		t.Errorf("notes %q", notes)
	}
	if !s.IsCurrent(spec) {
		t.Error("not current")
	}
	other := spec
	other.Args = []string{"/other.js"}
	if s.IsCurrent(other) {
		t.Error("other spec current")
	}

	show = "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=42\n"
	if st := s.Status(); !st.Installed || st.Status != "active/running" || st.Pid != 42 || st.Disabled || !strings.HasPrefix(st.Command, spec.Command) {
		t.Errorf("status %+v", st)
	}
	show = "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=disabled\nMainPID=42\n"
	if st := s.Status(); !st.Disabled {
		t.Error("disabled not seen")
	}
	show = "LoadState=masked\nActiveState=inactive\nSubState=dead\nUnitFileState=masked\nMainPID=0\n"
	if st := s.Status(); !st.Disabled {
		t.Error("masked not seen")
	}
	f.calls = nil
	show = "LoadState=loaded\n"
	if ok, _ := s.Remove(); !ok {
		t.Error("remove false")
	}
	if _, err := os.Stat(s.File()); !os.IsNotExist(err) {
		t.Error("file left")
	}
	if !has(f.lines(), "systemctl --user disable --now pocket-agent-supervisor.service") || !has(f.lines(), "systemctl --user daemon-reload") {
		t.Errorf("remove calls %q", f.lines())
	}
	show = "LoadState=not-found\n"
	if ok, _ := s.Remove(); ok {
		t.Error("second remove true")
	}
	show = "LoadState=not-found\nActiveState=inactive\nSubState=dead\nUnitFileState=\nMainPID=0\n"
	if st := s.Status(); st.Installed {
		t.Error("missing unit installed")
	}
	f.calls = nil
	s.RunNow()
	s.End()
	if !reflect.DeepEqual(f.lines(), []string{"systemctl --user start pocket-agent-supervisor.service", "systemctl --user kill --signal=SIGTERM --kill-whom=main pocket-agent-supervisor.service"}) {
		t.Errorf("run/end %q", f.lines())
	}
}

func TestSystemdMaskNeedsExplicit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlinks")
	}
	dir := t.TempDir()
	f := &fake{answer: func(_ string, args []string, _ string) Result {
		if len(args) > 1 && args[1] == "show" {
			return Result{Stdout: "LoadState=masked\n"}
		}
		return Result{}
	}}
	s := NewSystemd("pocket-agent-supervisor.service", f.run, dir, "u")
	s.Linger = false
	if err := os.Symlink("/dev/null", s.File()); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Install(spec, false); err == nil || !strings.Contains(err.Error(), "masked") {
		t.Fatal("mask not respected", err)
	}
	if len(f.calls) != 0 {
		t.Error("calls made")
	}
	if !s.Status().Disabled {
		t.Error("mask link not disabled")
	}
	f.calls = nil
	_, _ = s.Install(spec, true)
	if f.lines()[0] != "systemctl --user unmask pocket-agent-supervisor.service" {
		t.Error(f.lines())
	}
}

const label = "com.mrcodium.pocket-agent.supervisor"

var mac = Spec{
	Command:          "/opt/homebrew/bin/node",
	Args:             []string{"/Users/me/Library/Application Support/PocketAgent/supervisor/supervisor.js", "--home", "/Users/me/Library/Application Support/PocketAgent"},
	Env:              map[string]string{"PATH": "/opt/homebrew/bin:/usr/bin:/bin", "POCKET_AGENT_KEEPER": "launchd", "ODD": `a&b<c>"d"`},
	Description:      "x",
	WorkingDirectory: "/Users/me/Library/Application Support/PocketAgent",
	LogFile:          "/Users/me/Library/Application Support/PocketAgent/supervisor.keeper.log",
}

func TestRenderPlist(t *testing.T) {
	p, err := RenderPlist(label, mac)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"<key>Label</key><string>" + label + "</string>",
		"<key>KeepAlive</key><true/>",
		"<key>RunAtLoad</key><true/>",
		"<key>ThrottleInterval</key><integer>10</integer>",
		"<key>ProcessType</key><string>Background</string>",
		"<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>",
		"<string>a&amp;b&lt;c&gt;&quot;d&quot;</string>",
		"<key>StandardErrorPath</key><string>" + mac.LogFile + "</string>",
	} {
		if !strings.Contains(p, want) {
			t.Errorf("plist lacks %s", want)
		}
	}
	if strings.Contains(p, "SuccessfulExit") {
		t.Error("dict KeepAlive")
	}
	if !reflect.DeepEqual(PlistArguments(p), append([]string{mac.Command}, mac.Args...)) {
		t.Error(PlistArguments(p))
	}
	bad := mac
	bad.Command = "node"
	if _, err := RenderPlist(label, bad); err == nil {
		t.Error("relative accepted")
	}
	c := NewLaunchctlArgs(501, label, "/Users/me/Library/LaunchAgents/x.plist")
	if !reflect.DeepEqual(c.Bootstrap, []string{"bootstrap", "gui/501", "/Users/me/Library/LaunchAgents/x.plist"}) ||
		!reflect.DeepEqual(c.Kill, []string{"kill", "SIGTERM", "gui/501/" + label}) ||
		!reflect.DeepEqual(c.PrintDisabled, []string{"print-disabled", "gui/501"}) {
		t.Errorf("%+v", c)
	}
	if !LabelDisabled("disabled services = {\n\t\""+label+"\" => disabled\n}", label) ||
		!LabelDisabled("\t\""+label+"\" => true\n", label) ||
		LabelDisabled("\t\""+label+"\" => enabled\n", label) ||
		LabelDisabled("\t\""+label+".abcd1234\" => disabled\n", label) {
		t.Error("LabelDisabled")
	}
}

func TestLaunchAgent(t *testing.T) {
	dir := t.TempDir()
	loaded, disabled := true, false
	f := &fake{answer: func(_ string, args []string, _ string) Result {
		switch args[0] {
		case "print":
			if loaded {
				return Result{Stdout: "state = running\npid = 77\n"}
			}
			return Result{Code: 113}
		case "print-disabled":
			v := "enabled"
			if disabled {
				v = "disabled"
			}
			return Result{Stdout: `"` + label + `" => ` + v}
		case "bootout":
			loaded = false
		case "bootstrap":
			loaded = true
		}
		return Result{}
	}}
	a := NewLaunchd(label, f.run, dir, 501)
	if _, err := a.Install(mac, false); err != nil {
		t.Fatal(err)
	}
	want, _ := RenderPlist(label, mac)
	if b, _ := os.ReadFile(a.File()); string(b) != want {
		t.Error("plist differs")
	}
	var acts []string
	for _, l := range f.lines() {
		if !strings.Contains(l, "print") {
			acts = append(acts, l)
		}
	}
	if !reflect.DeepEqual(acts, []string{"launchctl bootout gui/501/" + label, "launchctl bootstrap gui/501 " + a.File()}) {
		t.Errorf("%q", acts)
	}
	if !a.IsCurrent(mac) {
		t.Error("not current")
	}
	if st := a.Status(); !st.Installed || st.Status != "running" || st.Pid != 77 {
		t.Errorf("%+v", st)
	}
	disabled = true
	if !a.Status().Disabled || a.IsCurrent(mac) {
		t.Error("disabled")
	}
	if _, err := a.Install(mac, false); err == nil || !strings.Contains(err.Error(), "disabled") {
		t.Error("disable not respected")
	}
	f.calls = nil
	_, _ = a.Install(mac, true)
	if !has(f.lines(), "launchctl enable gui/501/"+label) {
		t.Error(f.lines())
	}

	// runNow / remove
	dir2 := t.TempDir()
	loaded, disabled = false, false
	f.calls = nil
	b := NewLaunchd(label, f.run, dir2, 501)
	if b.RunNow() {
		t.Error("runNow with nothing written")
	}
	os.WriteFile(b.File(), []byte(want), 0o644)
	if !b.RunNow() || !has(f.lines(), "launchctl bootstrap gui/501 "+b.File()) {
		t.Error("bootstrap")
	}
	b.RunNow()
	if !has(f.lines(), "launchctl kickstart gui/501/"+label) {
		t.Error("kickstart")
	}
	if ok, _ := b.Remove(); !ok {
		t.Error("remove")
	}
	if ok, _ := b.Remove(); ok {
		t.Error("second remove")
	}
}

func TestCron(t *testing.T) {
	marker := "pocket-agent-supervisor"
	odd := spec
	odd.Env = map[string]string{"PATH": spec.Env["PATH"], "POCKET_AGENT_KEEPER": "systemd", "ODD": "it's 100%"}
	line, err := RenderCronLine(marker, odd)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(line, "* * * * * cd /home/u/.config/pocket-agent && exec env ") || !strings.HasSuffix(line, " >/dev/null 2>&1 # "+marker) {
		t.Error(line)
	}
	if !strings.Contains(line, `'ODD=it'\''s 100\%'`) || !strings.Contains(CronCommand(line, marker), `'ODD=it'\''s 100%'`) {
		t.Error(line)
	}
	if ShQuote("/a b") != "'/a b'" {
		t.Error("ShQuote")
	}

	crontab := "MAILTO=me\n0 3 * * * /usr/bin/backup\n"
	var spawned []string
	f := &fake{answer: func(_ string, args []string, input string) Result {
		if args[0] == "-l" {
			if crontab == "" {
				return Result{Code: 1, Stderr: "no crontab for u"}
			}
			return Result{Stdout: crontab}
		}
		if args[0] == "-" {
			crontab = input
		}
		return Result{}
	}}
	c := NewCron(marker, f.run, func() bool { return true })
	c.Spawn = func(cmd string) bool { spawned = append(spawned, cmd); return true }
	if _, err := c.Install(spec, false); err != nil {
		t.Fatal(err)
	}
	l, _ := RenderCronLine(marker, spec)
	if crontab != "MAILTO=me\n0 3 * * * /usr/bin/backup\n"+l+"\n" {
		t.Errorf("crontab %q", crontab)
	}
	if len(spawned) != 1 || spawned[0] != CronCommand(l, marker) {
		t.Errorf("runNow %q", spawned)
	}
	if !c.IsCurrent(spec) {
		t.Error("not current")
	}
	c.Install(spec, false)
	if strings.Count(crontab, "# "+marker) != 1 {
		t.Error("two lines")
	}
	if st := c.Status(); !st.Installed || st.Status != "every minute" || st.Disabled {
		t.Errorf("%+v", st)
	}
	crontab = regexp.MustCompile(`(?m)^\* \* \* \* \*`).ReplaceAllString(crontab, "#* * * * *")
	if !c.Status().Disabled {
		t.Error("commented out not disabled")
	}
	if c.RunNow() {
		t.Error("runNow of a commented line")
	}
	if _, err := c.Install(spec, false); err == nil || !strings.Contains(err.Error(), "commented out") {
		t.Error("commented line overwritten")
	}
	if ok, _ := c.Remove(); !ok || crontab != "MAILTO=me\n0 3 * * * /usr/bin/backup\n" {
		t.Errorf("remove: %q", crontab)
	}
	if ok, _ := c.Remove(); ok {
		t.Error("second remove")
	}
	if WithoutLine("a\nb # other\n", marker) != "a\nb # other\n" {
		t.Error("WithoutLine")
	}
	crontab = ""
	c2 := NewCron(marker, f.run, func() bool { return false })
	c2.Spawn = func(string) bool { return true }
	notes, _ := c2.Install(Spec{Command: "/bin/true", WorkingDirectory: "/"}, false)
	if !strings.Contains(strings.Join(notes, " "), "No cron daemon") {
		t.Error(notes)
	}
}
