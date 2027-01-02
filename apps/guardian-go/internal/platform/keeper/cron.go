package keeper

import (
	"errors"
	"regexp"
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/proc"
)

// The cron keeper (Linux without a systemd user manager): one line in the user's crontab that runs
// the kept process every minute, the Windows task's 1-minute repetition with IgnoreNew (while one
// holds its lock a new one exits at once). Only our marked line is ever touched.

var shPlain = regexp.MustCompile(`^[A-Za-z0-9_@%+=:,./-]+$`)

// ShQuote is shQuote: one word for /bin/sh, single-quoted unless plain.
func ShQuote(s string) string {
	if shPlain.MatchString(s) {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// cron turns an unescaped % into a newline (stdin for the command).
func cronEscape(s string) string   { return strings.ReplaceAll(s, "%", `\%`) }
func cronUnescape(s string) string { return strings.ReplaceAll(s, `\%`, "%") }

// RenderCronLine is renderCronLine:
// `* * * * * cd <wd> && exec env K=V... <cmd> <args...> >/dev/null 2>&1 # <marker>`.
func RenderCronLine(marker string, spec Spec) (string, error) {
	if err := assertPrintable([]string{spec.Command}, spec.Args, []string{spec.WorkingDirectory}, envValues(spec.Env)); err != nil {
		return "", err
	}
	words := []string{"cd", ShQuote(spec.WorkingDirectory), "&&", "exec", "env"}
	for _, k := range sortedEnvKeys(spec.Env) {
		if !envName.MatchString(k) {
			return "", errors.New("Bad variable name: " + k)
		}
		words = append(words, ShQuote(k+"="+spec.Env[k]))
	}
	for _, w := range append([]string{spec.Command}, spec.Args...) {
		words = append(words, ShQuote(w))
	}
	words = append(words, ">/dev/null", "2>&1")
	return "* * * * * " + cronEscape(strings.Join(words, " ")) + " # " + marker, nil
}

func findLine(crontab, marker string) (string, bool) {
	for _, l := range strings.Split(crontab, "\n") {
		if strings.HasSuffix(jsTrimEnd(l), "# "+marker) {
			return l, true
		}
	}
	return "", false
}

// WithoutLine is withoutLine: the crontab without our line (commented out or not).
func WithoutLine(crontab, marker string) string {
	var keep []string
	for _, l := range strings.Split(crontab, "\n") {
		if !strings.HasSuffix(jsTrimEnd(l), "# "+marker) {
			keep = append(keep, l)
		}
	}
	return strings.Join(keep, "\n")
}

var (
	leadingComment = regexp.MustCompile(`^[` + jsS + `]*#[` + jsS + `]*`)
	fiveFields     = regexp.MustCompile(`^(?:[^` + jsS + `]+[` + jsS + `]+){5}`)
	commentedOut   = regexp.MustCompile(`^[` + jsS + `]*#`)
)

// CronCommand is cronCommand: the shell command of a line we wrote (what cron runs).
func CronCommand(line, marker string) string {
	body := leadingComment.ReplaceAllString(line, "")
	tail := regexp.MustCompile(`[` + jsS + `]*# ` + regexp.QuoteMeta(marker) + `[` + jsS + `]*$`)
	body = tail.ReplaceAllString(body, "")
	return cronUnescape(fiveFields.ReplaceAllString(body, ""))
}

// CronDaemonRunning is the default daemon check: a cron, crond or cronie process (or busybox crond)
// in the process table.
func CronDaemonRunning() bool {
	re := regexp.MustCompile(`(^|/)(cron|crond|cronie)(` + "[" + jsS + "]" + `|$)|busybox[` + jsS + `]+crond`)
	for _, r := range proc.Table() {
		if re.MatchString(r.Cmd) {
			return true
		}
	}
	return false
}

// CrontabEntry is CrontabEntry.
type CrontabEntry struct {
	name          string
	run           Runner
	daemonRunning func() bool
	// Spawn starts `/bin/sh -c <command>` in its own session, detached (nil: the real one).
	Spawn func(command string) bool
}

// NewCron is new CrontabEntry(marker, run, daemonRunning).
func NewCron(marker string, run Runner, daemonRunning func() bool) *CrontabEntry {
	if run == nil {
		run = DefaultRunner
	}
	if daemonRunning == nil {
		daemonRunning = CronDaemonRunning
	}
	return &CrontabEntry{name: marker, run: run, daemonRunning: daemonRunning}
}

func (c *CrontabEntry) Backend() Backend { return Cron }
func (c *CrontabEntry) Name() string     { return c.name }
func (c *CrontabEntry) File() string     { return "crontab" }

// Render is RenderCronLine with this marker.
func (c *CrontabEntry) Render(spec Spec) (string, error) { return RenderCronLine(c.name, spec) }

// read is `crontab -l` ("no crontab for <user>": empty, not an error).
func (c *CrontabEntry) read() string {
	r := c.run("crontab", []string{"-l"}, "")
	if r.Code == 0 {
		return r.Stdout
	}
	return ""
}

var trailingNewlines = regexp.MustCompile(`\n*$`)

func (c *CrontabEntry) write(text string) error {
	body := trailingNewlines.ReplaceAllString(text, "\n")
	if jsTrim(body) == "" {
		body = ""
	}
	if r := c.run("crontab", []string{"-"}, body); r.Code != 0 {
		return errors.New("crontab refused the entry: " + firstOfOr(r))
	}
	return nil
}

// IsCurrent: our line is exactly Render(spec) (a commented-out line is not).
func (c *CrontabEntry) IsCurrent(spec Spec) bool {
	want, err := c.Render(spec)
	line, ok := findLine(c.read(), c.name)
	return err == nil && ok && line == want
}

// Install is install: a commented-out line (the user's off) is refused unless explicit; our line
// replaces any earlier one at the end of the crontab; a note when no cron daemon runs; then RunNow.
func (c *CrontabEntry) Install(spec Spec, explicit bool) ([]string, error) {
	text, err := c.Render(spec)
	if err != nil {
		return nil, err
	}
	current := c.read()
	if line, ok := findLine(current, c.name); ok && commentedOut.MatchString(line) && !explicit {
		return nil, errors.New("The Pocket Agent crontab line is commented out (turned off by you).")
	}
	rest := strings.TrimRight(WithoutLine(current, c.name), "\n")
	if rest != "" {
		rest += "\n"
	}
	if err := c.write(rest + text + "\n"); err != nil {
		return nil, err
	}
	notes := []string{}
	if !c.daemonRunning() {
		notes = append(notes, "No cron daemon is running: nothing will start Pocket Agent until one runs (e.g. sudo service cron start).")
	}
	c.RunNow()
	return notes, nil
}

// Remove takes our line out (false when there was none).
func (c *CrontabEntry) Remove() (bool, error) {
	current := c.read()
	if _, ok := findLine(current, c.name); !ok {
		return false, nil
	}
	if err := c.write(WithoutLine(current, c.name)); err != nil {
		return false, err
	}
	return true, nil
}

// RunNow starts what cron would run, now, in its own session (outside the caller's tree). False
// when there is no line or it is commented out.
func (c *CrontabEntry) RunNow() bool {
	line, ok := findLine(c.read(), c.name)
	if !ok || commentedOut.MatchString(line) {
		return false
	}
	spawn := c.Spawn
	if spawn == nil {
		spawn = spawnDetached
	}
	return spawn(CronCommand(line, c.name))
}

// End does nothing: cron keeps no process (ending it is the caller's job).
func (c *CrontabEntry) End() {}

// Status is status: "every minute", with a note when no cron daemon runs; disabled when the line
// is commented out.
func (c *CrontabEntry) Status() Status {
	line, ok := findLine(c.read(), c.name)
	if !ok {
		return Status{}
	}
	running := c.daemonRunning()
	s := Status{Installed: true, Status: "every minute", Disabled: commentedOut.MatchString(line), Command: CronCommand(line, c.name)}
	if !running {
		s.Status = "every minute (no cron daemon running)"
		s.Notes = []string{"No cron daemon is running."}
	}
	return s
}
