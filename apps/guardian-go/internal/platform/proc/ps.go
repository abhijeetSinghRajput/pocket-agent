package proc

import (
	"regexp"
	"strconv"
	"strings"
)

// jsS is JavaScript's \s as a regexp class body.
const jsS = `\t\n\x0b\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

// psLine is proc.ts /^\s*(\d+)\s+(\d+)\s+(.*)$/ (JavaScript: `.` stops at \r,   and  ,
// and `$` without the m flag is the end of the line, so a line holding one of those is skipped).
var psLine = regexp.MustCompile(`^[` + jsS + `]*([0-9]+)[` + jsS + `]+([0-9]+)[` + jsS + `]+([^\n\r\x{2028}\x{2029}]*)$`)

// ParsePs is processTable()'s reading of `ps -axo pid=,ppid=,command=` (macOS and other POSIX
// systems without /proc): one row per line that matches; the command as ps prints it.
func ParsePs(out string) []Row {
	rows := []Row{}
	for _, l := range strings.Split(out, "\n") {
		m := psLine.FindStringSubmatch(l)
		if m == nil {
			continue
		}
		pid, err1 := strconv.Atoi(m[1])
		ppid, err2 := strconv.Atoi(m[2])
		if err1 != nil || err2 != nil {
			continue
		}
		rows = append(rows, Row{Pid: pid, Ppid: ppid, Cmd: m[3]})
	}
	return rows
}
