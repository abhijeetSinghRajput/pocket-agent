// Package sig is what the Guardian signs and what it verifies, ported from the TypeScript
// Guardian: signPayload and signingTime (guardian/identity.ts), verifyRevocation
// (guardian/identity.ts), verifyAction (guardian/actions.ts), checkRepairFields and
// verifyManifest (guardian/repairs.ts). Ed25519 is deterministic, so a signature made here is
// byte for byte the one Node makes; every check runs in the same order and gives the same
// reason text.
package sig

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"regexp"
)

// Keys are pinned public keys by id (the Map<string, KeyObject> of the TypeScript code).
type Keys map[string]ed25519.PublicKey

// ParseSPKI reads a public key in the pinned format: base64 of the DER SubjectPublicKeyInfo
// (createPublicKey({key, format: 'der', type: 'spki'})). Only Ed25519 keys are accepted.
func ParseSPKI(b64 string) (ed25519.PublicKey, error) {
	der, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, fmt.Errorf("sig: public key is not base64: %w", err)
	}
	k, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, fmt.Errorf("sig: public key: %w", err)
	}
	pk, ok := k.(ed25519.PublicKey)
	if !ok {
		return nil, fmt.Errorf("sig: public key is %T, not Ed25519", k)
	}
	return pk, nil
}

// KeysFromSPKI parses {id: base64 SPKI} (the pinned key lists, the fixtures' contexts).
func KeysFromSPKI(spkis map[string]string) (Keys, error) {
	keys := Keys{}
	for id, der := range spkis {
		k, err := ParseSPKI(der)
		if err != nil {
			return nil, fmt.Errorf("key %q: %w", id, err)
		}
		keys[id] = k
	}
	return keys, nil
}

// ParsePKCS8 reads an Ed25519 private key from DER PKCS#8 (what the Guardian keeps under DPAPI:
// privateKey.export({format: 'der', type: 'pkcs8'})).
func ParsePKCS8(der []byte) (ed25519.PrivateKey, error) {
	k, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, fmt.Errorf("sig: private key: %w", err)
	}
	pk, ok := k.(ed25519.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("sig: private key is %T, not Ed25519", k)
	}
	return pk, nil
}

var (
	// signatureRe is SIGNATURE in actions.ts / repairs.ts and the check in verifyRevocation.
	signatureRe = regexp.MustCompile(`^[A-Za-z0-9+/=]{40,200}$`)
	// keyIDRe is KEY_ID.
	keyIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{4,64}$`)
	// uuidRe is UUID (/i: hex digits in either case).
	uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	// VersionRe is VERSION_RE (repairs.ts): \d is ASCII in JavaScript too.
	VersionRe = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$`)
	// IntegrityRe is INTEGRITY_RE.
	IntegrityRe = regexp.MustCompile(`^sha512-[A-Za-z0-9+/=]{80,100}$`)
)

// verify is crypto.verify(null, Buffer.from(text, 'utf8'), key, Buffer.from(signature, 'base64'))
// with Node's lenient base64 (a signature that is not 64 bytes simply fails).
func verify(key ed25519.PublicKey, text, signature string) bool {
	if len(key) != ed25519.PublicKeySize {
		return false
	}
	return ed25519.Verify(key, jsUTF8(text), decodeBase64(signature))
}
