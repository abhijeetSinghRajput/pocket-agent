//go:build windows

package pipelock

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"sync"
	"testing"
	"time"
)

// testAddress stands in for names.LockAddress (that rule is tested against the fixtures there).
func testAddress(home, role string) string {
	return `\\.\pipe\pocket-agent-gotest-` + role + "-" + home
}

func uniqueHome(t *testing.T) string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func TestAcquireQueryRelease(t *testing.T) {
	home := uniqueHome(t)
	if s := Query(home, RoleUpdate, time.Second, testAddress); s.State != Free {
		t.Fatalf("before: %v", s.State)
	}
	l, _, err := Acquire(home, RoleUpdate, "test-1", testAddress)
	if err != nil || l == nil {
		t.Fatalf("acquire: %v %v", l, err)
	}
	s := Query(home, RoleUpdate, time.Second, testAddress)
	if s.State != Held || s.Info.Pid != int64(os.Getpid()) || s.Info.Role != RoleUpdate || s.Info.Version != "test-1" {
		t.Fatalf("held: %+v", s)
	}
	// Many at once: every one answered.
	var wg sync.WaitGroup
	bad := make(chan State, 20)
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if s := Query(home, RoleUpdate, 2*time.Second, testAddress); s.State != Held {
				bad <- s.State
			}
		}()
	}
	wg.Wait()
	close(bad)
	for st := range bad {
		t.Errorf("concurrent query: %v", st)
	}
	l2, held, err := Acquire(home, RoleUpdate, "test-2", testAddress)
	if err != nil || l2 != nil || held.State != Held || held.Info.Version != "test-1" {
		t.Fatalf("second acquire: %v %+v %v", l2, held, err)
	}
	l.Release()
	l.Release() // twice is fine
	if s := Query(home, RoleUpdate, time.Second, testAddress); s.State != Free {
		t.Fatalf("after release: %v", s.State)
	}
	l3, _, err := Acquire(home, RoleUpdate, "test-3", testAddress)
	if err != nil || l3 == nil {
		t.Fatalf("re-acquire: %v", err)
	}
	l3.Release()
}
