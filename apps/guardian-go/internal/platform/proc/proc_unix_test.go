//go:build unix

package proc

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestUnixTableHasThisProcess(t *testing.T) {
	rows := Table()
	if len(rows) < 2 {
		t.Fatalf("only %d rows", len(rows))
	}
	for _, r := range rows {
		if r.Pid == os.Getpid() {
			if r.Ppid != os.Getppid() {
				t.Errorf("ppid %d, want %d", r.Ppid, os.Getppid())
			}
			if !strings.Contains(r.Cmd, ".test") {
				t.Errorf("cmd %q", r.Cmd)
			}
			return
		}
	}
	t.Error("this process is missing")
}

func TestUnixTableSeesAChildWithItsArguments(t *testing.T) {
	c := exec.Command("sleep", "30")
	if err := c.Start(); err != nil {
		t.Skip(err)
	}
	defer c.Process.Kill()
	for _, r := range Table() {
		if r.Pid == c.Process.Pid {
			if r.Ppid != os.Getpid() || !strings.HasSuffix(r.Cmd, "sleep 30") {
				t.Errorf("row %+v", r)
			}
			return
		}
	}
	t.Error("child missing")
}

func TestUnixAliveAndKillTree(t *testing.T) {
	if !Alive(os.Getpid()) {
		t.Error("self not alive")
	}
	if Alive(0) || Alive(-1) {
		t.Error("group addresses count as alive")
	}
	if !Alive(1) {
		t.Error("pid 1 (EPERM or ours) must be alive")
	}
	c := exec.Command("sleep", "30")
	if err := c.Start(); err != nil {
		t.Skip(err)
	}
	pid := c.Process.Pid
	KillTree(pid)
	_ = c.Wait()
	time.Sleep(10 * time.Millisecond)
	if Alive(pid) {
		t.Error("still alive after KillTree")
	}
}

func TestParsePsOnThisSystem(t *testing.T) {
	out, err := exec.Command("ps", "-axo", "pid=,ppid=,command=").Output()
	if err != nil {
		t.Skip("no ps:", err)
	}
	rows := ParsePs(string(out))
	for _, r := range rows {
		if r.Pid == os.Getpid() {
			if r.Ppid != os.Getppid() {
				t.Errorf("ppid %d", r.Ppid)
			}
			return
		}
	}
	t.Errorf("self missing from %d ps rows", len(rows))
}
