// Command guardian is the Go port of the Pocket Agent Guardian (apps/local-agent/src/guardian).
// The TypeScript Guardian is the behavioural reference; see apps/guardian-go/README.md.
//
//	guardian --home <dir>   guard the state directory <dir> (main() in main.ts)
//	guardian --version      print the Guardian version it reproduces
//	guardian --self-test    check this build (pinned keys, signing, OS layer) and exit 0 / 1
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/guardian"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/sig"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// newPlatform is the OS layer: platform_windows.go wires internal/platform; elsewhere it fails
// clearly (platform_other.go) and the Guardian refuses to run rather than guard without eyes.
var newPlatform = func() (guardian.Platform, error) { return nil, guardian.ErrNoPlatform }

// arg is arg(n) of main.ts: the value after the flag.
func arg(args []string, name string) (string, bool) {
	for i, a := range args {
		if a == name {
			if i+1 < len(args) {
				return args[i+1], true
			}
			return "", true
		}
	}
	return "", false
}

func has(args []string, name string) bool {
	_, ok := arg(args, name)
	return ok
}

// selfTest: the pinned keys parse, a payload signed here verifies, and the OS layer works (what
// a new build must pass before a slot switch: a seam for G4's self-update). With home, it also
// reads that home's locks, tasks and key (read only: nothing there changes).
func selfTest(home string, out io.Writer) error {
	for _, set := range []map[string]string{guardian.PinnedActionKeys, guardian.PinnedReleaseKeys} {
		if _, err := sig.KeysFromSPKI(set); err != nil {
			return err
		}
	}
	seed := sha256.Sum256([]byte("guardian-self-test"))
	k := ed25519.NewKeyFromSeed(seed[:])
	s, err := sig.SignPayload(k, struct {
		Kind string `js:"kind"`
	}{"self-test"})
	if err != nil {
		return err
	}
	b, err := base64.StdEncoding.DecodeString(s.Signature)
	if err != nil || !ed25519.Verify(k.Public().(ed25519.PublicKey), []byte(s.Payload), b) {
		return errors.New("a signature made here does not verify")
	}
	p, err := newPlatform()
	if err != nil {
		return err
	}
	return platformSelfTest(p, home, out)
}

// platformSelfTest exercises the OS layer without changing any state: a lock on a home nothing
// else names (taken, queried, released), a task status query for a task that does not exist,
// DPAPI on a malformed blob, the process table, disk space and this binary run through
// ExecFile; then, for --home, that home's lock states, task statuses and key readability.
func platformSelfTest(p guardian.Platform, home string, out io.Writer) error {
	var nonce [8]byte
	_, _ = rand.Read(nonce[:])
	tag := hex.EncodeToString(nonce[:])
	scratch := filepath.Join(os.TempDir(), "pa-guardian-self-test-"+tag) // never created
	if st := p.QueryLock(scratch, guardian.RoleGuardian); st.State != guardian.LockFree {
		return fmt.Errorf("lock: a fresh name reads %s, not free", st.State)
	}
	l, st, err := p.AcquireLock(scratch, guardian.RoleGuardian, guardian.Version)
	if err != nil || l == nil {
		return fmt.Errorf("lock: cannot take a fresh lock (%s): %v", st.State, err)
	}
	held := p.QueryLock(scratch, guardian.RoleGuardian)
	l.Release()
	if held.State != guardian.LockHeld || held.Info.PID != int64(os.Getpid()) || held.Info.Version != guardian.Version {
		return fmt.Errorf("lock: our own lock reads %+v", held)
	}
	if st := p.QueryLock(scratch, guardian.RoleGuardian); st.State != guardian.LockFree {
		return fmt.Errorf("lock: still %s after release", st.State)
	}
	fmt.Fprintln(out, "lock: take, query, release ok")
	if s := p.Task("Pocket Agent Guardian self-test " + tag).Status(); s.Installed {
		return errors.New("task: a task that does not exist reads as installed")
	}
	fmt.Fprintln(out, "task: status query ok")
	if _, err := p.DPAPIUnprotect("bm90IGEgYmxvYg==", "pocket-agent-guardian-key-v1"); err == nil {
		return errors.New("dpapi: a malformed blob was unprotected")
	}
	fmt.Fprintln(out, "dpapi: refuses a malformed blob")
	found := false
	for _, r := range p.ProcessTable() {
		found = found || r.PID == int64(os.Getpid())
	}
	if !found {
		return errors.New("process table: this process is not in it")
	}
	if !p.PIDAlive(int64(os.Getpid())) {
		return errors.New("process table: this process reads as dead")
	}
	fmt.Fprintln(out, "process table ok")
	if free, total, err := p.DiskSpace(os.TempDir()); err != nil || total <= 0 || free < 0 {
		return fmt.Errorf("disk: %v", err)
	}
	if self, err := os.Executable(); err == nil {
		r := p.ExecFile(self, []string{"--version"}, guardian.ExecOptions{Timeout: 20 * time.Second})
		if r.Err != nil || strings.TrimSpace(r.Stdout) != guardian.Version {
			return fmt.Errorf("exec: %q %v", r.Stdout, r.Err)
		}
		fmt.Fprintln(out, "exec ok")
		if final, err := p.FinalPath(self); err != nil || !strings.EqualFold(filepath.Base(final), filepath.Base(self)) {
			return fmt.Errorf("final path: %q %v", final, err)
		}
		fmt.Fprintln(out, "final path ok")
	}
	fmt.Fprintln(out, "os", p.OSRelease())
	if home == "" {
		return nil
	}
	home = winpath.Resolve(home)
	for _, role := range []string{guardian.RoleAgent, guardian.RoleSupervisor, guardian.RoleGuardian, guardian.RoleUpdate} {
		fmt.Fprintf(out, "home lock %s: %s\n", role, p.QueryLock(home, role).State)
	}
	if cfg := guardian.ReadConfig(home); cfg != nil {
		for _, name := range []string{cfg.SupervisorTask, cfg.GuardianTask} {
			if name != "" {
				s := p.Task(name).Status()
				fmt.Fprintf(out, "home task %q: installed=%v status=%q\n", name, s.Installed, s.Status)
			}
		}
	} else {
		fmt.Fprintln(out, "home: no guardian.json")
	}
	if b, err := os.ReadFile(guardian.KeyFile(home)); err == nil {
		_, err := p.DPAPIUnprotect(strings.TrimSpace(string(b)), "pocket-agent-guardian-key-v1")
		fmt.Fprintf(out, "home key: readable=%v\n", err == nil)
	}
	return nil
}

func main() {
	args := os.Args[1:]
	switch {
	case has(args, "--version"):
		fmt.Println(guardian.Version)
		return
	case has(args, "--self-test"):
		home, _ := arg(args, "--home")
		if err := selfTest(home, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, "guardian self-test failed:", err)
			os.Exit(1)
		}
		fmt.Println("ok")
		return
	}
	home, _ := arg(args, "--home")
	p, err := newPlatform()
	if err != nil {
		fmt.Fprintln(os.Stderr, "guardian (go):", err)
		os.Exit(2)
	}
	os.Exit(guardian.Run(guardian.Options{Home: home, Platform: p}))
}
