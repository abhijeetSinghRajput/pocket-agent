//go:build unix && !linux

package pipelock

const onLinux = false

func statfsIs9p(string) bool { return false }
