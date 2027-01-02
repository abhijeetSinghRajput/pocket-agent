//go:build unix

package pipelock

import (
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func shortDir(t *testing.T) string {
	t.Helper()
	// t.TempDir() can be too deep for a socket path on macOS; /tmp is short everywhere.
	d, err := os.MkdirTemp("/tmp", "pl-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	return d
}

func inHome(home, role string) string { return filepath.Join(home, "."+role+".sock") }

func TestUnixAcquireQueryRelease(t *testing.T) {
	home := shortDir(t)
	for _, role := range []string{RoleAgent, RoleSupervisor, RoleGuardian, RoleUpdate} {
		addr := inHome(home, role)
		if s := QueryAt(addr, time.Second); s.State != Free {
			t.Fatalf("%s: before: %v", role, s.State)
		}
		if HeldAt(addr, time.Second) {
			t.Fatalf("%s: HeldAt before", role)
		}
		l, _, err := Acquire(home, role, "v1", inHome)
		if err != nil || l == nil {
			t.Fatalf("%s: acquire: %v", role, err)
		}
		s := QueryAt(addr, time.Second)
		if s.State != Held || s.Info.Pid != int64(os.Getpid()) || s.Info.Role != role || s.Info.Version != "v1" {
			t.Fatalf("%s: query: %+v", role, s)
		}
		if !HeldAt(addr, time.Second) {
			t.Fatalf("%s: HeldAt", role)
		}
		l2, st, err := Acquire(home, role, "v2", inHome)
		if err != nil || l2 != nil || st.State != Held || st.Info.Version != "v1" {
			t.Fatalf("%s: second acquire: %v %+v %v", role, l2, st, err)
		}
		l.Release()
		if _, err := os.Lstat(addr); !os.IsNotExist(err) {
			t.Fatalf("%s: socket file left after release: %v", role, err)
		}
		if s := QueryAt(addr, time.Second); s.State != Free {
			t.Fatalf("%s: after: %v", role, s.State)
		}
	}
}

func TestUnixStaleSocketIsRemoved(t *testing.T) {
	home := shortDir(t)
	addr := inHome(home, RoleAgent)
	// A socket file nobody listens on (a dead holder's): bind without listen, then close.
	fd, err := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Bind(fd, &syscall.SockaddrUnix{Name: addr}); err != nil {
		t.Fatal(err)
	}
	syscall.Close(fd)
	if s := QueryAt(addr, time.Second); s.State != Free {
		t.Fatalf("stale socket: %v (ECONNREFUSED must be free)", s.State)
	}
	l, _, err := Acquire(home, RoleAgent, "v", inHome)
	if err != nil || l == nil {
		t.Fatalf("acquire over a stale socket: %v", err)
	}
	defer l.Release()
	if s := QueryAt(addr, time.Second); s.State != Held {
		t.Fatalf("after takeover: %v", s.State)
	}
}

func TestUnixFolderAtAddressIsNeverRemoved(t *testing.T) {
	home := shortDir(t)
	addr := inHome(home, RoleAgent)
	if err := os.Mkdir(addr, 0o700); err != nil {
		t.Fatal(err)
	}
	l, st, err := Acquire(home, RoleAgent, "v", inHome)
	if l != nil {
		l.Release()
		t.Fatal("took a folder's place")
	}
	if err != nil {
		// Node throws for anything but EADDRINUSE; a folder gives EADDRINUSE, then free, kept.
		t.Fatalf("err %v", err)
	}
	if st.State != Free {
		t.Fatalf("state %v", st.State)
	}
	if fi, err := os.Stat(addr); err != nil || !fi.IsDir() {
		t.Fatal("folder removed")
	}
}

func TestUnixUnresponsiveHolder(t *testing.T) {
	home := shortDir(t)
	addr := inHome(home, RoleGuardian)
	ln, err := net.Listen("unix", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	var held []net.Conn
	var mu sync.Mutex
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			held = append(held, c) // never answers
			mu.Unlock()
		}
	}()
	t0 := time.Now()
	if s := QueryAt(addr, 300*time.Millisecond); s.State != Unresponsive {
		t.Fatalf("silent holder: %v", s.State)
	}
	if time.Since(t0) > 2*time.Second {
		t.Fatal("timeout not honoured")
	}
	l, st, err := Acquire(home, RoleGuardian, "v", inHome)
	if l != nil || err != nil || st.State != Unresponsive {
		t.Fatalf("acquire over a hung holder: %v %v %v", l, st.State, err)
	}
	// The end of the stream before a line, and a bad line.
	for _, reply := range []string{"", `{"pid":"x"}` + "\n", `{"pid":3}`} {
		ln2, _ := net.Listen("unix", addr+"2")
		go func(r string) {
			c, err := ln2.Accept()
			if err == nil {
				c.Write([]byte(r))
				c.Close()
			}
		}(reply)
		if s := QueryAt(addr+"2", time.Second); s.State != Unresponsive {
			t.Errorf("reply %q: %v", reply, s.State)
		}
		ln2.Close()
	}
	mu.Lock()
	for _, c := range held {
		c.Close()
	}
	mu.Unlock()
}

func TestUnixSilentClientDoesNotBlockOthers(t *testing.T) {
	home := shortDir(t)
	l, _, err := Acquire(home, RoleAgent, "v", inHome)
	if err != nil || l == nil {
		t.Fatal(err)
	}
	defer l.Release()
	silent, err := net.Dial("unix", l.Address())
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if s := QueryAt(l.Address(), 2*time.Second); s.State != Held {
				t.Errorf("concurrent query: %v", s.State)
			}
		}()
	}
	wg.Wait()
}

func TestUnixFreshOnlyOutsideHome(t *testing.T) {
	home := shortDir(t)
	other := shortDir(t)
	out := func(h, role string) string { return filepath.Join(other, "pocket-agent-x-"+role+".sock") }
	l, _, err := Acquire(home, RoleAgent, "v", out)
	if err != nil || l == nil {
		t.Fatal(err)
	}
	l.Release()
	if !strings.HasPrefix(l.Address(), other) {
		t.Fatal(l.Address())
	}
}

func TestPrivateRuntimeDir(t *testing.T) {
	base := shortDir(t)
	d, err := PrivateRuntimeDir(base)
	if err != nil {
		t.Fatal(err)
	}
	fi, _ := os.Lstat(d)
	if fi.Mode().Perm() != 0o700 || !fi.IsDir() {
		t.Fatalf("mode %v", fi.Mode())
	}
	if err := os.Chmod(d, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := PrivateRuntimeDir(base); err == nil {
		t.Fatal("a folder open to others accepted")
	}
	os.Remove(d)
	if err := os.Symlink(base, d); err != nil {
		t.Fatal(err)
	}
	if _, err := PrivateRuntimeDir(base); err == nil {
		t.Fatal("a symlink accepted")
	}
}

func TestOnDrvFs(t *testing.T) {
	if OnDrvFs("/tmp") {
		t.Error("/tmp")
	}
	want := onLinux
	if OnDrvFs("/mnt/c/Users/x") != want || OnDrvFs("/MNT/D/") != want {
		t.Error("/mnt/<letter>/ paths")
	}
	if OnDrvFs("/mnt/cc/x") || OnDrvFs("/mnt/c") != want {
		t.Error("/mnt/cc")
	}
}
