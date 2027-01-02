package keystore

import (
	"crypto/ed25519"
	"errors"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/dpapi"
)

// fakeKeychain answers like /usr/bin/security for generic passwords (exit 44: not found).
type fakeKeychain struct {
	items map[string]string
	calls []string
}

var addLine = regexp.MustCompile(`^add-generic-password -U -s "([^"]+)" -a "([^"]+)" -w "([^"]+)"\n$`)

func (f *fakeKeychain) run(cmd string, args []string, input string) Result {
	f.calls = append(f.calls, cmd+" "+strings.Join(args, " "))
	if cmd != Security {
		return Result{Code: -1}
	}
	if args[0] == "-i" {
		m := addLine.FindStringSubmatch(input)
		if m == nil {
			return Result{Stderr: "bad command"}
		}
		f.items[m[1]+"/"+m[2]] = m[3]
		return Result{}
	}
	key := args[2] + "/" + args[4]
	v, ok := f.items[key]
	switch args[0] {
	case "find-generic-password":
		if !ok {
			return Result{Code: 44, Stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain."}
		}
		if len(args) == 6 && args[5] == "-w" {
			return Result{Stdout: v + "\n"}
		}
		return Result{Stdout: "keychain: \"login.keychain-db\"\n"}
	case "delete-generic-password":
		if !ok {
			return Result{Code: 44}
		}
		delete(f.items, key)
		return Result{}
	}
	return Result{Code: 1}
}

// fakeSecretTool answers like secret-tool.
type fakeSecretTool struct{ items map[string]string }

func (f *fakeSecretTool) run(cmd string, args []string, input string) Result {
	if cmd != SecretTool {
		return Result{Code: -1}
	}
	if args[0] == "store" {
		f.items[args[3]+"/"+args[5]] = input
		return Result{}
	}
	key := args[2] + "/" + args[4]
	v, ok := f.items[key]
	switch args[0] {
	case "lookup":
		if !ok {
			return Result{Code: 1}
		}
		return Result{Stdout: v}
	case "search":
		if !ok {
			return Result{}
		}
		return Result{Stdout: "[/1]\nlabel = x\nsecret = " + v + "\nattribute.account = " + args[4] + "\nattribute.service = " + args[2] + "\n"}
	case "clear":
		delete(f.items, key)
		return Result{}
	}
	return Result{Code: 2}
}

func TestFileStore(t *testing.T) {
	home := t.TempDir()
	s, _ := DeviceStore(File, home, nil)
	if s.Exists() {
		t.Fatal("exists before")
	}
	if _, err := s.Load(); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if err := s.Save("dsk_abc"); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		fi, _ := os.Stat(DeviceCredentialsFile(home))
		if fi.Mode().Perm() != 0o600 {
			t.Errorf("mode %v", fi.Mode())
		}
		os.Chmod(DeviceCredentialsFile(home), 0o644)
		s.Save("dsk_abc")
		if fi, _ := os.Stat(DeviceCredentialsFile(home)); fi.Mode().Perm() != 0o600 {
			t.Errorf("mode after re-save %v", fi.Mode())
		}
	}
	os.WriteFile(DeviceCredentialsFile(home), []byte("  dsk_abc\n"), 0o600)
	if v, err := s.Load(); v != "dsk_abc" || err != nil {
		t.Errorf("load %q %v", v, err)
	}
	os.WriteFile(DeviceCredentialsFile(home), []byte("\n"), 0o600)
	if _, err := s.Load(); !errors.Is(err, ErrNotFound) || !s.Exists() {
		t.Error("blank file: not found, but exists (paired() checks the file)")
	}
	s.Clear()
	if s.Exists() || s.Clear() != nil {
		t.Error("clear")
	}
}

func TestKeychainCommands(t *testing.T) {
	f := &fakeKeychain{items: map[string]string{}}
	s, _ := DeviceStore(Keychain, "/unused", f.run)
	if s.Exists() {
		t.Fatal("exists")
	}
	if err := s.Save("dsk_x+/="); err != nil {
		t.Fatal(err)
	}
	if f.calls[len(f.calls)-1] != Security+" -i" {
		t.Error("the secret must go through security -i, not argv", f.calls)
	}
	for _, c := range f.calls {
		if strings.Contains(c, "dsk_x") {
			t.Error("secret on a command line:", c)
		}
	}
	if v, err := s.Load(); v != "dsk_x+/=" || err != nil {
		t.Errorf("%q %v", v, err)
	}
	if !s.Exists() {
		t.Error("exists")
	}
	if !strings.HasSuffix(f.calls[len(f.calls)-1], "find-generic-password -s com.mrcodium.pocket-agent -a device") {
		t.Error("exists must not read the secret:", f.calls[len(f.calls)-1])
	}
	if err := s.Save(`a"b`); err == nil {
		t.Error("unsafe value accepted")
	}
	s.Clear()
	if _, err := s.Load(); !errors.Is(err, ErrNotFound) {
		t.Error(err)
	}
	if err := s.Clear(); err != nil {
		t.Error("clearing a missing item", err)
	}
}

func TestSecretToolCommands(t *testing.T) {
	f := &fakeSecretTool{items: map[string]string{}}
	s, _ := DeviceStore(SecretService, "/unused", f.run)
	if s.Exists() {
		t.Fatal("exists")
	}
	if _, err := s.Load(); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if err := s.Save("dsk_y"); err != nil {
		t.Fatal(err)
	}
	if v, _ := s.Load(); v != "dsk_y" || !s.Exists() {
		t.Error(v)
	}
	s.Clear()
	if s.Exists() {
		t.Error("cleared")
	}
}

func TestSelectFallsBackToFile(t *testing.T) {
	broken := func(string, []string, string) Result { return Result{Code: -1, Stderr: "secret-tool: not found"} }
	if b, err := Select("linux", broken); b != File || err == nil {
		t.Errorf("%v %v", b, err)
	}
	ok := &fakeSecretTool{items: map[string]string{}}
	if b, err := Select("linux", ok.run); b != SecretService || err != nil {
		t.Errorf("%v %v", b, err)
	}
	if len(ok.items) != 0 {
		t.Error("probe item left behind")
	}
	kc := &fakeKeychain{items: map[string]string{}}
	if b, err := Select("darwin", kc.run); b != Keychain || err != nil {
		t.Errorf("%v %v", b, err)
	}
	if b, _ := Select("windows", nil); b != DPAPI {
		t.Error(b)
	}
	if b, _ := Select("freebsd", nil); b != File {
		t.Error(b)
	}
}

func signs(t *testing.T, k ed25519.PrivateKey, pub string) {
	t.Helper()
	msg := []byte(`{"x":1}`)
	sig := ed25519.Sign(k, msg)
	if dpapi.PublicKeyText(k.Public().(ed25519.PublicKey)) != pub || !ed25519.Verify(k.Public().(ed25519.PublicKey), msg, sig) {
		t.Fatal("key and key.pub disagree")
	}
}

func TestGuardianKeyBackends(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the POSIX backends")
	}
	kc := &fakeKeychain{items: map[string]string{}}
	st := &fakeSecretTool{items: map[string]string{}}
	for _, c := range []struct {
		b   Backend
		run Runner
	}{{File, nil}, {Keychain, kc.run}, {SecretService, st.run}} {
		home := t.TempDir()
		os.MkdirAll(dpapi.GuardianStateDir(home), 0o700)
		os.WriteFile(dpapi.GuardianRegisteredFile(home), []byte("stale\n"), 0o600)
		pub, err := EnsureGuardianKey(home, c.b, c.run)
		if err != nil {
			t.Fatalf("%s: %v", c.b, err)
		}
		if _, err := os.Stat(dpapi.GuardianRegisteredFile(home)); !os.IsNotExist(err) {
			t.Errorf("%s: key.registered kept", c.b)
		}
		text, _ := os.ReadFile(dpapi.GuardianKeyFile(home))
		fi, _ := os.Stat(dpapi.GuardianKeyFile(home))
		if fi.Mode().Perm() != 0o600 {
			t.Errorf("%s: key.dpapi mode %v", c.b, fi.Mode())
		}
		switch c.b {
		case File:
			if strings.Contains(string(text), ":") || len(text) != 64 {
				t.Errorf("file key.dpapi %q", text)
			}
		default:
			if string(text) != Reference(c.b, GuardianItem) {
				t.Errorf("%s: key.dpapi %q", c.b, text)
			}
		}
		if GuardianKeyBackend(home) != c.b {
			t.Errorf("backend %s", GuardianKeyBackend(home))
		}
		k, err := LoadGuardianKey(home, c.run)
		if err != nil {
			t.Fatalf("%s: load %v", c.b, err)
		}
		signs(t, k, pub)
		if again, _ := EnsureGuardianKey(home, c.b, c.run); again != pub {
			t.Errorf("%s: pair not kept", c.b)
		}
		ResetGuardianKey(home, c.run)
		if _, err := LoadGuardianKey(home, c.run); err == nil {
			t.Errorf("%s: key after reset", c.b)
		}
	}
	if len(kc.items) != 0 || len(st.items) != 0 {
		t.Errorf("items left after reset: %v %v", kc.items, st.items)
	}
	// Unknown references are refused, not taken for a key.
	home := t.TempDir()
	os.MkdirAll(dpapi.GuardianStateDir(home), 0o700)
	os.WriteFile(dpapi.GuardianKeyFile(home), []byte("keychain:other/item"), 0o600)
	if _, err := LoadGuardianKey(home, kc.run); err == nil {
		t.Error("unknown reference accepted")
	}
}

// TestRealSecretService runs against a real Secret Service (PA_REAL_SECRET_SERVICE=1, e.g. under
// dbus-run-session with an unlocked gnome-keyring), with throwaway items it removes.
func TestRealSecretService(t *testing.T) {
	if os.Getenv("PA_REAL_SECRET_SERVICE") != "1" {
		t.Skip("set PA_REAL_SECRET_SERVICE=1 with a session bus and an unlocked keyring")
	}
	if _, err := exec.LookPath(SecretTool); err != nil {
		t.Skip(err)
	}
	if err := Probe(SecretService, nil); err != nil {
		t.Fatal("probe:", err)
	}
	if b, err := Select("linux", nil); b != SecretService {
		t.Fatal(b, err)
	}
	it := Item{Service: "com.mrcodium.pocket-agent.gotest", Account: "device", Label: "go test"}
	s, _ := ItemStore(SecretService, it, nil)
	if err := s.Save("dsk_real_1"); err != nil {
		t.Fatal(err)
	}
	if err := s.Save("dsk_real_2"); err != nil { // replaces
		t.Fatal(err)
	}
	if v, err := s.Load(); v != "dsk_real_2" || err != nil {
		t.Errorf("%q %v", v, err)
	}
	if !s.Exists() {
		t.Error("exists")
	}
	s.Clear()
	if s.Exists() {
		t.Error("cleared but exists")
	}
	if _, err := s.Load(); !errors.Is(err, ErrNotFound) {
		t.Error(err)
	}
	// Never the real Guardian item, whatever keyring this runs against.
	real := GuardianItem
	GuardianItem = Item{Service: "com.mrcodium.pocket-agent.gotest.guardian", Account: "key", Label: "go test"}
	defer func() { GuardianItem = real }()
	home := t.TempDir()
	pub, err := EnsureGuardianKey(home, SecretService, nil)
	if err != nil {
		t.Fatal(err)
	}
	k, err := LoadGuardianKey(home, nil)
	if err != nil {
		t.Fatal(err)
	}
	signs(t, k, pub)
	ResetGuardianKey(home, nil)
	g, _ := ItemStore(SecretService, GuardianItem, nil)
	if g.Exists() {
		t.Error("guardian item left")
	}
}
