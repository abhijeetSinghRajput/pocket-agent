// Package pipelock is instance-lock.ts: one process per role and state directory, held by the OS.
// On Windows it is a named pipe created with FILE_FLAG_FIRST_PIPE_INSTANCE; on Linux and macOS a
// unix socket (a socket file left by a dead holder is removed only after nobody answered on it).
// Every client that connects gets one JSON line, {"role","pid","version","since"}\n, and the
// holder's end is then closed. The OS frees the lock the moment the holder dies.
//
// The address comes from the caller (an AddressFunc, normally names.LockAddress:
// \\.\pipe\pocket-agent-<role>-<sha256(lower(resolve(home)))[0:16]> on Windows,
// <home>/.<role>.sock or a temp-folder fallback elsewhere), so this package holds no naming rule.
// A Go holder and Node's InstanceLock/queryLock see each other both ways.
package pipelock

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"time"
)

// Roles (instance-lock.ts LockRole).
const (
	RoleAgent      = "agent"
	RoleSupervisor = "supervisor"
	RoleGuardian   = "guardian"
	RoleUpdate     = "update"
)

// DefaultQueryTimeout is queryLock's default (2000 ms).
const DefaultQueryTimeout = 2 * time.Second

// AddressFunc gives the lock's pipe path for a state directory and role.
type AddressFunc func(home, role string) string

// ErrUnsupported is returned where the OS has neither named pipes nor unix sockets.
var ErrUnsupported = errors.New("pipelock: not supported on this operating system")

// Info is LockInfo: what the holder answers.
type Info struct {
	Role    string
	Pid     int64
	Version string
	// Since is when the holder took the lock, ms since the epoch (Date.now()).
	Since float64
	// Raw is the line as received (without the newline), for fields this struct does not keep.
	Raw json.RawMessage
}

// State is a LockState.
type State int

const (
	// Free: nobody holds it (no such pipe).
	Free State = iota
	// Held: the holder answered with Info.
	Held
	// Unresponsive: something holds it but did not answer properly in time (a hung process).
	Unresponsive
)

func (s State) String() string {
	switch s {
	case Free:
		return "free"
	case Held:
		return "held"
	default:
		return "unresponsive"
	}
}

// Status is the result of a query: State, and Info when Held.
type Status struct {
	State State
	Info  Info
}

// Line is the exact text the holder answers with: JSON.stringify({role,pid,version,since}) + "\n".
func Line(role string, pid int64, version string, since int64) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(struct {
		Role    string `json:"role"`
		Pid     int64  `json:"pid"`
		Version string `json:"version"`
		Since   int64  `json:"since"`
	}{role, pid, version, since})
	return b.Bytes() // Encode ends with "\n"
}

// parseLine is queryLock's rule for the first line: held only when it is a JSON object whose pid
// is an integer (Number.isInteger); anything else is unresponsive. Other fields are taken as they
// are, without checks, as Node does.
func parseLine(line []byte) Status {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(line, &m); err != nil || m == nil {
		return Status{State: Unresponsive}
	}
	var pid float64
	if err := json.Unmarshal(m["pid"], &pid); err != nil || pid != math.Trunc(pid) || math.IsInf(pid, 0) {
		return Status{State: Unresponsive}
	}
	info := Info{Pid: int64(pid), Raw: append(json.RawMessage(nil), line...)}
	_ = json.Unmarshal(m["role"], &info.Role)
	_ = json.Unmarshal(m["version"], &info.Version)
	_ = json.Unmarshal(m["since"], &info.Since)
	return Status{State: Held, Info: info}
}

// Query is queryLock(home, role, timeout) with the pipe named by addr. Never fails.
func Query(home, role string, timeout time.Duration, addr AddressFunc) Status {
	return QueryAt(addr(home, role), timeout)
}

// Acquire is InstanceLock.acquire(home, role, version): the lock, or (nil, status) with who holds
// it. As on Node for Windows, a pipe that exists but whose holder can't be reached is reported as
// that status (even Free, if the holder vanished in between), never taken over. On POSIX a socket
// file nobody answers on is removed and listened on again (once), and a socket outside the home
// (the temp-folder fallback) is touched hourly so an age-based /tmp cleaner keeps it.
func Acquire(home, role, version string, addr AddressFunc) (*Lock, Status, error) {
	return acquire(home, addr(home, role), role, version)
}
