//go:build !windows

package schtasks

// DefaultRunner fails outside Windows (there is no Task Scheduler).
func DefaultRunner(name string, args ...string) Result {
	return Result{Code: 1, Stderr: "schtasks: Task Scheduler exists only on Windows"}
}
