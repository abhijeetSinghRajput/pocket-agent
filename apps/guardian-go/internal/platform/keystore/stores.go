package keystore

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/dpapi"
)

// keychain is one login-Keychain item through /usr/bin/security. Only `security` touches the item,
// so `security` is in its trusted-applications list and later reads by the same user do not
// prompt, whichever binary asks (§3: an item read through a native API would bind its ACL to that
// binary and prompt after every upgrade).
type keychain struct {
	it  Item
	run Runner
}

// Security is the tool's path (the system one, never a PATH lookup).
const Security = "/usr/bin/security"

// keychainSafe: values the `security -i` command line carries without quoting problems. Every
// caller stores ASCII tokens (base64, dsk_ secrets).
func keychainSafe(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r <= 0x20 || r >= 0x7f || r == '"' || r == '\\' || r == '\'' {
			return false
		}
	}
	return true
}

func (k *keychain) Backend() Backend { return Keychain }

// Save is `add-generic-password -U -s <service> -a <account> -w <secret>` given to `security -i` on
// stdin, so the secret is never on a command line (where other processes can read it); -U
// replaces an existing item. (The doc's `-w "$(cat)"` would put it on security's own argv.)
func (k *keychain) Save(secret string) error {
	if !keychainSafe(secret) || !keychainSafe(k.it.Service) || !keychainSafe(k.it.Account) {
		return errors.New("keystore: the Keychain backend stores printable ASCII without quotes or spaces only")
	}
	line := fmt.Sprintf("add-generic-password -U -s \"%s\" -a \"%s\" -w \"%s\"\n", k.it.Service, k.it.Account, secret)
	r := k.run(Security, []string{"-i"}, line)
	if r.Code != 0 || jsTrim(r.Stderr) != "" {
		return fmt.Errorf("keystore: the Keychain refused the item: %s", why(r))
	}
	return nil
}

// Load is `find-generic-password -s <service> -a <account> -w` (exit 44: no such item).
func (k *keychain) Load() (string, error) {
	r := k.run(Security, []string{"find-generic-password", "-s", k.it.Service, "-a", k.it.Account, "-w"}, "")
	if r.Code == 44 {
		return "", ErrNotFound
	}
	if r.Code != 0 {
		return "", fmt.Errorf("keystore: the Keychain did not give the item: %s", why(r))
	}
	v := strings.TrimSuffix(r.Stdout, "\n")
	if v == "" {
		return "", ErrNotFound
	}
	return v, nil
}

// Clear is `delete-generic-password` (no such item is fine).
func (k *keychain) Clear() error {
	r := k.run(Security, []string{"delete-generic-password", "-s", k.it.Service, "-a", k.it.Account}, "")
	if r.Code != 0 && r.Code != 44 {
		return fmt.Errorf("keystore: the Keychain did not delete the item: %s", why(r))
	}
	return nil
}

// Exists is `find-generic-password` without -w: the item's attributes only, no secret read, so no
// ACL check and no prompt (and it answers for a locked keychain).
func (k *keychain) Exists() bool {
	return k.run(Security, []string{"find-generic-password", "-s", k.it.Service, "-a", k.it.Account}, "").Code == 0
}

// secretService is one Secret Service item through secret-tool (libsecret-tools): gnome-keyring,
// KWallet through its Secret Service interface, KeePassXC ...
type secretService struct {
	it  Item
	run Runner
}

// SecretTool is the tool's name (found in PATH: distributions install it in /usr/bin).
const SecretTool = "secret-tool"

func (s *secretService) Backend() Backend { return SecretService }

func (s *secretService) attrs() []string {
	return []string{"service", s.it.Service, "account", s.it.Account}
}

// Save is `secret-tool store --label=<label> service <service> account <account>`, the secret on
// stdin (secret-tool stores stdin as it is when it is not a terminal).
func (s *secretService) Save(secret string) error {
	if secret == "" {
		return errors.New("keystore: an empty secret")
	}
	r := s.run(SecretTool, append([]string{"store", "--label=" + s.it.Label}, s.attrs()...), secret)
	if r.Code != 0 {
		return fmt.Errorf("keystore: the Secret Service refused the item: %s", why(r))
	}
	return nil
}

// Load is `secret-tool lookup ...`: exit 1 with nothing on stderr is "no such item".
func (s *secretService) Load() (string, error) {
	r := s.run(SecretTool, append([]string{"lookup"}, s.attrs()...), "")
	if r.Code == 1 && jsTrim(r.Stderr) == "" {
		return "", ErrNotFound
	}
	if r.Code != 0 {
		return "", fmt.Errorf("keystore: the Secret Service did not give the item: %s", why(r))
	}
	if r.Stdout == "" {
		return "", ErrNotFound
	}
	return strings.TrimSuffix(r.Stdout, "\n"), nil
}

// Clear is `secret-tool clear ...`.
func (s *secretService) Clear() error {
	r := s.run(SecretTool, append([]string{"clear"}, s.attrs()...), "")
	if r.Code != 0 && !(r.Code == 1 && jsTrim(r.Stderr) == "") {
		return fmt.Errorf("keystore: the Secret Service did not delete the item: %s", why(r))
	}
	return nil
}

// Exists is `secret-tool search ...` printing an item (search exits 0 either way; a locked
// collection still lists the item's attributes).
func (s *secretService) Exists() bool {
	r := s.run(SecretTool, append([]string{"search"}, s.attrs()...), "")
	// secret-tool prints the label and secret on stdout and the attributes on stderr.
	return r.Code == 0 && strings.Contains(r.Stdout+r.Stderr, "attribute.service = "+s.it.Service)
}

// fileStore is secret-store.ts' POSIX store: the secret in a file, mode 0600.
type fileStore struct{ path string }

func (f *fileStore) Backend() Backend { return File }

// Save is writeFile(file, secret, {mode: 0o600}) then chmod(file, 0o600) (the mode also when the
// file was there before).
func (f *fileStore) Save(secret string) error {
	if err := os.WriteFile(f.path, []byte(secret), 0o600); err != nil {
		return err
	}
	return os.Chmod(f.path, 0o600)
}

// Load is readFile(...).trim() || null: a missing or blank file is ErrNotFound.
func (f *fileStore) Load() (string, error) {
	b, err := os.ReadFile(f.path)
	if err != nil {
		return "", ErrNotFound
	}
	if v := jsTrim(string(b)); v != "" {
		return v, nil
	}
	return "", ErrNotFound
}

func (f *fileStore) Clear() error {
	if err := os.Remove(f.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (f *fileStore) Exists() bool { return exists(f.path) }

// dpapiStore is the Windows device credential, <home>\credentials.dpapi.
type dpapiStore struct{ home string }

func (d *dpapiStore) Backend() Backend         { return DPAPI }
func (d *dpapiStore) Save(secret string) error { return dpapi.SaveDeviceSecret(d.home, secret) }
func (d *dpapiStore) Load() (string, error) {
	s, err := dpapi.LoadDeviceSecret(d.home)
	if err == nil && s == "" {
		return "", ErrNotFound
	}
	return s, err
}
func (d *dpapiStore) Clear() error {
	if err := os.Remove(dpapi.DeviceCredentialsFile(d.home)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
func (d *dpapiStore) Exists() bool { return exists(dpapi.DeviceCredentialsFile(d.home)) }

// DeviceCredentialsFile is secret-store.ts' POSIX file, <home>/credentials.
func DeviceCredentialsFile(home string) string { return filepath.Join(home, "credentials") }

// DeviceStore is the device credential's store for a backend (createSecretStore with a backend):
// dpapi <home>\credentials.dpapi, file <home>/credentials, keychain / secret-service the item
// com.mrcodium.pocket-agent / device. The Guardian itself only ever calls Exists (and Clear on a
// proven revocation).
func DeviceStore(b Backend, home string, run Runner) (Store, error) {
	switch b {
	case DPAPI:
		return &dpapiStore{home: home}, nil
	case File:
		return &fileStore{path: DeviceCredentialsFile(home)}, nil
	}
	return ItemStore(b, DeviceItem, run)
}
