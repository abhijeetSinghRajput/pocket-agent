//go:build unix

package disk

import (
	"os"
	"syscall"
	"testing"
)

func TestStatMatchesStatfs(t *testing.T) {
	wd, _ := os.Getwd()
	s, err := Stat(wd)
	if err != nil {
		t.Fatal(err)
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(wd, &st); err != nil {
		t.Fatal(err)
	}
	if s.BlockSize != uint64(st.Bsize) || s.Blocks != uint64(st.Blocks) || s.BlockSize == 0 || s.Blocks == 0 {
		t.Errorf("%+v vs %+v", s, st)
	}
	if s.FreeMB() > s.TotalMB() || s.TotalMB() <= 0 {
		t.Errorf("free %d total %d", s.FreeMB(), s.TotalMB())
	}
	if _, err := Stat("/nonexistent/pa-disk-test"); err == nil {
		t.Error("missing path stat'ed")
	}
}

func TestRoundMB(t *testing.T) {
	if (Space{BlockSize: 1, Blocks: 1048576 + 524288}).TotalMB() != 2 || (Space{BlockSize: 1, Blocks: 1048576 + 524287}).TotalMB() != 1 {
		t.Error("Math.round")
	}
}
