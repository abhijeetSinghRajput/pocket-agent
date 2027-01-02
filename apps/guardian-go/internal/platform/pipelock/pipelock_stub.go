//go:build !windows && !unix

package pipelock

import "time"

// Lock is a held instance lock (no lock on this operating system).
type Lock struct{ address string }

// Address is the lock's path.
func (l *Lock) Address() string { return l.address }

// Release frees the lock.
func (l *Lock) Release() {}

// QueryAt reports Unresponsive where there is neither a named pipe nor a unix socket.
func QueryAt(address string, timeout time.Duration) Status { return Status{State: Unresponsive} }

// AcquireAt fails where there is neither a named pipe nor a unix socket.
func AcquireAt(address, role, version string) (*Lock, Status, error) {
	return nil, Status{}, ErrUnsupported
}

// HeldAt is false where there is neither a named pipe nor a unix socket.
func HeldAt(address string, timeout time.Duration) bool { return false }

func acquire(home, address, role, version string) (*Lock, Status, error) {
	return AcquireAt(address, role, version)
}
