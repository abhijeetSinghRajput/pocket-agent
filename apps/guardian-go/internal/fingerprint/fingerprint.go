// Package fingerprint identifies an installed runtime package without reading all of it (its
// Claude Code binary alone is hundreds of MB): a port of guardian/fingerprint.ts. Two folders
// with the same fingerprint run the same code; a corrupt or half-written install has a
// different one (or none).
package fingerprint

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sort"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// PackageFingerprint is packageFingerprint(pkgDir): sha256 over, for each file in order,
// utf8(rel) 0x00 bytes 0x00, where the files are package.json, every regular file directly in
// dist/ (sorted in UTF-16 order, as Array.prototype.sort does), then node_modules/
// .package-lock.json if present. rel uses the OS separator (path.join). ok is false (null in
// TypeScript) when dist/cli.js is missing or anything can not be read.
func PackageFingerprint(pkgDir string) (sum string, ok bool) {
	h := sha256.New()
	add := func(rel string) bool {
		b, err := os.ReadFile(filepath.Join(pkgDir, rel))
		if err != nil {
			return false
		}
		h.Write(js.EncodeUTF8(rel))
		h.Write([]byte{0})
		h.Write(b)
		h.Write([]byte{0})
		return true
	}
	if !add("package.json") {
		return "", false
	}
	dist := filepath.Join(pkgDir, "dist")
	entries, err := os.ReadDir(dist)
	if err != nil {
		return "", false
	}
	var files []string
	for _, e := range entries {
		st, err := os.Stat(filepath.Join(dist, e.Name())) // statSync follows links
		if err != nil {
			return "", false
		}
		if st.Mode().IsRegular() {
			files = append(files, e.Name())
		}
	}
	sort.SliceStable(files, func(i, j int) bool { return js.Compare16(files[i], files[j]) < 0 })
	hasCLI := false
	for _, f := range files {
		if f == "cli.js" {
			hasCLI = true
		}
	}
	if !hasCLI {
		return "", false
	}
	for _, f := range files {
		if !add(filepath.Join("dist", f)) {
			return "", false
		}
	}
	lock := filepath.Join("node_modules", ".package-lock.json")
	if _, err := os.Stat(filepath.Join(pkgDir, lock)); err == nil {
		if !add(lock) {
			return "", false
		}
	}
	return hex.EncodeToString(h.Sum(nil)), true
}

// PackageVersion is packageVersion(pkgDir): the version in the folder's package.json, or ok
// false when it can't be read or is not a string.
func PackageVersion(pkgDir string) (version string, ok bool) {
	b, err := os.ReadFile(filepath.Join(pkgDir, "package.json"))
	if err != nil {
		return "", false
	}
	v, err := js.Parse(js.DecodeUTF8(b))
	if err != nil {
		return "", false
	}
	o, isObj := v.(*js.Object)
	if !isObj {
		return "", false
	}
	version, ok = o.Value("version").(string)
	return version, ok
}
