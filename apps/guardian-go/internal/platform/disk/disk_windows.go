//go:build windows

package disk

import (
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

var procGetDiskFreeSpaceW = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetDiskFreeSpaceW")

func getDiskFreeSpace(p string) (Space, error) {
	name, err := windows.UTF16PtrFromString(p)
	if err != nil {
		return Space{}, err
	}
	var spc, bps, free, total uint32
	r, _, e := procGetDiskFreeSpaceW.Call(uintptr(unsafe.Pointer(name)),
		uintptr(unsafe.Pointer(&spc)), uintptr(unsafe.Pointer(&bps)),
		uintptr(unsafe.Pointer(&free)), uintptr(unsafe.Pointer(&total)))
	if r == 0 {
		return Space{}, e
	}
	return Space{BlockSize: uint64(spc) * uint64(bps), Blocks: uint64(total), BlocksAvail: uint64(free)}, nil
}

// Stat is statfsSync(path) as libuv does it on Windows: GetDiskFreeSpaceW on the path, else on
// the root of its volume; bsize = sectors per cluster * bytes per sector, bavail = free clusters
// (this user's quota applies).
func Stat(path string) (Space, error) {
	s, err := getDiskFreeSpace(path)
	if err == nil {
		return s, nil
	}
	abs, aerr := filepath.Abs(path)
	if aerr != nil {
		return Space{}, err
	}
	p, perr := windows.UTF16PtrFromString(abs)
	if perr != nil {
		return Space{}, err
	}
	buf := make([]uint16, windows.MAX_PATH+1)
	if verr := windows.GetVolumePathName(p, &buf[0], uint32(len(buf))); verr != nil {
		return Space{}, err
	}
	return getDiskFreeSpace(windows.UTF16ToString(buf))
}
