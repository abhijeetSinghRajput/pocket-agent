package proc

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestLinuxTableFromFakeProc(t *testing.T) {
	root := t.TempDir()
	put := func(pid, stat string, cmdline []byte) {
		d := filepath.Join(root, pid)
		os.MkdirAll(d, 0o755)
		if stat != "" {
			os.WriteFile(filepath.Join(d, "stat"), []byte(stat), 0o644)
		}
		if cmdline != nil {
			os.WriteFile(filepath.Join(d, "cmdline"), cmdline, 0o644)
		}
	}
	put("1", "1 (systemd) S 0 1 1 0 -1", []byte("/sbin/init\x00splash\x00"))
	put("20", "20 (a) b) (c) R 7 20 20 0", []byte("node\x00cli.js\x00start\x00"))
	put("30", "30 (kworker/0:1) I 2 0 0", []byte{})
	put("40", "40 (x) S 1 40", []byte("bad\xff\xfe\x00 \x00"))
	put("50", "", []byte("gone")) // no stat: exited meanwhile
	put("self", "1 (x) S 0", []byte("x"))
	os.MkdirAll(filepath.Join(root, "sys"), 0o755)
	got := tableFrom(root)
	byPid := map[int]Row{}
	for _, r := range got {
		byPid[r.Pid] = r
	}
	want := map[int]Row{
		1:  {1, 0, "/sbin/init splash"},
		20: {20, 7, "node cli.js start"},
		30: {30, 2, ""},
		40: {40, 1, "bad��"},
	}
	if !reflect.DeepEqual(byPid, want) {
		t.Errorf("table = %#v", byPid)
	}
}
