//go:build unix

package disk

import "syscall"

// Stat is statfsSync(path) on POSIX.
func Stat(path string) (Space, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return Space{}, err
	}
	return Space{BlockSize: uint64(st.Bsize), Blocks: uint64(st.Blocks), BlocksAvail: uint64(st.Bavail)}, nil
}
