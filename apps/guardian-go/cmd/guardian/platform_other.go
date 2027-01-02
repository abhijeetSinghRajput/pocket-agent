//go:build !windows

package main

import (
	"errors"
	"runtime"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/guardian"
)

// The POSIX OS layer (unix-socket locks, launchd/systemd, keychain) is not wired yet.
func init() {
	newPlatform = func() (guardian.Platform, error) {
		return nil, errors.New("the Go Guardian does not support " + runtime.GOOS + " yet (Windows only for now)")
	}
}
