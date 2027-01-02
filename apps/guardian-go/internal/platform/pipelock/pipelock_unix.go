//go:build unix

package pipelock

import (
	"bytes"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

// FreshInterval is how often a socket outside the home is touched (instance-lock.ts keepFresh).
const FreshInterval = time.Hour

// answerLinger is how long a holder keeps a connection whose client has not closed its end after
// the line was sent (Node keeps a half-open socket until the client closes it; a bound here keeps
// a silent client from holding a goroutine forever).
const answerLinger = 10 * time.Second

// QueryAt is queryLock for the unix socket `address`. Node's mapping: ENOENT (no socket file) and
// ECONNREFUSED (a file nobody listens on: a dead holder's, or not a socket) are Free; any other
// error, no complete line within the timeout, the end of the stream before a line, or a line that
// is not {pid: integer} is Unresponsive.
func QueryAt(address string, timeout time.Duration) Status {
	deadline := time.Now().Add(timeout)
	d := net.Dialer{Deadline: deadline}
	c, err := d.Dial("unix", address)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED) {
			return Status{State: Free}
		}
		return Status{State: Unresponsive}
	}
	defer c.Close()
	_ = c.SetReadDeadline(deadline)
	var data []byte
	buf := make([]byte, 1024)
	for {
		n, err := c.Read(buf)
		data = append(data, buf[:n]...)
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			return parseLine(data[:i])
		}
		if err != nil || len(data) > 64*1024 {
			// io.EOF ('end' before a line), the timeout, or another error.
			return Status{State: Unresponsive}
		}
	}
}

// Lock is a held instance lock. Keep it referenced for as long as the lock must be held.
type Lock struct {
	address string
	line    []byte
	ln      *net.UnixListener
	stop    chan struct{}
	done    chan struct{}
	once    sync.Once
}

// Address is the socket path.
func (l *Lock) Address() string { return l.address }

// listen binds the socket. The listener does not unlink the file itself: Release removes it after
// closing, as Node's release() does (server.close(), then rmSync).
func listen(address string) (*net.UnixListener, error) {
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: address, Net: "unix"})
	if err != nil {
		return nil, err
	}
	ln.SetUnlinkOnClose(false)
	return ln, nil
}

// AcquireAt is InstanceLock.acquire for the socket `address`. The socket is touched hourly when its
// name is not Node's in-home `.<role>.sock` (see Acquire, which decides by the home instead).
func AcquireAt(address, role, version string) (*Lock, Status, error) {
	return acquireUnix(address, role, version, filepath.Base(address) != "."+role+".sock")
}

// acquire is Acquire's POSIX step: a socket whose folder is not the home is kept fresh
// (path.dirname(address) !== path.resolve(home)).
func acquire(home, address, role, version string) (*Lock, Status, error) {
	abs, err := filepath.Abs(home)
	if err != nil {
		abs = filepath.Clean(home)
	}
	return acquireUnix(address, role, version, filepath.Dir(address) != abs)
}

// acquireUnix: listen; on EADDRINUSE ask who is there; held or unresponsive is reported, free (a
// socket file nobody answers on) is unlinked and listened on again; two attempts, then the
// holder's state. Any other listen error is returned (Node throws). unlink, as rmSync without
// `recursive`, never removes a folder: then the free state is reported, not taken over.
func acquireUnix(address, role, version string, fresh bool) (*Lock, Status, error) {
	for attempt := 0; attempt < 2; attempt++ {
		ln, err := listen(address)
		if err == nil {
			l := &Lock{
				address: address,
				line:    Line(role, int64(os.Getpid()), version, time.Now().UnixMilli()),
				ln:      ln,
				stop:    make(chan struct{}),
				done:    make(chan struct{}),
			}
			go l.serve()
			if fresh {
				go l.keepFresh()
			}
			return l, Status{}, nil
		}
		if !errors.Is(err, syscall.EADDRINUSE) {
			return nil, Status{}, err
		}
		held := QueryAt(address, DefaultQueryTimeout)
		if held.State != Free {
			return nil, held, nil
		}
		if err := syscall.Unlink(address); err != nil && !errors.Is(err, syscall.ENOENT) {
			return nil, held, nil
		}
	}
	return nil, QueryAt(address, DefaultQueryTimeout), nil
}

// serve answers every client with the line, as net.createServer((c) => c.end(line)).
func (l *Lock) serve() {
	defer close(l.done)
	for {
		c, err := l.ln.AcceptUnix()
		if err != nil {
			select {
			case <-l.stop:
				return
			default:
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				continue
			}
			if errors.Is(err, net.ErrClosed) {
				return
			}
			time.Sleep(50 * time.Millisecond) // EMFILE and the like: try again
			continue
		}
		go answer(c, l.line)
	}
}

// answer is c.end(line): the line, then this side's end of the stream (FIN), so the client reads
// the line and then 'end'. The connection is closed when the client closes its end, or after
// answerLinger.
func answer(c *net.UnixConn, line []byte) {
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(answerLinger))
	if _, err := c.Write(line); err != nil {
		return
	}
	_ = c.CloseWrite()
	buf := make([]byte, 512)
	for {
		if _, err := c.Read(buf); err != nil {
			return
		}
	}
}

// keepFresh touches the socket hourly so an age-based /tmp cleaner (tmpfiles' 10 days) keeps it.
func (l *Lock) keepFresh() {
	t := time.NewTicker(FreshInterval)
	defer t.Stop()
	for {
		select {
		case <-l.stop:
			return
		case <-t.C:
			now := time.Now()
			_ = os.Chtimes(l.address, now, now)
		}
	}
}

// Release frees the lock (server.close(), then the socket file is removed): no new client is
// answered; answers in flight finish.
func (l *Lock) Release() {
	l.once.Do(func() {
		close(l.stop)
		_ = l.ln.Close()
		<-l.done
		_ = syscall.Unlink(l.address)
	})
}

// HeldAt is session-host/protocol.ts pipeHeld: something accepts a connection on the socket (a bare
// connect, closed at once, nothing read or written).
func HeldAt(address string, timeout time.Duration) bool {
	c, err := net.DialTimeout("unix", address, timeout)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}
