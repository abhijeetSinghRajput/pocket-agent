//go:build windows

package dpapi

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

func blobOf(b []byte) *windows.DataBlob {
	if len(b) == 0 {
		return &windows.DataBlob{}
	}
	return &windows.DataBlob{Size: uint32(len(b)), Data: &b[0]}
}

func take(out *windows.DataBlob) []byte {
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	if out.Size == 0 {
		return []byte{}
	}
	return append([]byte(nil), unsafe.Slice(out.Data, out.Size)...)
}

// Protect is ProtectedData.Protect(data, entropy, CurrentUser): no description, UI forbidden.
func Protect(data, entropy []byte) ([]byte, error) {
	var out windows.DataBlob
	var ent *windows.DataBlob
	if len(entropy) > 0 {
		ent = blobOf(entropy)
	}
	if err := windows.CryptProtectData(blobOf(data), nil, ent, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return nil, err
	}
	return take(&out), nil
}

// Unprotect is ProtectedData.Unprotect(blob, entropy, CurrentUser). It fails for another user,
// another PC or other entropy.
func Unprotect(blob, entropy []byte) ([]byte, error) {
	var out windows.DataBlob
	var ent *windows.DataBlob
	if len(entropy) > 0 {
		ent = blobOf(entropy)
	}
	if err := windows.CryptUnprotectData(blobOf(blob), nil, ent, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return nil, err
	}
	return take(&out), nil
}
