//go:build unix

package pipelock

import (
	"fmt"
	"os"
	"path"
	"regexp"
	"strconv"
	"syscall"
)

// PrivateRuntimeDir is instance-lock.ts lockRuntimeDir (xplat-supervision): <base>/pocket-agent-<uid>
// (base "/tmp" when ""), made 0700, and used only when it is a real folder (not a symlink) owned by
// this user and closed to group and others, so another user of a shared /tmp can neither plant nor
// take a lock there. The same path in every environment (a login shell, cron, systemd and launchd
// see different XDG_RUNTIME_DIR / TMPDIR). The naming rule that picks it (a home path of 100 bytes
// or more, or a home on DrvFs) belongs to names.LockAddress.
func PrivateRuntimeDir(base string) (string, error) {
	if base == "" {
		base = "/tmp"
	}
	uid := os.Getuid()
	dir := path.Join(base, "pocket-agent-"+strconv.Itoa(uid))
	_ = os.MkdirAll(dir, 0o700)
	var st syscall.Stat_t
	if err := syscall.Lstat(dir, &st); err != nil {
		return "", err
	}
	if st.Mode&syscall.S_IFMT != syscall.S_IFDIR || int(st.Uid) != uid || st.Mode&0o077 != 0 {
		return "", fmt.Errorf("%s is not a private folder of this user: the lock will not be put there", dir)
	}
	return dir, nil
}

var drvfsPath = regexp.MustCompile(`(?i)^/mnt/[a-z]/`)

// OnDrvFs is instance-lock.ts onDrvFs (xplat-supervision): the home is on a Windows drive mounted
// in WSL 2 (/mnt/<letter>/..., or a 9p file system), where unix sockets can't be created. Always
// false off Linux.
func OnDrvFs(home string) bool {
	abs := home
	if !path.IsAbs(abs) {
		wd, _ := os.Getwd()
		abs = path.Join(wd, abs)
	}
	if !onLinux {
		return false
	}
	if drvfsPath.MatchString(path.Clean(abs) + "/") {
		return true
	}
	return statfsIs9p(home)
}
