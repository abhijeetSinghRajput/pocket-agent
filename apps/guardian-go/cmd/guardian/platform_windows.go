//go:build windows

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/guardian"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/authenticode"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/disk"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/dpapi"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/pipelock"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/proc"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/schtasks"
)

func init() { newPlatform = func() (guardian.Platform, error) { return winPlatform{}, nil } }

// winPlatform is guardian.Platform on Windows: thin adapters over internal/platform.
type winPlatform struct{}

var _ guardian.Platform = winPlatform{}

func lockState(s pipelock.Status) guardian.LockState {
	switch s.State {
	case pipelock.Free:
		return guardian.LockState{State: guardian.LockFree}
	case pipelock.Held:
		return guardian.LockState{State: guardian.LockHeld, Info: guardian.LockInfo{
			Role: s.Info.Role, PID: s.Info.Pid, Version: s.Info.Version, Since: s.Info.Since}}
	}
	return guardian.LockState{State: guardian.LockUnresponsive}
}

func (winPlatform) QueryLock(home, role string) guardian.LockState {
	return lockState(pipelock.Query(home, role, pipelock.DefaultQueryTimeout, names.LockAddress))
}

func (winPlatform) AcquireLock(home, role, version string) (guardian.Lock, guardian.LockState, error) {
	l, st, err := pipelock.Acquire(home, role, version, names.LockAddress)
	if err != nil || l == nil {
		return nil, lockState(st), err
	}
	return l, guardian.LockState{}, nil
}

type winTask struct{ t *schtasks.Task }

func (winPlatform) Task(name string) guardian.Task { return winTask{schtasks.New(name)} }

func (w winTask) Install(spec guardian.TaskSpec) error {
	return w.t.Install(schtasks.Spec{UserID: spec.UserID, Command: spec.Command, Args: spec.Args})
}
func (w winTask) Remove() (bool, error) { return w.t.Remove() }
func (w winTask) RunNow() bool          { return w.t.RunNow() }
func (w winTask) Status() guardian.TaskStatus {
	s := w.t.Status()
	return guardian.TaskStatus{Installed: s.Installed, Status: s.Status, Command: s.Command}
}

func (winPlatform) ProcessTable() []guardian.ProcRow {
	rows := proc.Table()
	out := make([]guardian.ProcRow, len(rows))
	for i, r := range rows {
		out[i] = guardian.ProcRow{PID: int64(r.Pid), PPID: int64(r.Ppid), Cmd: r.Cmd}
	}
	return out
}

func (winPlatform) PIDAlive(pid int64) bool { return pid > 0 && proc.Alive(int(pid)) }

func (winPlatform) PipeHeld(address string, timeout time.Duration) bool {
	return pipelock.HeldAt(address, timeout)
}

func (winPlatform) DPAPIUnprotect(blob, entropy string) (string, error) {
	return dpapi.UnprotectText(blob, entropy)
}

func (winPlatform) ExecFile(cmd string, args []string, o guardian.ExecOptions) guardian.ExecResult {
	return execFile(cmd, args, o)
}

func (winPlatform) DiskSpace(path string) (float64, float64, error) {
	s, err := disk.Stat(path)
	if err != nil {
		return 0, 0, err
	}
	return float64(s.BlocksAvail) * float64(s.BlockSize), float64(s.Blocks) * float64(s.BlockSize), nil
}

// TransientRenameError: the Windows errors libuv reports as EPERM, EACCES or EBUSY.
func (winPlatform) TransientRenameError(err error) bool {
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		return false
	}
	switch errno {
	case windows.ERROR_ACCESS_DENIED, windows.ERROR_SHARING_VIOLATION, windows.ERROR_LOCK_VIOLATION,
		windows.ERROR_NOACCESS, windows.ERROR_CANT_ACCESS_FILE, windows.ERROR_BUSY:
		return true
	}
	return false
}

// OSRelease is os.release(): major.minor.build (RtlGetVersion, as libuv).
func (winPlatform) OSRelease() string {
	v := windows.RtlGetVersion()
	return fmt.Sprintf("%d.%d.%d", v.MajorVersion, v.MinorVersion, v.BuildNumber)
}

// cappedBuffer is execFile's maxBuffer: past the cap the child is stopped.
type cappedBuffer struct {
	buf    bytes.Buffer
	max    int
	over   bool
	cancel func()
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if c.buf.Len()+len(p) > c.max {
		c.buf.Write(p[:max(0, c.max-c.buf.Len())])
		if !c.over {
			c.over = true
			c.cancel()
		}
		return len(p), nil
	}
	return c.buf.Write(p)
}

// execFile is child_process.execFile(cmd, args, {windowsHide: true, timeout, maxBuffer, env}):
// an error for a non-zero exit, a timeout, a program that would not start, or too much output.
func execFile(cmd string, args []string, o guardian.ExecOptions) guardian.ExecResult {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if o.Timeout > 0 {
		var c2 context.CancelFunc
		ctx, c2 = context.WithTimeout(ctx, o.Timeout)
		defer c2()
	}
	limit := o.MaxBuffer
	if limit <= 0 {
		limit = 1024 * 1024
	}
	c := exec.CommandContext(ctx, cmd, args...)
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	switch {
	case o.CleanEnv:
		c.Env = append([]string{}, o.Env...)
	case len(o.Env) > 0:
		c.Env = append(os.Environ(), o.Env...)
	}
	c.Dir = o.Dir
	out := &cappedBuffer{max: limit, cancel: cancel}
	errb := &cappedBuffer{max: limit, cancel: cancel}
	c.Stdout, c.Stderr = out, errb
	err := c.Run()
	r := guardian.ExecResult{Stdout: out.buf.String(), Stderr: errb.buf.String()}
	switch {
	case out.over || errb.over:
		r.Code, r.Err = 1, errors.New("maxBuffer exceeded")
	case ctx.Err() != nil && err != nil:
		r.Code, r.Err = 1, errors.New("timed out")
	case err != nil:
		r.Code, r.Err = 1, err
		var ee *exec.ExitError
		if errors.As(err, &ee) && ee.ExitCode() >= 0 {
			r.Code = ee.ExitCode()
		}
	}
	return r
}

// FinalPath is GetFinalPathNameByHandle (FILE_NAME_NORMALIZED, VOLUME_NAME_DOS) of the file,
// opened with its reparse points followed (the final target).
func (winPlatform) FinalPath(path string) (string, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	h, err := windows.CreateFile(p, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(h)
	buf := make([]uint16, 1024)
	for {
		n, err := windows.GetFinalPathNameByHandle(h, &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", err
		}
		if int(n) < len(buf) {
			s := windows.UTF16ToString(buf[:n])
			switch {
			case strings.HasPrefix(s, `\\?\UNC\`):
				return `\\` + s[len(`\\?\UNC\`):], nil
			case strings.HasPrefix(s, `\\?\`):
				return s[len(`\\?\`):], nil
			}
			return s, nil
		}
		buf = make([]uint16, n+1)
	}
}

func (winPlatform) VerifySignature(path string) (string, error) {
	s, err := authenticode.Verify(path)
	return s.Organization, err
}
