//go:build windows

package proc

import (
	"os"
	"strings"
	"testing"
)

func TestTableHasThisProcess(t *testing.T) {
	rows := Table()
	if len(rows) < 5 {
		t.Fatalf("only %d rows", len(rows))
	}
	for _, r := range rows {
		if r.Pid == os.Getpid() {
			if r.Ppid != os.Getppid() {
				t.Errorf("ppid %d, want %d", r.Ppid, os.Getppid())
			}
			if !strings.Contains(strings.ToLower(r.Cmd), ".test") {
				t.Errorf("cmd %q", r.Cmd)
			}
			return
		}
	}
	t.Error("this process is missing")
}

func TestAlive(t *testing.T) {
	if !Alive(os.Getpid()) {
		t.Error("this process is not alive")
	}
	if Alive(0x7ffffff0) {
		t.Error("an impossible pid is alive")
	}
}
