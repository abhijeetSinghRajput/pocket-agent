package guardian

import (
	"os"
	"path/filepath"
	"testing"
)

// RemoveAllRetrying removes a tree with read-only files, with no waiting (fs.rm does too), and
// is a no-op on a missing path. Added after a put-back on a real install (27 Dec 2026) failed
// with "rename ...pocket-agent.previous ...pocket-agent: Access is denied": the failed install
// could not be removed first, the error was ignored, and the rename then refused (target exists).
func TestRemoveAllRetryingRemovesReadOnlyFiles(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "pocket-agent")
	nested := filepath.Join(dir, "node_modules", "dep")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{filepath.Join(dir, "package.json"), filepath.Join(nested, "index.js")} {
		if err := os.WriteFile(f, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(f, 0o444); err != nil { // Windows: FILE_ATTRIBUTE_READONLY
			t.Fatal(err)
		}
	}
	slept := 0
	if err := RemoveAllRetrying(newFakePlatform(), dir, 0, func(int64) { slept++ }); err != nil {
		t.Fatalf("not removed: %v", err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("still there: %v", err)
	}
	if slept != 0 {
		t.Fatalf("waited %d times for a read-only file (no wait needed)", slept)
	}
	// Nothing there: nothing to do.
	if err := RemoveAllRetrying(newFakePlatform(), dir, 0, func(int64) {}); err != nil {
		t.Fatalf("missing path: %v", err)
	}
}
