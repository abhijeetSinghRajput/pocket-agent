package guardian

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// Config is guardian.json (GuardianConfig in config.ts), written by `pocket-agent guardian on`.
// Raw keeps the file as read; the typed fields are what the Guardian uses.
type Config struct {
	Raw            *js.Object
	Slot           string
	Version        string
	Home           string
	NodePath       string
	Prefix         string
	UserID         string
	SupervisorTask string
	GuardianTask   string
	// SupervisorAction is the task action as written (checked by names.CheckTaskAction before use).
	SupervisorAction any
	// endpoints is the raw endpoints value.
	endpoints any
	// NpmRegistry is "" when not set.
	NpmRegistry string
}

// Endpoint is cfg.endpoints?.[0]: ok is false when it is undefined (then the caller falls back to
// config.json's apiUrl, as `??` does).
func (c *Config) Endpoint() (string, bool) {
	if c == nil {
		return "", false
	}
	if a, isArray := c.endpoints.([]any); isArray && len(a) > 0 {
		s, ok := a[0].(string)
		return s, ok
	}
	return "", false
}

// readJSONFile is JSON.parse(readFileSync(file, 'utf8')).
func readJSONFile(file string) (any, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	return js.Parse(js.DecodeUTF8(b))
}

func str(o *js.Object, k string) string {
	s, _ := o.Value(k).(string)
	return s
}

// ReadConfig is readGuardianConfig(home): nil unless schema is 1 and prefix and nodePath are
// strings.
func ReadConfig(home string) *Config {
	v, err := readJSONFile(names.GuardianConfigFile(home))
	o, ok := v.(*js.Object)
	if err != nil || !ok || !js.StrictEqual(o.Value("schema"), 1.0) {
		return nil
	}
	if _, ok := o.Value("prefix").(string); !ok {
		return nil
	}
	if _, ok := o.Value("nodePath").(string); !ok {
		return nil
	}
	return &Config{
		Raw: o, Slot: str(o, "slot"), Version: str(o, "version"), Home: str(o, "home"),
		NodePath: str(o, "nodePath"), Prefix: str(o, "prefix"), UserID: str(o, "userId"),
		SupervisorTask: str(o, "supervisorTask"), GuardianTask: str(o, "guardianTask"),
		SupervisorAction: o.Value("supervisorAction"), endpoints: o.Value("endpoints"),
		NpmRegistry: str(o, "npmRegistry"),
	}
}

// actionOf is {command, args} of a task action that names.CheckTaskAction accepted.
func actionOf(a any) TaskSpec {
	o, _ := a.(*js.Object)
	spec := TaskSpec{Command: str(o, "command")}
	if args, ok := o.Value("args").([]any); ok {
		for _, x := range args {
			s, _ := x.(string)
			spec.Args = append(spec.Args, s)
		}
	}
	return spec
}

// SupervisorScript is supervisorScript(home) (supervisor-config.ts): <home>\supervisor\supervisor.js.
func SupervisorScript(home string) string { return winpath.Join(home, "supervisor", "supervisor.js") }

// supervisorConfigOK is !!readSupervisorConfig(home): supervisor.json with string cliPath and
// nodePath.
func supervisorConfigOK(home string) bool {
	v, err := readJSONFile(winpath.Join(home, "supervisor.json"))
	o, ok := v.(*js.Object)
	if err != nil || !ok {
		return false
	}
	_, a := o.Value("cliPath").(string)
	_, b := o.Value("nodePath").(string)
	return a && b
}

// sha256File is the sha helper of main.ts / actions.ts: the file's sha256 (hex), "" when it
// can't be read (null).
func sha256File(file string) string {
	b, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// writeJSON is writeJson(file, value) of main.ts: JSON.stringify(value, null, 2) into file.tmp,
// renamed over file.
func writeJSON(file string, value any) error {
	text, err := js.StringifyIndent(value, "  ")
	if err != nil {
		return err
	}
	return writeTextAtomic(file, text, 0o666)
}

// writeTextAtomic writes `${file}.tmp`, then renames it over file.
func writeTextAtomic(file, text string, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o777); err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", js.EncodeUTF8(text), mode); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

// copyAtomic is copyFileSync(source, `${target}.tmp`) then renameSync, after mkdir -p.
func copyAtomic(source, target string) error {
	b, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o777); err != nil {
		return err
	}
	if err := os.WriteFile(target+".tmp", b, 0o666); err != nil {
		return err
	}
	return os.Rename(target+".tmp", target)
}
