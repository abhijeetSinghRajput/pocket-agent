//go:build windows

package authenticode

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	crypt32              = windows.NewLazySystemDLL("crypt32.dll")
	procCryptMsgGetParam = crypt32.NewProc("CryptMsgGetParam")
	procCryptMsgClose    = crypt32.NewProc("CryptMsgClose")
)

const (
	cmsgSignerInfoParam = 6
	encoding            = windows.X509_ASN_ENCODING | windows.PKCS_7_ASN_ENCODING
)

// cmsgSignerInfo is the head of CMSG_SIGNER_INFO (only the fields up to SerialNumber are read).
type cmsgSignerInfo struct {
	Version      uint32
	Issuer       windows.CertNameBlob
	SerialNumber windows.CryptIntegerBlob
}

// Verify checks path's embedded Authenticode signature and returns its signer's organisation.
// Revocation is not checked (WTD_REVOKE_NONE: no network, no offline failures); the sha256
// pinned by the signed manifest is the trust anchor, this is defence in depth.
func Verify(path string) (Signature, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return Signature{}, err
	}
	data := &windows.WinTrustData{
		Size:             uint32(unsafe.Sizeof(windows.WinTrustData{})),
		UIChoice:         windows.WTD_UI_NONE,
		RevocationChecks: windows.WTD_REVOKE_NONE,
		UnionChoice:      windows.WTD_CHOICE_FILE,
		StateAction:      windows.WTD_STATEACTION_VERIFY,
		ProvFlags:        windows.WTD_DISABLE_MD2_MD4,
		FileOrCatalogOrBlobOrSgnrOrCert: unsafe.Pointer(&windows.WinTrustFileInfo{
			Size:     uint32(unsafe.Sizeof(windows.WinTrustFileInfo{})),
			FilePath: p,
		}),
	}
	verifyErr := windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, data)
	data.StateAction = windows.WTD_STATEACTION_CLOSE
	_ = windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, data)
	if verifyErr != nil {
		return Signature{}, fmt.Errorf("the signature does not verify: %w", verifyErr)
	}
	org, err := signerOrganization(p)
	if err != nil {
		return Signature{}, err
	}
	return Signature{Organization: org}, nil
}

// signerOrganization: the embedded PKCS#7's signer (issuer + serial), found in its own store,
// and that certificate's subject O=.
func signerOrganization(path *uint16) (string, error) {
	var enc, contentType, formatType uint32
	var store, msg windows.Handle
	if err := windows.CryptQueryObject(windows.CERT_QUERY_OBJECT_FILE, unsafe.Pointer(path),
		windows.CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED, windows.CERT_QUERY_FORMAT_FLAG_BINARY, 0,
		&enc, &contentType, &formatType, &store, &msg, nil); err != nil {
		return "", fmt.Errorf("the signature cannot be read: %w", err)
	}
	defer windows.CertCloseStore(store, 0)
	defer procCryptMsgClose.Call(uintptr(msg))
	var size uint32
	if r, _, err := procCryptMsgGetParam.Call(uintptr(msg), cmsgSignerInfoParam, 0, 0, uintptr(unsafe.Pointer(&size))); r == 0 {
		return "", fmt.Errorf("the signer cannot be read: %w", err)
	}
	if size < uint32(unsafe.Sizeof(cmsgSignerInfo{})) {
		return "", fmt.Errorf("the signer cannot be read")
	}
	buf := make([]uint64, (size+7)/8) // 8-byte aligned
	if r, _, err := procCryptMsgGetParam.Call(uintptr(msg), cmsgSignerInfoParam, 0, uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&size))); r == 0 {
		return "", fmt.Errorf("the signer cannot be read: %w", err)
	}
	si := (*cmsgSignerInfo)(unsafe.Pointer(&buf[0]))
	info := windows.CertInfo{Issuer: si.Issuer, SerialNumber: si.SerialNumber}
	cert, err := windows.CertFindCertificateInStore(store, encoding, 0, windows.CERT_FIND_SUBJECT_CERT,
		unsafe.Pointer(&info), nil)
	if err != nil || cert == nil {
		return "", fmt.Errorf("the signer's certificate is not in the signature: %v", err)
	}
	defer windows.CertFreeCertificateContext(cert)
	oid := append([]byte("2.5.4.10"), 0) // szOID_ORGANIZATION_NAME
	name := make([]uint16, 512)
	n := windows.CertGetNameString(cert, windows.CERT_NAME_ATTR_TYPE, 0, unsafe.Pointer(&oid[0]), &name[0], uint32(len(name)))
	if n <= 1 {
		return "", fmt.Errorf("the signer's certificate names no organisation")
	}
	return windows.UTF16ToString(name[:n]), nil
}
