//go:build !windows

package dpapi

// Protect is unavailable outside Windows.
func Protect(data, entropy []byte) ([]byte, error) { return nil, ErrUnsupported }

// Unprotect is unavailable outside Windows.
func Unprotect(blob, entropy []byte) ([]byte, error) { return nil, ErrUnsupported }
