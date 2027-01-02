// Package disk is the Guardian's use of fs.statfsSync(home): free and total space of the volume
// holding a path, in whole MB as Node computes them (Math.round(blocks * bsize / 1048576)).
package disk

import "math"

// Space is statfs's blocks/bavail/bsize.
type Space struct {
	BlockSize   uint64
	Blocks      uint64
	BlocksAvail uint64
}

// FreeMB is Math.round((bavail * bsize) / 1048576).
func (s Space) FreeMB() int64 { return roundMB(float64(s.BlocksAvail) * float64(s.BlockSize)) }

// TotalMB is Math.round((blocks * bsize) / 1048576).
func (s Space) TotalMB() int64 { return roundMB(float64(s.Blocks) * float64(s.BlockSize)) }

// roundMB is JS Math.round (halves round up) of bytes / 1048576.
func roundMB(bytes float64) int64 { return int64(math.Floor(bytes/1048576 + 0.5)) }
