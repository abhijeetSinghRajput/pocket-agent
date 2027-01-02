//go:build windows

package proc

import (
	"context"
	"os/exec"
	"strconv"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Table is processTable() on Windows: every process with its parent and command line. Best effort:
// empty on failure, "" for a command line that can't be read (System, protected processes, ...).
func Table() []Row {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return []Row{}
	}
	defer windows.CloseHandle(snap)
	rows := []Row{}
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		rows = append(rows, Row{Pid: int(e.ProcessID), Ppid: int(e.ParentProcessID), Cmd: commandLine(e.ProcessID)})
	}
	return rows
}

// commandLine reads a process's command line as Win32_Process.CommandLine does (the PEB's
// ProcessParameters.CommandLine), through ProcessCommandLineInformation (Windows 8.1+), which
// needs only PROCESS_QUERY_LIMITED_INFORMATION.
func commandLine(pid uint32) string {
	if pid == 0 {
		return ""
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)
	buf := make([]byte, 2048)
	for tries := 0; tries < 4; tries++ {
		var n uint32
		err := windows.NtQueryInformationProcess(h, windows.ProcessCommandLineInformation,
			unsafe.Pointer(&buf[0]), uint32(len(buf)), &n)
		if err == nil {
			us := (*windows.NTUnicodeString)(unsafe.Pointer(&buf[0]))
			if us.Buffer == nil || us.Length == 0 {
				return ""
			}
			return windows.UTF16ToString(unsafe.Slice(us.Buffer, us.Length/2))
		}
		if (err == windows.STATUS_INFO_LENGTH_MISMATCH || err == windows.STATUS_BUFFER_TOO_SMALL ||
			err == windows.STATUS_BUFFER_OVERFLOW) && n > uint32(len(buf)) && n < 1<<20 {
			buf = make([]byte, n)
			continue
		}
		return ""
	}
	return ""
}

const stillActive = 259

// Alive is isAlive(pid) (process.kill(pid, 0) through libuv): OpenProcess with libuv's access;
// access denied counts as alive (EPERM), an invalid PID or an exit code other than STILL_ACTIVE
// as gone.
func Alive(pid int) bool {
	if pid < 0 || uint64(pid) > 0xFFFFFFFF {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_TERMINATE|windows.PROCESS_QUERY_INFORMATION|windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return err == windows.ERROR_ACCESS_DENIED
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return err == windows.ERROR_ACCESS_DENIED
	}
	return code == stillActive
}

// KillTree is killTree(pid) on Windows: `taskkill.exe /PID <pid> /T /F`, its result ignored.
func KillTree(pid int) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "taskkill.exe", "/PID", strconv.Itoa(pid), "/T", "/F")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	_ = cmd.Run()
}
