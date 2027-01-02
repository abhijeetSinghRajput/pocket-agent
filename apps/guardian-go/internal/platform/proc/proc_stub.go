//go:build !windows && !unix

package proc

// Table is empty where there is neither /proc, ps nor Toolhelp.
func Table() []Row { return []Row{} }

// Alive is false where processes can't be asked about.
func Alive(pid int) bool { return false }

// KillTree does nothing where processes can't be signalled.
func KillTree(pid int) {}
