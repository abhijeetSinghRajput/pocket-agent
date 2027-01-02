//go:build !unix

package keeper

// spawnDetached: there is no cron keeper off POSIX.
func spawnDetached(command string) bool { return false }
