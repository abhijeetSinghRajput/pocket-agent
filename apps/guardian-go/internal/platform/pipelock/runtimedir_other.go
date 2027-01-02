//go:build !unix

package pipelock

// PrivateRuntimeDir exists on POSIX only (Windows locks are named pipes).
func PrivateRuntimeDir(base string) (string, error) { return "", ErrUnsupported }

// OnDrvFs is false off Linux.
func OnDrvFs(home string) bool { return false }
