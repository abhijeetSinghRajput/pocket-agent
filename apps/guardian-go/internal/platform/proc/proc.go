// Package proc is proc.ts: the process table (pid, parent, command line), whether a PID is alive,
// and killing a process tree. On Windows the table comes from native APIs (a Toolhelp snapshot for
// pid/ppid, NtQueryInformationProcess(ProcessCommandLineInformation) for the command line) instead
// of PowerShell's Get-CimInstance Win32_Process. On Linux it is read from /proc and on macOS
// (and other POSIX systems) from `ps -axo pid=,ppid=,command=`, exactly as proc.ts reads them.
package proc

import "strings"

// jsSpace is JavaScript's \s (what String.prototype.trim removes).
func jsSpace(r rune) bool {
	switch r {
	case 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// jsTrim is String.prototype.trim.
func jsTrim(s string) string { return strings.TrimFunc(s, jsSpace) }

// Row is ProcRow.
type Row struct {
	Pid  int
	Ppid int
	// Cmd is the command line; "" when it can't be read (as WMI's null CommandLine).
	Cmd string
}

// Ancestors is proc.ts ancestors: the chain of parents of pid (nearest first), at most max.
func Ancestors(table []Row, pid, max int) []int {
	byPid := make(map[int]Row, len(table))
	for _, r := range table {
		byPid[r.Pid] = r
	}
	out := []int{}
	cur, ok := byPid[pid]
	for ok && len(out) < max {
		if cur.Ppid == 0 || cur.Ppid == cur.Pid || contains(out, cur.Ppid) {
			break
		}
		out = append(out, cur.Ppid)
		cur, ok = byPid[cur.Ppid]
	}
	return out
}

func contains(s []int, v int) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}
