//go:build unix && !linux

package proc

import (
	"context"
	"os/exec"
	"time"
)

// Table is processTable() on macOS (and other POSIX systems without /proc): `ps -axo
// pid=,ppid=,command=` with Node's 15 s limit, read whatever it printed (ps' exit status ignored,
// as execFile's callback does), parsed by ParsePs. Empty when ps can't run.
func Table() []Row {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out, _ := exec.CommandContext(ctx, "ps", "-axo", "pid=,ppid=,command=").Output()
	if len(out) > 32<<20 {
		// Node's maxBuffer: execFile fails and the output is cut there.
		out = out[:32<<20]
	}
	return ParsePs(string(out))
}
