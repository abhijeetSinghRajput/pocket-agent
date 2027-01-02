//go:build !windows

package authenticode

// Verify is not available outside Windows.
func Verify(path string) (Signature, error) { return Signature{}, ErrUnsupported }
