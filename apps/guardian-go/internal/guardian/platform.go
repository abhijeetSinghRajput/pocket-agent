// Package guardian is the Guardian's runtime, ported from apps/local-agent/src/guardian: the
// loop (main.ts), the heartbeats and revocation rules (identity.ts), the remote actions
// (actions.ts), the repairs (repairs.ts, install-core.ts), the rollback journal (rollback.ts) and
// the diagnostics bundle (diagnostics.ts). The pure rules live in the sibling packages (brain,
// sig, state, journal, names, redact, fingerprint); every operating-system effect goes through
// the Platform interface below, so the runtime is tested with fakes and the Windows layer
// (internal/platform) is wired in by cmd/guardian.
package guardian

import (
	"errors"
	"time"
)

// Lock roles (LockRole in instance-lock.ts).
const (
	RoleAgent      = "agent"
	RoleSupervisor = "supervisor"
	RoleGuardian   = "guardian"
	RoleUpdate     = "update"
)

// Lock states (LockState in instance-lock.ts).
const (
	LockFree         = "free"
	LockHeld         = "held"
	LockUnresponsive = "unresponsive"
)

// LockInfo is what a lock holder answers (LockInfo in instance-lock.ts; pipelock.Info).
type LockInfo struct {
	Role    string
	PID     int64
	Version string
	// Since is when the holder took the lock (ms since the epoch).
	Since float64
}

// LockState is queryLock's answer: State is LockFree, LockHeld (Info set) or LockUnresponsive.
type LockState struct {
	State string
	Info  LockInfo
}

// Held is a held lock state (for fakes and tests).
func Held(role string, pid int64, version string) LockState {
	return LockState{State: LockHeld, Info: LockInfo{Role: role, PID: pid, Version: version}}
}

// Lock is a lock this process holds (InstanceLock in instance-lock.ts).
type Lock interface {
	Release()
}

// TaskSpec is TaskSpec in scheduled-task.ts (schtasks.Spec).
type TaskSpec struct {
	UserID  string
	Command string
	Args    []string
}

// TaskStatus is TaskStatus in scheduled-task.ts. Status is "" when unknown.
type TaskStatus struct {
	Installed bool
	Status    string
	Command   string
}

// Task is a Task Scheduler task (ScheduledTask in scheduled-task.ts; schtasks.Task).
type Task interface {
	// Install registers (or replaces) the task; an error when Task Scheduler refuses it.
	Install(spec TaskSpec) error
	// Remove deletes the task: false when it was not there.
	Remove() (bool, error)
	// RunNow asks Task Scheduler to start it now.
	RunNow() bool
	Status() TaskStatus
}

// ProcRow is one process (ProcRow in proc.ts; proc.Row).
type ProcRow struct {
	PID  int64
	PPID int64
	Cmd  string
}

// ExecOptions are the execFile options the Guardian uses (always windowsHide).
type ExecOptions struct {
	Timeout time.Duration
	// MaxBuffer caps stdout and stderr (0: Node's default, 1 MB).
	MaxBuffer int
	// Env is added to this process's environment ("NAME=value"), or is the whole environment
	// with CleanEnv.
	Env      []string
	CleanEnv bool
	// Dir is the working directory ("" for this process's).
	Dir string
}

// ExecResult is what execFile's callback gets. Err is non-nil exactly when Node would pass an
// error (a non-zero exit, a timeout, a program that could not start, too much output); Code is
// then the exit code, or 1 when there is none.
type ExecResult struct {
	Code   int
	Stdout string
	Stderr string
	Err    error
}

// Platform is every operating-system effect the Guardian has. Each method mirrors the Node call
// the TypeScript Guardian makes (named in its comment); the Windows implementation is
// internal/platform (pipelock, schtasks, proc, dpapi, disk) behind thin adapters.
type Platform interface {
	// QueryLock is queryLock(home, role) (pipelock.Query with names.LockAddress). Never fails.
	QueryLock(home, role string) LockState
	// AcquireLock is InstanceLock.acquire(home, role, version): the lock, or nil and who holds it.
	AcquireLock(home, role, version string) (Lock, LockState, error)
	// Task is new ScheduledTask(name) (schtasks.New).
	Task(name string) Task
	// ProcessTable is processTable() (proc.Table): best effort, empty on failure.
	ProcessTable() []ProcRow
	// PIDAlive is pidAlive(pid) of session-host/protocol.ts (proc.Alive).
	PIDAlive(pid int64) bool
	// PipeHeld is pipeHeld(pipe, timeoutMs) of session-host/protocol.ts (pipelock.HeldAt).
	PipeHeld(address string, timeout time.Duration) bool
	// DPAPIUnprotect is dpapiUnprotect(blob, entropy) of secret-store.ts (dpapi.UnprotectText).
	DPAPIUnprotect(blob, entropy string) (string, error)
	// ExecFile is child_process.execFile(cmd, args, {windowsHide: true, ...}): `node cli.js
	// --version`, `node npm-cli.js install ...`, `node --version`.
	ExecFile(cmd string, args []string, o ExecOptions) ExecResult
	// DiskSpace is statfsSync(path): bavail * bsize and blocks * bsize, in bytes (disk.Stat).
	DiskSpace(path string) (freeBytes, totalBytes float64, err error)
	// TransientRenameError: a rename error Node reports as EPERM, EACCES or EBUSY on Windows (a
	// virus scanner or the indexer holding a file for a moment); always false elsewhere
	// (renameRetrying in install-core.ts).
	TransientRenameError(err error) bool
	// OSRelease is os.release() (diagnostics: "win32 10.0.26300 x64").
	OSRelease() string
	// FinalPath is the path with every symlink and junction resolved (GetFinalPathNameByHandle on
	// Windows, without its \\?\ prefix): an error when the file can't be opened.
	FinalPath(path string) (string, error)
	// VerifySignature checks a binary's Authenticode signature (WinVerifyTrust) and returns the
	// signer's organisation; an error whenever it can't say the signature is good (fail closed).
	VerifySignature(path string) (organization string, err error)
}

// ErrNoPlatform is what Unimplemented answers.
var ErrNoPlatform = errors.New("the Go Guardian's OS layer (internal/platform) is not wired in yet")

// Unimplemented is a Platform that does nothing and fails clearly: what cmd/guardian has until
// the Windows layer is merged. Locks read as unresponsive, so nothing is ever believed free.
type Unimplemented struct{}

var _ Platform = Unimplemented{}

func (Unimplemented) QueryLock(string, string) LockState { return LockState{State: LockUnresponsive} }
func (Unimplemented) AcquireLock(string, string, string) (Lock, LockState, error) {
	return nil, LockState{State: LockUnresponsive}, ErrNoPlatform
}
func (Unimplemented) Task(string) Task                              { return unimplementedTask{} }
func (Unimplemented) ProcessTable() []ProcRow                       { return nil }
func (Unimplemented) PIDAlive(int64) bool                           { return false }
func (Unimplemented) PipeHeld(string, time.Duration) bool           { return false }
func (Unimplemented) DPAPIUnprotect(string, string) (string, error) { return "", ErrNoPlatform }
func (Unimplemented) ExecFile(string, []string, ExecOptions) ExecResult {
	return ExecResult{Code: 1, Err: ErrNoPlatform}
}
func (Unimplemented) DiskSpace(string) (float64, float64, error) { return 0, 0, ErrNoPlatform }
func (Unimplemented) TransientRenameError(error) bool            { return false }
func (Unimplemented) OSRelease() string                          { return "" }
func (Unimplemented) FinalPath(string) (string, error)           { return "", ErrNoPlatform }
func (Unimplemented) VerifySignature(string) (string, error)     { return "", ErrNoPlatform }

type unimplementedTask struct{}

func (unimplementedTask) Install(TaskSpec) error { return ErrNoPlatform }
func (unimplementedTask) Remove() (bool, error)  { return false, ErrNoPlatform }
func (unimplementedTask) RunNow() bool           { return false }
func (unimplementedTask) Status() TaskStatus     { return TaskStatus{} }
