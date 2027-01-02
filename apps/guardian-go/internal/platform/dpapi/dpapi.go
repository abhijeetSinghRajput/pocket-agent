// Package dpapi is Windows DPAPI (CurrentUser scope) as the Node runtime uses it through PowerShell
// (apps/local-agent/src/secret-store.ts dpapiProtect/dpapiUnprotect, .NET ProtectedData), and the
// files kept with it: the Guardian's key pair (guardian/identity.ts) and the device credential.
//
// Wire format of every *.dpapi file and of the text dpapiProtect returns: the DPAPI blob in
// standard base64 (with padding, as Convert.ToBase64String), no trailing newline. The entropy is
// the UTF-8 bytes of a fixed string; no description, CRYPTPROTECT_UI_FORBIDDEN, CurrentUser.
//
// On other operating systems Protect and Unprotect return ErrUnsupported.
package dpapi

import (
	"encoding/base64"
	"errors"
	"strings"
)

// ErrUnsupported is returned where there is no DPAPI (not Windows).
var ErrUnsupported = errors.New("dpapi: not supported on this operating system")

// Entropies used by the Node runtime.
const (
	// GuardianKeyEntropy protects <home>\guardian\state\key.dpapi (identity.ts ENTROPY).
	GuardianKeyEntropy = "pocket-agent-guardian-key-v1"
	// DeviceSecretEntropy protects <home>\credentials.dpapi (secret-store.ts ENTROPY).
	DeviceSecretEntropy = "Pocket Agent-device-secret-v1"
)

// ProtectText is dpapiProtect(plain, entropy): the plain text's UTF-8 bytes protected, as base64.
// Node passes the text through PowerShell's stdin, so only ASCII round-trips exactly there; this
// function protects the exact UTF-8 bytes.
func ProtectText(plain, entropy string) (string, error) {
	blob, err := Protect([]byte(plain), []byte(entropy))
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(blob), nil
}

// UnprotectText is dpapiUnprotect(blob, entropy): the base64 blob (surrounding whitespace ignored,
// as PowerShell's .Trim()) unprotected and read as UTF-8. Like Node, which trims PowerShell's
// output, the result is trimmed.
func UnprotectText(blob, entropy string) (string, error) {
	raw, err := decodeBase64(strings.TrimSpace(blob))
	if err != nil {
		return "", err
	}
	plain, err := Unprotect(raw, []byte(entropy))
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(plain)), nil
}

// decodeBase64 accepts what .NET's Convert.FromBase64String accepts in practice (padded standard
// base64); unpadded input is accepted too.
func decodeBase64(s string) ([]byte, error) {
	if b, err := base64.StdEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.RawStdEncoding.DecodeString(strings.TrimRight(s, "="))
}
