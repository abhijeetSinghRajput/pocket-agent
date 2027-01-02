package keeper

import (
	"fmt"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"
)

// A launchd user agent (macOS) in the user's gui domain: RunAtLoad (at login and when
// bootstrapped), KeepAlive=true (started again after any exit, including the supervisor's 75 after
// an update), ThrottleInterval 10 s; the plist carries the user's PATH (launchd's is
// /usr/bin:/bin:/usr/sbin:/sbin).

func plistXML(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;").Replace(s)
}

func plistUnXML(s string) string {
	s = strings.ReplaceAll(s, "&quot;", `"`)
	s = strings.ReplaceAll(s, "&lt;", "<")
	s = strings.ReplaceAll(s, "&gt;", ">")
	return strings.ReplaceAll(s, "&amp;", "&")
}

// RenderPlist is renderPlist.
func RenderPlist(label string, spec Spec) (string, error) {
	if err := assertPrintable([]string{label, spec.Command}, spec.Args, []string{spec.WorkingDirectory}, envValues(spec.Env)); err != nil {
		return "", err
	}
	if !path.IsAbs(spec.Command) {
		return "", fmt.Errorf("launchd needs an absolute program path: %s", spec.Command)
	}
	str := func(v string) string { return "<string>" + plistXML(v) + "</string>" }
	var env []string
	for _, k := range sortedEnvKeys(spec.Env) {
		env = append(env, "    <key>"+plistXML(k)+"</key>"+str(spec.Env[k]))
	}
	var args []string
	for _, a := range append([]string{spec.Command}, spec.Args...) {
		args = append(args, "    "+str(a))
	}
	log := spec.LogFile
	if log == "" {
		log = path.Join(spec.WorkingDirectory, label+".log")
	}
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by Pocket Agent. Remove it with: pocket-agent autostart disable -->
<plist version="1.0">
<dict>
  <key>Label</key>` + str(label) + `
  <key>ProgramArguments</key>
  <array>
` + strings.Join(args, "\n") + `
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>WorkingDirectory</key>` + str(spec.WorkingDirectory) + `
  <key>EnvironmentVariables</key>
  <dict>
` + strings.Join(env, "\n") + `
  </dict>
  <key>StandardOutPath</key>` + str(log) + `
  <key>StandardErrorPath</key>` + str(log) + `
</dict>
</plist>
`, nil
}

var (
	plistArray  = regexp.MustCompile(`<key>ProgramArguments</key>[` + jsS + `]*<array>((?s:.)*?)</array>`)
	plistString = regexp.MustCompile(`<string>([^<]*)</string>`)
)

// PlistArguments is plistArguments: the program arguments of a plist we wrote.
func PlistArguments(text string) []string {
	m := plistArray.FindStringSubmatch(text)
	if m == nil {
		return nil
	}
	var out []string
	for _, s := range plistString.FindAllStringSubmatch(m[1], -1) {
		out = append(out, plistUnXML(s[1]))
	}
	return out
}

// LaunchctlArgs is launchctlArgs: launchctl's verbs as argument lists, in gui/<uid>.
type LaunchctlArgs struct {
	Bootstrap, Bootout, Enable, Kickstart, Kill, Print, PrintDisabled []string
}

// NewLaunchctlArgs is launchctlArgs(uid, label, plist).
func NewLaunchctlArgs(uid int, label, plist string) LaunchctlArgs {
	domain := "gui/" + strconv.Itoa(uid)
	target := domain + "/" + label
	return LaunchctlArgs{
		Bootstrap:     []string{"bootstrap", domain, plist},
		Bootout:       []string{"bootout", target},
		Enable:        []string{"enable", target},
		Kickstart:     []string{"kickstart", target},
		Kill:          []string{"kill", "SIGTERM", target},
		Print:         []string{"print", target},
		PrintDisabled: []string{"print-disabled", domain},
	}
}

// LabelDisabled is labelDisabled: `launchctl print-disabled` lists the label as disabled (older
// macOS: "=> true").
func LabelDisabled(printDisabled, label string) bool {
	re := regexp.MustCompile(`"` + regexp.QuoteMeta(label) + `"[` + jsS + `]*=>[` + jsS + `]*(disabled|true)\b`)
	return re.MatchString(printDisabled)
}

// LaunchAgent is LaunchAgent.
type LaunchAgent struct {
	name string
	file string
	run  Runner
	cmd  LaunchctlArgs
}

// NewLaunchd is new LaunchAgent(label, run, agentsDir, uid). "" and -1: ~/Library/LaunchAgents and
// this user's uid.
func NewLaunchd(label string, run Runner, agentsDir string, uid int) *LaunchAgent {
	if run == nil {
		run = DefaultRunner
	}
	if agentsDir == "" {
		agentsDir = path.Join(homeDir(), "Library", "LaunchAgents")
	}
	if uid < 0 {
		uid = os.Getuid()
		if uid < 0 {
			uid = 0
		}
	}
	file := path.Join(agentsDir, label+".plist")
	return &LaunchAgent{name: label, file: file, run: run, cmd: NewLaunchctlArgs(uid, label, file)}
}

func (l *LaunchAgent) Backend() Backend { return Launchd }
func (l *LaunchAgent) Name() string     { return l.name }
func (l *LaunchAgent) File() string     { return l.file }

// Render is RenderPlist with this label.
func (l *LaunchAgent) Render(spec Spec) (string, error) { return RenderPlist(l.name, spec) }

func (l *LaunchAgent) launchctl(args []string) Result { return l.run("launchctl", args, "") }

func (l *LaunchAgent) disabled() bool {
	r := l.launchctl(l.cmd.PrintDisabled)
	return r.Code == 0 && LabelDisabled(r.Stdout, l.name)
}

var (
	launchState = regexp.MustCompile(`(?m)^[ \t]*state = ([^\n]+)$`)
	launchPid   = regexp.MustCompile(`(?m)^[ \t]*pid = (\d+)$`)
)

func (l *LaunchAgent) loaded() (loaded bool, state string, pid int) {
	r := l.launchctl(l.cmd.Print)
	if r.Code != 0 {
		return false, "", 0
	}
	if m := launchState.FindStringSubmatch(r.Stdout); m != nil {
		state = jsTrim(m[1])
	}
	if m := launchPid.FindStringSubmatch(r.Stdout); m != nil {
		pid, _ = strconv.Atoi(m[1])
	}
	return true, state, pid
}

// IsCurrent: the plist is exactly Render(spec), the job is loaded and not disabled.
func (l *LaunchAgent) IsCurrent(spec Spec) bool {
	want, err := l.Render(spec)
	text, ok := readText(l.file)
	if err != nil || !ok || text != want {
		return false
	}
	ld, _, _ := l.loaded()
	return ld && !l.disabled()
}

// Install is install: the user's own disable is refused unless explicit (then enable); the plist
// is written atomically; a loaded job is booted out (it keeps its old definition otherwise), then
// bootstrapped (RunAtLoad starts it).
func (l *LaunchAgent) Install(spec Spec, explicit bool) ([]string, error) {
	text, err := l.Render(spec)
	if err != nil {
		return nil, err
	}
	if l.disabled() {
		if !explicit {
			return nil, fmt.Errorf("%s is disabled in launchd (turned off by you).", l.name)
		}
		l.launchctl(l.cmd.Enable)
	}
	if err := writeFileAtomic(l.file, text); err != nil {
		return nil, err
	}
	if ld, _, _ := l.loaded(); ld {
		l.launchctl(l.cmd.Bootout)
	}
	if r := l.launchctl(l.cmd.Bootstrap); r.Code != 0 {
		return nil, fmt.Errorf("launchd refused the agent: %s", firstOfOr(r))
	}
	return []string{}, nil
}

// Remove is remove: bootout and delete the plist (false when neither was there).
func (l *LaunchAgent) Remove() (bool, error) {
	// As Node: `onDisk() !== null || loaded`, so launchctl print is asked only without a file.
	if _, onDisk := readText(l.file); !onDisk {
		if ld, _, _ := l.loaded(); !ld {
			return false, nil
		}
	}
	l.launchctl(l.cmd.Bootout)
	_ = os.Remove(l.file)
	return true, nil
}

// RunNow: written but not loaded, it is bootstrapped (unless disabled); loaded, it is kickstarted
// (not -k: a running process is left alone).
func (l *LaunchAgent) RunNow() bool {
	if ld, _, _ := l.loaded(); !ld {
		if _, ok := readText(l.file); !ok || l.disabled() {
			return false
		}
		return l.launchctl(l.cmd.Bootstrap).Code == 0
	}
	return l.launchctl(l.cmd.Kickstart).Code == 0
}

// End is `launchctl kill SIGTERM` (KeepAlive brings it back).
func (l *LaunchAgent) End() { l.launchctl(l.cmd.Kill) }

// Status is status: "not loaded", the launchd state, or "loaded".
func (l *LaunchAgent) Status() Status {
	text, onDisk := readText(l.file)
	onDisk = onDisk && text != "" // Node: `!text && !loaded`
	ld, state, pid := l.loaded()
	if !onDisk && !ld {
		return Status{}
	}
	s := Status{Installed: true, Disabled: l.disabled(), Pid: pid}
	switch {
	case !ld:
		s.Status = "not loaded"
	case state != "":
		s.Status = state
	default:
		s.Status = "loaded"
	}
	if onDisk {
		s.Command = strings.Join(PlistArguments(text), " ")
	}
	return s
}
