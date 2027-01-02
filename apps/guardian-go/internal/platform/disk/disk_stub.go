//go:build !windows && !unix

package disk

import "errors"

// Stat is unavailable where there is no statfs.
func Stat(path string) (Space, error) { return Space{}, errors.New("disk: not supported") }
