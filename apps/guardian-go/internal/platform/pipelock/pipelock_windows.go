//go:build windows

package pipelock

import (
	"bytes"
	"errors"
	"os"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var procWaitNamedPipeW = windows.NewLazySystemDLL("kernel32.dll").NewProc("WaitNamedPipeW")

func waitNamedPipe(name *uint16, ms uint32) {
	_, _, _ = procWaitNamedPipeW.Call(uintptr(unsafe.Pointer(name)), uintptr(ms))
}

// overlappedIO runs one overlapped call and waits for it (at most `wait`, forever when <0).
// It returns the bytes moved and the error; on timeout the I/O is cancelled and ERROR_SEM_TIMEOUT
// is returned.
func overlappedIO(h windows.Handle, wait time.Duration, start func(*windows.Overlapped) error) (uint32, error) {
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(ev)
	ov := &windows.Overlapped{HEvent: ev}
	err = start(ov)
	if err != nil && err != windows.ERROR_IO_PENDING {
		return 0, err
	}
	ms := uint32(windows.INFINITE)
	if wait >= 0 {
		ms = uint32(wait / time.Millisecond)
	}
	if r, _ := windows.WaitForSingleObject(ev, ms); r != windows.WAIT_OBJECT_0 {
		_ = windows.CancelIoEx(h, ov)
		var n uint32
		_ = windows.GetOverlappedResult(h, ov, &n, true)
		return n, windows.ERROR_SEM_TIMEOUT
	}
	var n uint32
	err = windows.GetOverlappedResult(h, ov, &n, false)
	return n, err
}

// QueryAt is queryLock for the pipe `address`. The error mapping is Node's: no such pipe (ENOENT)
// or a refused connection is Free; a busy pipe is waited for within the timeout; any other error,
// no complete line in time, the end of the stream before a line, or a line that is not
// {pid: integer} is Unresponsive.
func QueryAt(address string, timeout time.Duration) Status {
	deadline := time.Now().Add(timeout)
	name, err := windows.UTF16PtrFromString(address)
	if err != nil {
		return Status{State: Unresponsive}
	}
	var h windows.Handle
	for {
		// Read only (FILE_WRITE_ATTRIBUTES is what libuv adds for a read-only open); identification
		// only, so a pipe squatter can't impersonate this process.
		h, err = windows.CreateFile(name, windows.GENERIC_READ|windows.FILE_WRITE_ATTRIBUTES, 0, nil,
			windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
		if err == nil {
			break
		}
		switch err {
		case windows.ERROR_FILE_NOT_FOUND, windows.ERROR_PATH_NOT_FOUND, windows.ERROR_INVALID_NAME,
			windows.ERROR_BAD_PATHNAME, windows.ERROR_CONNECTION_REFUSED:
			return Status{State: Free}
		case windows.ERROR_PIPE_BUSY:
			left := time.Until(deadline)
			if left <= 0 {
				return Status{State: Unresponsive}
			}
			waitNamedPipe(name, uint32(left/time.Millisecond)+1)
			continue
		default:
			return Status{State: Unresponsive}
		}
	}
	defer windows.CloseHandle(h)
	var data []byte
	buf := make([]byte, 1024)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			return Status{State: Unresponsive}
		}
		n, err := overlappedIO(h, left, func(ov *windows.Overlapped) error {
			return windows.ReadFile(h, buf, nil, ov)
		})
		data = append(data, buf[:n]...)
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			return parseLine(data[:i])
		}
		if err != nil {
			// ERROR_BROKEN_PIPE: the end before a line ('end'); a timeout; or another error.
			return Status{State: Unresponsive}
		}
		if len(data) > 64*1024 {
			return Status{State: Unresponsive}
		}
	}
}

// Lock is a held instance lock. Keep it referenced for as long as the lock must be held.
type Lock struct {
	address string
	line    []byte
	stop    windows.Handle
	done    chan struct{}
	once    sync.Once
}

// Address is the pipe path.
func (l *Lock) Address() string { return l.address }

const pipeMode = windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT | windows.PIPE_REJECT_REMOTE_CLIENTS

func createInstance(name *uint16, first bool) (windows.Handle, error) {
	flags := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	return windows.CreateNamedPipe(name, flags, pipeMode, windows.PIPE_UNLIMITED_INSTANCES, 4096, 4096, 0, nil)
}

// AcquireAt is InstanceLock.acquire for the pipe `address`: the pipe is created with
// FILE_FLAG_FIRST_PIPE_INSTANCE, so it fails when any process already has an instance of it.
// ERROR_ACCESS_DENIED / ERROR_PIPE_BUSY there is libuv's EADDRINUSE: who holds it is asked and
// returned. Any other failure is an error (Node throws).
func AcquireAt(address, role, version string) (*Lock, Status, error) {
	name, err := windows.UTF16PtrFromString(address)
	if err != nil {
		return nil, Status{}, err
	}
	h, err := createInstance(name, true)
	if err == windows.ERROR_ACCESS_DENIED || err == windows.ERROR_PIPE_BUSY {
		return nil, QueryAt(address, DefaultQueryTimeout), nil
	}
	if err != nil {
		return nil, Status{}, &os.PathError{Op: "listen", Path: address, Err: err}
	}
	stop, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		windows.CloseHandle(h)
		return nil, Status{}, err
	}
	l := &Lock{
		address: address,
		line:    Line(role, int64(os.Getpid()), version, time.Now().UnixMilli()),
		stop:    stop,
		done:    make(chan struct{}),
	}
	go l.serve(name, h)
	return l, Status{}, nil
}

// connect waits for a client on h, or for Release. True when a client is connected.
func (l *Lock) connect(h windows.Handle) (bool, error) {
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return false, err
	}
	defer windows.CloseHandle(ev)
	ov := &windows.Overlapped{HEvent: ev}
	err = windows.ConnectNamedPipe(h, ov)
	switch err {
	case nil, windows.ERROR_PIPE_CONNECTED:
		return true, nil
	case windows.ERROR_IO_PENDING:
	default:
		return false, err
	}
	r, err := windows.WaitForMultipleObjects([]windows.Handle{ev, l.stop}, false, windows.INFINITE)
	if err != nil {
		return false, err
	}
	if r == windows.WAIT_OBJECT_0 {
		var n uint32
		if err := windows.GetOverlappedResult(h, ov, &n, false); err != nil {
			return false, err
		}
		return true, nil
	}
	_ = windows.CancelIoEx(h, ov)
	var n uint32
	_ = windows.GetOverlappedResult(h, ov, &n, true)
	return false, nil
}

func (l *Lock) stopped() bool {
	r, _ := windows.WaitForSingleObject(l.stop, 0)
	return r == windows.WAIT_OBJECT_0
}

// answer writes the line and closes this end. Closing (not DisconnectNamedPipe) lets the client
// read what is buffered and then see the end of the stream, as Node's socket.end(line) does.
func (l *Lock) answer(h windows.Handle) {
	_, _ = overlappedIO(h, 5*time.Second, func(ov *windows.Overlapped) error {
		return windows.WriteFile(h, l.line, nil, ov)
	})
	windows.CloseHandle(h)
}

// serve answers clients until Release. The next instance is always created before a connected one
// is handed off, so the name never has zero instances (another process could take it then).
func (l *Lock) serve(name *uint16, h windows.Handle) {
	defer close(l.done)
	for {
		ok, err := l.connect(h)
		if l.stopped() {
			windows.CloseHandle(h)
			return
		}
		if err != nil || !ok {
			// A client that came and went (ERROR_NO_DATA) or a transient failure: reuse h.
			_ = windows.DisconnectNamedPipe(h)
			if err != nil && !errors.Is(err, windows.ERROR_NO_DATA) {
				time.Sleep(50 * time.Millisecond)
			}
			continue
		}
		next, err := createInstance(name, false)
		if err != nil {
			// Can't make a second instance: answer on this one and keep it (flush, then disconnect).
			_, _ = overlappedIO(h, 2*time.Second, func(ov *windows.Overlapped) error {
				return windows.WriteFile(h, l.line, nil, ov)
			})
			flushed := make(chan struct{})
			go func() { _ = windows.FlushFileBuffers(h); close(flushed) }()
			select {
			case <-flushed:
			case <-time.After(2 * time.Second):
			}
			_ = windows.DisconnectNamedPipe(h)
			continue
		}
		go l.answer(h)
		h = next
	}
}

// Release frees the lock (server.close()): no new client is answered; answers in flight finish.
func (l *Lock) Release() {
	l.once.Do(func() {
		_ = windows.SetEvent(l.stop)
		<-l.done
		windows.CloseHandle(l.stop)
	})
}

// HeldAt is session-host/protocol.ts pipeHeld: something listens on the pipe (a bare connect,
// closed at once, nothing read or written). A busy pipe is waited for within the timeout.
func HeldAt(address string, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	name, err := windows.UTF16PtrFromString(address)
	if err != nil {
		return false
	}
	for {
		h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.FILE_WRITE_ATTRIBUTES, 0, nil,
			windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
		if err == nil {
			windows.CloseHandle(h)
			return true
		}
		left := time.Until(deadline)
		if err != windows.ERROR_PIPE_BUSY || left <= 0 {
			return false
		}
		waitNamedPipe(name, uint32(left/time.Millisecond)+1)
	}
}

// acquire is Acquire's per-OS step: on Windows the home plays no part.
func acquire(home, address, role, version string) (*Lock, Status, error) {
	return AcquireAt(address, role, version)
}
