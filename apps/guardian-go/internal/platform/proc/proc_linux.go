package proc

import (
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

var digits = regexp.MustCompile(`^\d+$`)

// Table is processTable() on Linux, read from /proc as Node reads it: every numeric entry;
// the parent from /proc/<pid>/stat (the 4th field, counted after the last ')' since the command
// name may hold spaces and parentheses); the command line from /proc/<pid>/cmdline, its NULs
// turned into spaces, trimmed (JavaScript trim), "" for kernel threads and zombies. A process
// whose stat or cmdline can't be read (it exited meanwhile) is left out.
func Table() []Row {
	return tableFrom("/proc")
}

func tableFrom(root string) []Row {
	rows := []Row{}
	d, err := os.Open(root)
	if err != nil {
		return rows
	}
	names, _ := d.Readdirnames(-1)
	d.Close()
	for _, name := range names {
		if !digits.MatchString(name) {
			continue
		}
		stat, err := os.ReadFile(root + "/" + name + "/stat")
		if err != nil {
			continue
		}
		cmdline, err := os.ReadFile(root + "/" + name + "/cmdline")
		if err != nil {
			continue
		}
		pid, _ := strconv.Atoi(name)
		rows = append(rows, Row{Pid: pid, Ppid: statPpid(string(stat)), Cmd: cmdText(cmdline)})
	}
	return rows
}

// statPpid is Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); 0 where Node gets NaN
// (a malformed line), which every consumer treats as "no parent".
func statPpid(stat string) int {
	i := strings.LastIndex(stat, ")")
	rest := ""
	if i+2 <= len(stat) {
		rest = stat[i+2:]
	}
	f := strings.Split(rest, " ")
	if len(f) < 2 {
		return 0
	}
	n, err := strconv.Atoi(f[1])
	if err != nil {
		return 0
	}
	return n
}

// cmdText is readFileSync(cmdline, 'utf8').split('\0').join(' ').trim(). Invalid UTF-8 becomes
// U+FFFD (per byte here; Node's decoder folds a truncated sequence into one U+FFFD).
func cmdText(b []byte) string {
	var sb strings.Builder
	for len(b) > 0 {
		r, n := utf8.DecodeRune(b) // utf8.RuneError (U+FFFD) for an invalid byte
		if r == 0 {
			r = ' '
		}
		sb.WriteRune(r)
		b = b[n:]
	}
	return jsTrim(sb.String())
}
