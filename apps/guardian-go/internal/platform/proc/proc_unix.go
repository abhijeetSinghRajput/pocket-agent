//go:build unix

package proc

import "syscall"

// Alive is process.kill(pid, 0): alive, or EPERM (someone else's process).
func Alive(pid int) bool {
	if pid <= 0 {
		// kill(0) and kill(-n) address process groups; Node's isAlive is never asked those, and
		// they must not count as a live PID.
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || err == syscall.EPERM
}

// KillTree is killTree(pid) on POSIX: SIGKILL to the process group, else to the process.
func KillTree(pid int) {
	if pid <= 0 {
		return
	}
	if syscall.Kill(-pid, syscall.SIGKILL) != nil {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
}
