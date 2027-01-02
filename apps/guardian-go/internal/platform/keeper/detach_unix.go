//go:build unix

package keeper

import (
	"os/exec"
	"syscall"
)

// spawnDetached is spawn('/bin/sh', ['-c', command], {detached: true, stdio: 'ignore'}).unref():
// its own session (setsid), stdin/stdout/stderr on /dev/null, not waited for.
func spawnDetached(command string) bool {
	c := exec.Command("/bin/sh", "-c", command)
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := c.Start(); err != nil {
		return false
	}
	ok := c.Process.Pid != 0
	go func() { _ = c.Wait() }() // reap it if it ends while we run
	return ok
}
