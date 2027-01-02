package keystore

import (
	"crypto/ed25519"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/dpapi"
)

// Reference is what key.dpapi holds when the key itself is an item of an OS store:
// "<backend>:<service>/<account>". base64 has no ':', so a reference can't be mistaken for a key.
func Reference(b Backend, it Item) string { return string(b) + ":" + it.Service + "/" + it.Account }

// Protect is the POSIX `protect` of identity.ts ensureGuardianKey(home, protect) for a backend:
// what key.dpapi gets for the plain base64 PKCS#8 text.
func Protect(b Backend, run Runner) func(plain string) (string, error) {
	switch b {
	case DPAPI:
		return func(plain string) (string, error) { return dpapi.ProtectText(plain, dpapi.GuardianKeyEntropy) }
	case File:
		return func(plain string) (string, error) { return plain, nil }
	}
	return func(plain string) (string, error) {
		s, err := ItemStore(b, GuardianItem, run)
		if err != nil {
			return "", err
		}
		if err := s.Save(plain); err != nil {
			return "", err
		}
		return Reference(b, GuardianItem), nil
	}
}

// Unprotect is `unprotect` for whatever key.dpapi holds: a reference is read from its store; any
// other text is DPAPI on Windows and the plain key on POSIX (the file backend).
func Unprotect(run Runner) func(text string) (string, error) {
	return func(text string) (string, error) {
		for _, b := range []Backend{Keychain, SecretService} {
			prefix := string(b) + ":"
			if !strings.HasPrefix(text, prefix) {
				continue
			}
			if text != Reference(b, GuardianItem) {
				return "", fmt.Errorf("keystore: key.dpapi names an unknown item: %s", text)
			}
			s, err := ItemStore(b, GuardianItem, run)
			if err != nil {
				return "", err
			}
			return s.Load()
		}
		if !onPOSIX() {
			return dpapi.UnprotectText(text, dpapi.GuardianKeyEntropy)
		}
		if strings.HasPrefix(text, string(File)+":") || strings.ContainsRune(text, ':') {
			return "", errors.New("keystore: key.dpapi holds an unknown reference")
		}
		return text, nil
	}
}

// EnsureGuardianKey is ensureGuardianKey(home, protect) with the backend's protect: the existing
// pair is kept; a new one is made otherwise (key.registered removed).
func EnsureGuardianKey(home string, b Backend, run Runner) (string, error) {
	return dpapi.EnsureGuardianKeyWith(home, Protect(b, run))
}

// LoadGuardianKey is loadGuardianKey(home, unprotect), whatever backend made the key.
func LoadGuardianKey(home string, run Runner) (ed25519.PrivateKey, error) {
	return dpapi.LoadGuardianKeyWith(home, Unprotect(run))
}

// GuardianKeyBackend tells which backend made key.dpapi ("" when there is none).
func GuardianKeyBackend(home string) Backend {
	b, err := os.ReadFile(dpapi.GuardianKeyFile(home))
	if err != nil {
		return ""
	}
	t := strings.TrimSpace(string(b))
	for _, k := range []Backend{Keychain, SecretService} {
		if strings.HasPrefix(t, string(k)+":") {
			return k
		}
	}
	if onPOSIX() {
		return File
	}
	return DPAPI
}

// ResetGuardianKey is resetGuardianKey: the three files removed, and the OS item too when key.dpapi
// named one.
func ResetGuardianKey(home string, run Runner) {
	if b := GuardianKeyBackend(home); b == Keychain || b == SecretService {
		if s, err := ItemStore(b, GuardianItem, run); err == nil {
			_ = s.Clear()
		}
	}
	dpapi.ResetGuardianKey(home)
}
