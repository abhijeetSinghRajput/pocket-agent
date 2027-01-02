package pipelock

import "syscall"

const onLinux = true

// v9fsMagic is V9FS_MAGIC: 9p, what WSL 2 mounts Windows drives with.
const v9fsMagic = 0x01021997

func statfsIs9p(p string) bool {
	var st syscall.Statfs_t
	return syscall.Statfs(p, &st) == nil && st.Type == v9fsMagic
}
