//go:build windows

package dpapi

import (
	"crypto/ed25519"
	"encoding/base64"
	"os"
	"strings"
	"testing"
)

func TestRoundTripAndEntropy(t *testing.T) {
	blob, err := ProtectText("hello", GuardianKeyEntropy)
	if err != nil {
		t.Fatal(err)
	}
	if strings.ContainsAny(blob, "\r\n") {
		t.Error("blob has a newline")
	}
	if got, err := UnprotectText("  "+blob+"\r\n", GuardianKeyEntropy); err != nil || got != "hello" {
		t.Errorf("unprotect = %q %v", got, err)
	}
	if _, err := UnprotectText(blob, DeviceSecretEntropy); err == nil {
		t.Error("other entropy accepted")
	}
}

func TestGuardianKeyFiles(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(GuardianStateDir(home), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(GuardianRegisteredFile(home), []byte("old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	pub, err := EnsureGuardianKey(home)
	if err != nil {
		t.Fatal(err)
	}
	if raw, _ := base64.StdEncoding.DecodeString(pub); len(raw) != 44 {
		t.Errorf("key.pub is %d bytes of DER", len(raw))
	}
	if _, err := os.Stat(GuardianRegisteredFile(home)); !os.IsNotExist(err) {
		t.Error("key.registered kept")
	}
	if again, _ := EnsureGuardianKey(home); again != pub {
		t.Error("ensure replaced an existing pair")
	}
	k, err := LoadGuardianKey(home)
	if err != nil {
		t.Fatal(err)
	}
	if PublicKeyText(k.Public().(ed25519.PublicKey)) != pub {
		t.Error("loaded key does not match key.pub")
	}
	// The protected text is the base64 of the 48-byte PKCS#8 DER.
	b, _ := os.ReadFile(GuardianKeyFile(home))
	text, err := UnprotectText(string(b), GuardianKeyEntropy)
	if raw, _ := base64.StdEncoding.DecodeString(text); err != nil || len(raw) != 48 {
		t.Errorf("plain text is not base64 PKCS#8: %q", text)
	}
	ResetGuardianKey(home)
	if _, err := LoadGuardianKey(home); err == nil {
		t.Error("key survived reset")
	}
}

func TestDeviceSecret(t *testing.T) {
	home := t.TempDir()
	if s, err := LoadDeviceSecret(home); s != "" || err != nil {
		t.Errorf("missing = %q %v", s, err)
	}
	if err := SaveDeviceSecret(home, "dsk_abc"); err != nil {
		t.Fatal(err)
	}
	if s, err := LoadDeviceSecret(home); s != "dsk_abc" || err != nil {
		t.Errorf("load = %q %v", s, err)
	}
}
