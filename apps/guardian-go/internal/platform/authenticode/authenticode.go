// Package authenticode checks a Windows binary's Authenticode signature: WinVerifyTrust with the
// WINTRUST_ACTION_GENERIC_VERIFY_V2 policy (no UI), then the organisation (O=) of the leaf
// certificate of the embedded signature's signer. The Guardian uses it on a provisioned node.exe
// (docs/guardian-node-runtime.md §4.5), on top of the sha256 the signed manifest pins.
//
// Fail closed: anything that is not a verified signature with a readable organisation is an
// error (unsigned, untrusted, tampered, or the check could not run).
package authenticode

import "errors"

// ErrUnsupported is returned where there is no Authenticode (outside Windows).
var ErrUnsupported = errors.New("authenticode: not supported on this operating system")

// NodeOrganization is the subject organisation nodejs.org's Windows binaries are signed with.
// Pinned by subject, not thumbprint: the certificate rotates.
const NodeOrganization = "OpenJS Foundation"

// Signature is a verified signature.
type Signature struct {
	// Organization is the leaf (signer) certificate's subject O=.
	Organization string
}
