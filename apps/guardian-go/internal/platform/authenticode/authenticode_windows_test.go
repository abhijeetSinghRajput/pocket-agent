//go:build windows

package authenticode

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func systemNode(t *testing.T) string {
	p, err := exec.LookPath("node.exe")
	if err != nil {
		t.Skip("no node.exe on PATH")
	}
	return p
}

func TestNodeIsSignedByOpenJS(t *testing.T) {
	s, err := Verify(systemNode(t))
	if err != nil {
		t.Fatal(err)
	}
	if s.Organization != NodeOrganization {
		t.Fatalf("organisation %q", s.Organization)
	}
}

func TestWindowsBinaryIsAnotherOrganisation(t *testing.T) {
	// conhost.exe is catalog-signed (no embedded signature): never read as the OpenJS Foundation.
	s, err := Verify(filepath.Join(os.Getenv("SystemRoot"), "System32", "conhost.exe"))
	if err == nil && s.Organization == NodeOrganization {
		t.Fatalf("conhost.exe read as %q", s.Organization)
	}
}

func TestTamperedAndUnsignedAreRefused(t *testing.T) {
	b, err := os.ReadFile(systemNode(t))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	b[len(b)/2]++
	tampered := filepath.Join(dir, "node.exe")
	if err := os.WriteFile(tampered, b, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Verify(tampered); err == nil {
		t.Fatal("a tampered node.exe verified")
	}
	unsigned := filepath.Join(dir, "plain.exe")
	if err := os.WriteFile(unsigned, []byte("MZ not a real binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Verify(unsigned); err == nil || !strings.Contains(err.Error(), "does not verify") {
		t.Fatalf("unsigned: %v", err)
	}
	if _, err := Verify(filepath.Join(dir, "missing.exe")); err == nil {
		t.Fatal("a missing file verified")
	}
}
