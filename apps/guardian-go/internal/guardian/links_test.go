package guardian

import "testing"

// noLinkBelow: a link planted inside the runtime folder is refused; the PC's own layout above it
// (an 8.3 short name in the profile path, a redirected folder) is not mistaken for one. Found on
// a GitHub Actions runner, whose temp folder is C:\Users\RUNNER~1\... (27 Dec 2026).
func TestNoLinkBelow(t *testing.T) {
	short := `C:\Users\RUNNER~1\AppData\Local\Temp\h\runtime`
	long := `C:\Users\runneradmin\AppData\Local\Temp\h\runtime`
	node := short + `\node-v24.24.0-win-x64\node.exe`
	p := newFakePlatform()
	p.finalPaths = map[string]string{
		short: long,
		node:  long + `\node-v24.24.0-win-x64\node.exe`,
	}
	if !noLinkBelow(p, short, node) {
		t.Fatal("an 8.3 short name above the runtime folder was taken for a link")
	}
	// A junction inside the runtime folder pointing elsewhere.
	p.finalPaths[node] = `D:\evil\node.exe`
	if noLinkBelow(p, short, node) {
		t.Fatal("a link inside the runtime folder was accepted")
	}
	// A link that lands on a sibling with a similar name.
	p.finalPaths[node] = long + `\node-v24.24.0-win-x64-evil\node.exe`
	if noLinkBelow(p, short, node) {
		t.Fatal("a link to a sibling folder was accepted")
	}
	// Not under the root at all, or the root itself.
	if noLinkBelow(p, short, `C:\Other\node.exe`) || noLinkBelow(p, short, short) {
		t.Fatal("a path outside the runtime folder was accepted")
	}
	// Case and separators differ: same file.
	p.finalPaths[node] = long + `\NODE-v24.24.0-win-x64\node.exe`
	if !noLinkBelow(p, short, node) {
		t.Fatal("case was taken for a link")
	}
	// The final path can't be read: refused (fail closed).
	delete(p.finalPaths, short)
	if noLinkBelow(p, short, node) {
		t.Fatal("an unreadable root was accepted")
	}
}
