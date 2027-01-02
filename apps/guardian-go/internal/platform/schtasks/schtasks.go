// Package schtasks is scheduled-task.ts: a per-user Task Scheduler task registered from task XML
// through schtasks.exe (the same tool and the same XML as the Node runtime, so either side can
// read, replace or remove what the other registered). No administrator rights.
//
// Like the Node code, Status reads schtasks' output: /Query /XML for the action, /Query /FO CSV /NH
// for the status column, which schtasks localises ("Ready", "Running", "Disabled" in English).
package schtasks

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
)

// Result is what a Run returns: the exit code (1 when the tool could not run or timed out, as
// runFile does) and its output.
type Result struct {
	Code   int
	Stdout string
	Stderr string
}

// Runner runs a command (scheduled-task.ts Run). DefaultRunner is runFile: no window, 30 s.
type Runner func(cmd string, args ...string) Result

// Spec is TaskSpec.
type Spec struct {
	// UserID is DOMAIN\user of the signed-in user.
	UserID           string
	Command          string
	Args             []string
	Description      string // "" for the supervisor's default description
	WorkingDirectory string
}

// DefaultDescription is taskXml's description when the spec has none.
const DefaultDescription = "Keeps Pocket Agent running: starts it at sign-in and again whenever it stops."

// GuardianDescription is the description install.ts gives the Guardian's task.
const GuardianDescription = "Pocket Agent Guardian: keeps Pocket Agent recoverable"

func xmlEscape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;").Replace(s)
}

func xmlUnescape(s string) string {
	// The same order as scheduled-task.ts (&amp; last).
	s = strings.ReplaceAll(s, "&quot;", `"`)
	s = strings.ReplaceAll(s, "&lt;", "<")
	s = strings.ReplaceAll(s, "&gt;", ">")
	return strings.ReplaceAll(s, "&amp;", "&")
}

var (
	quoteRun     = regexp.MustCompile(`(\\*)"`)
	trailingRun  = regexp.MustCompile(`(\\+)$`)
	commandRe    = regexp.MustCompile(`<Command>([^<]*)</Command>`)
	argumentsRe  = regexp.MustCompile(`<Arguments>([^<]*)</Arguments>`)
	statusColumn = regexp.MustCompile(`"[^"]*","[^"]*","([^"]*)"`)
)

// jsSpace is JavaScript's \s (and what String.prototype.trim removes).
func jsSpace(r rune) bool {
	switch r {
	case 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// QuoteArg is quoteArg: one argument quoted for a Windows command line (CommandLineToArgvW rules).
func QuoteArg(a string) string {
	if a != "" && !strings.ContainsFunc(a, func(r rune) bool { return r == '"' || jsSpace(r) }) {
		return a
	}
	q := quoteRun.ReplaceAllString(a, `$1$1\"`)
	q = trailingRun.ReplaceAllString(q, `$1$1`)
	return `"` + q + `"`
}

// DefaultStart is taskXml's default start: 2026-01-01T00:00:00 local time.
func DefaultStart() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.Local) }

// XML is taskXml(spec, start). Note the StartBoundary quirk kept from Node: the local start is
// written as its UTC time without a zone (toISOString().slice(0, 19)), which Task Scheduler reads
// as local time.
func XML(spec Spec, start time.Time) string {
	quoted := make([]string, len(spec.Args))
	for i, a := range spec.Args {
		quoted[i] = QuoteArg(a)
	}
	args := strings.Join(quoted, " ")
	boundary := start.UTC().Format("2006-01-02T15:04:05")
	desc := spec.Description
	if desc == "" {
		desc = DefaultDescription
	}
	wd := ""
	if spec.WorkingDirectory != "" {
		wd = "\n      <WorkingDirectory>" + xmlEscape(spec.WorkingDirectory) + "</WorkingDirectory>"
	}
	return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>` + xmlEscape(desc) + `</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>` + xmlEscape(spec.UserID) + `</UserId>
    </LogonTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT1M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>` + boundary + `</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>` + xmlEscape(spec.UserID) + `</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>` + xmlEscape(spec.Command) + `</Command>
      <Arguments>` + xmlEscape(args) + `</Arguments>` + wd + `
    </Exec>
  </Actions>
</Task>
`
}

// UTF16File is the bytes install writes: a UTF-16LE byte order mark, then the XML in UTF-16LE.
func UTF16File(xml string) []byte {
	u := utf16.Encode([]rune(xml))
	b := make([]byte, 2+2*len(u))
	b[0], b[1] = 0xff, 0xfe
	for i, c := range u {
		b[2+2*i] = byte(c)
		b[3+2*i] = byte(c >> 8)
	}
	return b
}

// CurrentUserID is currentUserId(): DOMAIN\user from USERDOMAIN and USERNAME (USERDOMAIN is the
// machine name for a local account).
func CurrentUserID(getenv func(string) string, fallbackUser string) string {
	user := getenv("USERNAME")
	if user == "" {
		user = fallbackUser
	}
	if d := getenv("USERDOMAIN"); d != "" {
		return d + `\` + user
	}
	return user
}

// Status is TaskStatus.
type Status struct {
	Installed bool
	// Status is "Running" / "Ready" / "Disabled" ... as schtasks reports it; "" when unknown.
	Status string
	// Command is the action's command and arguments, as registered.
	Command string
}

// Disabled is the rule actions.ts repairSupervision applies: /disabled/i on the status.
func (s Status) Disabled() bool {
	return s.Installed && strings.Contains(strings.ToLower(s.Status), "disabled")
}

// Task is ScheduledTask.
type Task struct {
	Name string
	// Run defaults to DefaultRunner; Schtasks to "schtasks.exe".
	Run      Runner
	Schtasks string
}

// New is new ScheduledTask(name).
func New(name string) *Task { return &Task{Name: name} }

func (t *Task) run(args ...string) Result {
	r := t.Run
	if r == nil {
		r = DefaultRunner
	}
	tool := t.Schtasks
	if tool == "" {
		tool = "schtasks.exe"
	}
	return r(tool, args...)
}

func firstOf(r Result) string {
	if r.Stderr != "" {
		return strings.TrimSpace(r.Stderr)
	}
	return strings.TrimSpace(r.Stdout)
}

// Install is install(spec): writes the XML (UTF-16 with a BOM) to a fresh temp folder and runs
// `schtasks /Create /TN <name> /XML <file> /F` (replacing any task of that name).
func (t *Task) Install(spec Spec) error {
	dir, err := os.MkdirTemp("", "pocket-agent-task-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	file := filepath.Join(dir, "task.xml")
	if err := os.WriteFile(file, UTF16File(XML(spec, DefaultStart())), 0o666); err != nil {
		return err
	}
	r := t.run("/Create", "/TN", t.Name, "/XML", file, "/F")
	if r.Code != 0 {
		return fmt.Errorf("Task Scheduler refused the task: %s", firstOf(r))
	}
	return nil
}

// Remove is remove(): false when there was no task; an error when schtasks refused.
func (t *Task) Remove() (bool, error) {
	if !t.Status().Installed {
		return false, nil
	}
	r := t.run("/Delete", "/TN", t.Name, "/F")
	if r.Code != 0 {
		return false, fmt.Errorf("Could not remove the task: %s", firstOf(r))
	}
	return true, nil
}

// RunNow is runNow(): Task Scheduler starts it, outside this process. True when schtasks agreed.
func (t *Task) RunNow() bool { return t.run("/Run", "/TN", t.Name).Code == 0 }

// End is end(): ends the running instance.
func (t *Task) End() { t.run("/End", "/TN", t.Name) }

// Status is status(): two schtasks calls, as Node makes them.
func (t *Task) Status() Status {
	r := t.run("/Query", "/TN", t.Name, "/XML")
	if r.Code != 0 {
		return Status{}
	}
	cmd, args := "", ""
	if m := commandRe.FindStringSubmatch(r.Stdout); m != nil {
		cmd = m[1]
	}
	if m := argumentsRe.FindStringSubmatch(r.Stdout); m != nil {
		args = m[1]
	}
	list := t.run("/Query", "/TN", t.Name, "/FO", "CSV", "/NH")
	st := ""
	if m := statusColumn.FindStringSubmatch(list.Stdout); m != nil {
		st = m[1]
	}
	return Status{
		Installed: true,
		Status:    st,
		Command:   jsTrim(xmlUnescape(cmd) + " " + xmlUnescape(args)),
	}
}

// jsTrim is String.prototype.trim.
func jsTrim(s string) string { return strings.TrimFunc(s, jsSpace) }
