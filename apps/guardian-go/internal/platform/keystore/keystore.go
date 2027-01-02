// Package keystore keeps the Guardian's private key and the device credential at rest on every OS,
// per docs/cross-platform-recovery.md §3: DPAPI on Windows (package dpapi), the login Keychain
// through /usr/bin/security on macOS, the Secret Service through secret-tool on Linux, and a 0600
// file everywhere on POSIX as the fallback (and on WSL).
//
// The Guardian key keeps identity.ts' shape: <home>/guardian/state/key.dpapi holds whatever the
// backend's Protect returned for the base64 PKCS#8 text, key.pub stays plain. The device
// credential keeps secret-store.ts' files: <home>/credentials.dpapi (Windows) and <home>/credentials
// (POSIX file); the OS stores hold it as an item instead.
//
// What key.dpapi holds per backend (the doc leaves the reference format open; see the README):
//
//	dpapi            base64(DPAPI(base64 PKCS#8)), as today on Windows
//	file             base64 PKCS#8 (plain ASCII), the file 0600
//	keychain         "keychain:com.mrcodium.pocket-agent.guardian/key" (the key is the item)
//	secret-service   "secret-service:com.mrcodium.pocket-agent.guardian/key"
package keystore

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

// Backend is the keyStore / secretStore name recorded in guardian.json / config.json.
type Backend string

const (
	DPAPI         Backend = "dpapi"
	Keychain      Backend = "keychain"
	SecretService Backend = "secret-service"
	File          Backend = "file"
)

// Item names an entry in the Keychain or the Secret Service.
type Item struct {
	Service string
	Account string
	// Label is the Secret Service label (the Keychain item gets the service as its label).
	Label string
}

// The two items (§3: a separate item for the Guardian key, so the Guardian never reads the device
// secret).
var (
	DeviceItem   = Item{Service: "com.mrcodium.pocket-agent", Account: "device", Label: "Pocket Agent device credential"}
	GuardianItem = Item{Service: "com.mrcodium.pocket-agent.guardian", Account: "key", Label: "Pocket Agent Guardian key"}
)

// Timeout bounds every call to security or secret-tool: a hidden Keychain prompt or a keyring
// unlock dialog makes the command hang, and a hang counts as a failure (§7 "Keychain prompts").
const Timeout = 5 * time.Second

// ErrNotFound: the store answered and has no such item.
var ErrNotFound = errors.New("keystore: no such item")

// ErrUnsupported: the backend does not exist on this OS.
var ErrUnsupported = errors.New("keystore: backend not available on this operating system")

// Result is what a Runner returns: the exit code (-1 when the tool could not run or timed out).
type Result struct {
	Code   int
	Stdout string
	Stderr string
}

// Runner runs a tool with stdin, within Timeout.
type Runner func(cmd string, args []string, input string) Result

// DefaultRunner runs the tool with the input on stdin, never on the command line.
func DefaultRunner(cmd string, args []string, input string) Result {
	ctx, cancel := context.WithTimeout(context.Background(), Timeout)
	defer cancel()
	c := exec.CommandContext(ctx, cmd, args...)
	c.Stdin = strings.NewReader(input)
	var out, errb bytes.Buffer
	c.Stdout, c.Stderr = &out, &errb
	err := c.Run()
	r := Result{Stdout: out.String(), Stderr: errb.String()}
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) && ctx.Err() == nil {
			r.Code = ee.ExitCode()
		} else {
			r.Code = -1
			if ctx.Err() != nil {
				r.Stderr += cmd + " timed out (a hidden prompt?)"
			} else {
				r.Stderr += err.Error()
			}
		}
	}
	return r
}

// Default is the backend a fresh install starts from before Select's probe: DPAPI on Windows,
// otherwise the OS store of the platform (the probe falls back to File).
func Default(goos string) Backend {
	switch goos {
	case "windows":
		return DPAPI
	case "darwin":
		return Keychain
	case "linux":
		return SecretService
	}
	return File
}

// Store is one item in one backend: Save, Load, Clear, Exists.
type Store interface {
	Backend() Backend
	Save(secret string) error
	// Load returns ErrNotFound when the item is not there (an empty file counts as not there).
	Load() (string, error)
	Clear() error
	// Exists: the item or file is there, without reading it (paired() must not need an unlocked
	// keyring: §3 "the supervisor's paired() must not flap").
	Exists() bool
}

// Select is §3's selection: the OS store is tried once (save, load, clear of a probe item must
// round-trip, each call within Timeout); on failure File is chosen. The reason is returned for
// doctor / status ("secret-store: file").
func Select(goos string, run Runner) (Backend, error) {
	b := Default(goos)
	if b == DPAPI || b == File {
		return b, nil
	}
	if err := Probe(b, run); err != nil {
		return File, err
	}
	return b, nil
}

// Probe round-trips a random value through a throwaway item of the backend.
func Probe(b Backend, run Runner) error {
	var r [8]byte
	_, _ = rand.Read(r[:])
	it := Item{Service: "com.mrcodium.pocket-agent.probe", Account: "probe-" + hex.EncodeToString(r[:]), Label: "Pocket Agent store check"}
	s, err := ItemStore(b, it, run)
	if err != nil {
		return err
	}
	want := "probe-" + hex.EncodeToString(r[:4])
	if err := s.Save(want); err != nil {
		return err
	}
	defer s.Clear()
	got, err := s.Load()
	if err != nil {
		return err
	}
	if got != want {
		return fmt.Errorf("keystore: %s returned another value than it was given", b)
	}
	return nil
}

// ItemStore is the Keychain or Secret Service store for one item.
func ItemStore(b Backend, it Item, run Runner) (Store, error) {
	if run == nil {
		run = DefaultRunner
	}
	switch b {
	case Keychain:
		return &keychain{it: it, run: run}, nil
	case SecretService:
		return &secretService{it: it, run: run}, nil
	}
	return nil, fmt.Errorf("keystore: %q is not an item store", b)
}

func jsSpace(r rune) bool {
	switch r {
	case 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

func jsTrim(s string) string { return strings.TrimFunc(s, jsSpace) }

func onPOSIX() bool { return runtime.GOOS != "windows" }

func why(r Result) string {
	if s := jsTrim(r.Stderr); s != "" {
		return s
	}
	if s := jsTrim(r.Stdout); s != "" {
		return s
	}
	return fmt.Sprintf("exit code %d", r.Code)
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}
