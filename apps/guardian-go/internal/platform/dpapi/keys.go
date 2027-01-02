package dpapi

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// Files of the Guardian's identity (guardian/identity.ts, guardian/paths.ts):
//
//	<home>\guardian\state\key.dpapi       DPAPI(base64(PKCS#8 DER of the Ed25519 private key)), base64
//	<home>\guardian\state\key.pub         base64(SPKI DER of the public key), no newline
//	<home>\guardian\state\key.registered  "<ISO time>\n<key.pub text>\n", written by the runtime
//
// Note the double base64 in key.dpapi: the protected plain text is itself the base64 text of the
// 48-byte PKCS#8 DER (ASCII), as Node passes text, not bytes, to PowerShell.

// GuardianStateDir is <home>\guardian\state.
func GuardianStateDir(home string) string { return filepath.Join(home, "guardian", "state") }

// GuardianKeyFile is <home>\guardian\state\key.dpapi.
func GuardianKeyFile(home string) string { return filepath.Join(GuardianStateDir(home), "key.dpapi") }

// GuardianPublicKeyFile is <home>\guardian\state\key.pub.
func GuardianPublicKeyFile(home string) string {
	return filepath.Join(GuardianStateDir(home), "key.pub")
}

// GuardianRegisteredFile is <home>\guardian\state\key.registered.
func GuardianRegisteredFile(home string) string {
	return filepath.Join(GuardianStateDir(home), "key.registered")
}

// DeviceCredentialsFile is <home>\credentials.dpapi (secret-store.ts createSecretStore on win32).
func DeviceCredentialsFile(home string) string { return filepath.Join(home, "credentials.dpapi") }

// writeAtomic is identity.ts writeAtomic: <file>.tmp (0600), then renamed over <file>.
func writeAtomic(file, text string) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o777); err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", []byte(text), 0o600); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// EnsureGuardianKey is identity.ts ensureGuardianKey: makes the key pair when key.dpapi or key.pub
// is missing (and removes key.registered), and returns the public key (SPKI DER, base64).
func EnsureGuardianKey(home string) (string, error) {
	return EnsureGuardianKeyWith(home, func(plain string) (string, error) { return ProtectText(plain, GuardianKeyEntropy) })
}

// EnsureGuardianKeyWith is ensureGuardianKey(home, protect) with another protect (identity.ts takes
// it as a parameter): what protect returns for the base64 PKCS#8 text is written as key.dpapi.
// Package keystore has the POSIX ones (Keychain, Secret Service, 0600 file).
func EnsureGuardianKeyWith(home string, protect func(plain string) (string, error)) (string, error) {
	if exists(GuardianKeyFile(home)) && exists(GuardianPublicKeyFile(home)) {
		b, err := os.ReadFile(GuardianPublicKeyFile(home))
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(string(b)), nil
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return "", err
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return "", err
	}
	blob, err := protect(base64.StdEncoding.EncodeToString(der))
	if err != nil {
		return "", err
	}
	if err := writeAtomic(GuardianKeyFile(home), blob); err != nil {
		return "", err
	}
	spki, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return "", err
	}
	pubText := base64.StdEncoding.EncodeToString(spki)
	if err := writeAtomic(GuardianPublicKeyFile(home), pubText); err != nil {
		return "", err
	}
	if err := os.Remove(GuardianRegisteredFile(home)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	return pubText, nil
}

// LoadGuardianKey is identity.ts loadGuardianKey: the private key, or an error when key.dpapi is
// missing, unreadable (another user or PC) or not an Ed25519 PKCS#8 key. Node returns null for
// every one of these.
func LoadGuardianKey(home string) (ed25519.PrivateKey, error) {
	return LoadGuardianKeyWith(home, func(text string) (string, error) { return UnprotectText(text, GuardianKeyEntropy) })
}

// LoadGuardianKeyWith is loadGuardianKey(home, unprotect) with another unprotect, which gets
// key.dpapi trimmed (as Node passes it) and returns the base64 PKCS#8 text.
func LoadGuardianKeyWith(home string, unprotect func(text string) (string, error)) (ed25519.PrivateKey, error) {
	b, err := os.ReadFile(GuardianKeyFile(home))
	if err != nil {
		return nil, err
	}
	text, err := unprotect(strings.TrimSpace(string(b)))
	if err != nil {
		return nil, err
	}
	der, err := decodeBase64(strings.TrimSpace(text))
	if err != nil {
		return nil, err
	}
	k, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, err
	}
	priv, ok := k.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("dpapi: key.dpapi does not hold an Ed25519 key")
	}
	return priv, nil
}

// PublicKeyText is a public key in key.pub's format (SPKI DER, base64).
func PublicKeyText(pub ed25519.PublicKey) string {
	spki, _ := x509.MarshalPKIXPublicKey(pub)
	return base64.StdEncoding.EncodeToString(spki)
}

// ResetGuardianKey is identity.ts resetGuardianKey: removes key.dpapi, key.pub and key.registered.
func ResetGuardianKey(home string) {
	for _, f := range []string{GuardianKeyFile(home), GuardianPublicKeyFile(home), GuardianRegisteredFile(home)} {
		_ = os.Remove(f)
	}
}

// LoadDeviceSecret is createSecretStore(home).load() on Windows: the device secret from
// credentials.dpapi, ("", nil) when the file is missing or empty. The Node Guardian itself never
// reads it (it only checks that the file exists); this is for the runtime's side.
func LoadDeviceSecret(home string) (string, error) {
	b, err := os.ReadFile(DeviceCredentialsFile(home))
	if errors.Is(err, os.ErrNotExist) || (err == nil && len(b) == 0) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return UnprotectText(string(b), DeviceSecretEntropy)
}

// SaveDeviceSecret is createSecretStore(home).save(secret) on Windows (written in place, as Node
// does, not atomically).
func SaveDeviceSecret(home, secret string) error {
	blob, err := ProtectText(secret, DeviceSecretEntropy)
	if err != nil {
		return err
	}
	return os.WriteFile(DeviceCredentialsFile(home), []byte(blob), 0o666)
}
