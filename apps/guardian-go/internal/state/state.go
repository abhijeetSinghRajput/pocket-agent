// Package state reads and writes the user's choices the Guardian acts on, as the Node runtime
// keeps them: desired-state.json (a port of src/desired-state.ts) and intent.json (src/intent.ts).
//
// A desired state is kept as a *js.Object, not a struct: readDesiredState keeps every property
// of the file ({...raw}), known or not, and writes them back in their order.
package state

import (
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// KeepChatsState is KEEP_CHATS_STATE: the on-disk state of a stop that keeps chats.
const KeepChatsState = "stopped-keep-chats"

// DesiredStateFile is desiredStateFile(home): <home>/desired-state.json.
func DesiredStateFile(home string) string { return filepath.Join(home, "desired-state.json") }

// readJSON is JSON.parse(readFileSync(file, 'utf8')).
func readJSON(file string) (any, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	return js.Parse(js.DecodeUTF8(b))
}

func defaultState() *js.Object {
	return js.NewObject().Set("state", "running").Set("at", js.ISOString(0))
}

// ReadDesiredState is readDesiredState(home). A keep-chats stop on disk (state
// "stopped-keep-chats") reads as {state: "stopped", reason: "user_stop", keepChats: true} with
// the other properties kept; a missing or unreadable file, or an unknown state, reads as
// {state: "running", at: "1970-01-01T00:00:00.000Z"}.
func ReadDesiredState(home string) *js.Object {
	v, err := readJSON(DesiredStateFile(home))
	raw, ok := v.(*js.Object)
	if err != nil || !ok {
		return defaultState()
	}
	switch raw.Value("state") {
	case KeepChatsState:
		return raw.Clone().Set("state", "stopped").Set("reason", "user_stop").Set("keepChats", true)
	case "running", "stopped":
		return raw
	}
	return defaultState()
}

// KeepsChats is keepsChats(s): a stop that keeps chats (only a user stop does).
func KeepsChats(s *js.Object) bool {
	return js.StrictEqual(s.Value("state"), "stopped") && js.StrictEqual(s.Value("reason"), "user_stop") &&
		js.StrictEqual(s.Value("keepChats"), true)
}

// StartsPaused is startsPaused(s, now): !!s.pauseUntil && Date.parse(s.pauseUntil) > now.
func StartsPaused(s *js.Object, now int64) bool {
	p := s.Value("pauseUntil")
	return js.Truthy(p) && js.DateParse(js.ToString(p)) > float64(now)
}

// encode is what goes on disk: a keep-chats stop under its own state (unless legacy).
func encode(s *js.Object, legacy bool) *js.Object {
	if !KeepsChats(s) || legacy {
		return s.Clone()
	}
	return s.Clone().Set("state", KeepChatsState)
}

// write is write(home, s, legacy): JSON.stringify(encode(s), null, 2) into a temporary file
// (mode 0600), renamed over desired-state.json.
func write(home string, s *js.Object, legacy bool) error {
	if err := os.MkdirAll(home, 0o777); err != nil {
		return err
	}
	text, err := js.StringifyIndent(encode(s, legacy), "  ")
	if err != nil {
		return err
	}
	return writeAtomic(DesiredStateFile(home), text)
}

func writeAtomic(file, text string) error {
	tmp := fmt.Sprintf("%s.%d.tmp", file, os.Getpid())
	if err := os.WriteFile(tmp, js.EncodeUTF8(text), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}

// RawDesiredState is rawDesiredState(home): the state as written on disk (stopped-keep-chats
// included); ok is false when the file is missing or unreadable or its state not a string.
func RawDesiredState(home string) (state string, ok bool) {
	v, err := readJSON(DesiredStateFile(home))
	raw, isObj := v.(*js.Object)
	if err != nil || !isObj {
		return "", false
	}
	state, ok = raw.Value("state").(string)
	return state, ok
}

// ForOlderRuntime is forOlderRuntime(home): before an older runtime is put back, a keep-chats
// stop is rewritten as 3.18.x wrote it (stopped + keepChats), which every runtime reads as
// stopped. It reports whether it rewrote anything.
func ForOlderRuntime(home string) (bool, error) {
	if raw, ok := RawDesiredState(home); !ok || raw != KeepChatsState {
		return false, nil
	}
	return true, write(home, ReadDesiredState(home), true)
}

// PackageKnowsKeepChatsState is packageKnowsKeepChatsState(pkgDir): the runtime in pkgDir reads
// stopped-keep-chats (dist/cli.js, dist/supervisor.js and dist/guardian.js all carry it).
func PackageKnowsKeepChatsState(pkgDir string) bool {
	for _, f := range []string{"cli.js", "supervisor.js", "guardian.js"} {
		b, err := os.ReadFile(filepath.Join(pkgDir, "dist", f))
		if err != nil || !strings.Contains(js.DecodeUTF8(b), KeepChatsState) {
			return false
		}
	}
	return true
}

func nowISO() string { return js.ISOString(time.Now().UnixMilli()) }

// SetDesiredRunning is setDesiredRunning(home, reason): running, keeping a pending restart
// request.
func SetDesiredRunning(home, reason string) (*js.Object, error) {
	prev := ReadDesiredState(home)
	next := js.NewObject().Set("state", "running").Set("reason", reason).Set("at", nowISO())
	if r := prev.Value("restart"); js.Truthy(r) {
		next.Set("restart", r)
	}
	return next, write(home, next, false)
}

// SetDesiredStopped is setDesiredStopped(home, reason, {keepChats}): keepChats only counts for
// a user stop.
func SetDesiredStopped(home, reason string, keepChats bool) (*js.Object, error) {
	next := js.NewObject().Set("state", "stopped").Set("reason", reason).Set("at", nowISO())
	if keepChats && reason == "user_stop" {
		next.Set("keepChats", true)
	}
	return next, write(home, next, false)
}

// RequestRestart is requestRestart(home): asks for a restart (and running); returns the
// request id (a random UUID).
func RequestRestart(home string) (string, error) {
	id := randomUUID()
	now := nowISO()
	return id, write(home, js.NewObject().Set("state", "running").Set("reason", "restart").Set("at", now).
		Set("restart", js.NewObject().Set("id", id).Set("at", now)), false)
}

// keptLegacy: a keep-chats stop in the older form stays in it.
func keptLegacy(home string) bool {
	raw, ok := RawDesiredState(home)
	return ok && raw == "stopped"
}

// PauseStarts is pauseStarts(home, ms): holds automatic starts for a while.
func PauseStarts(home string, ms int64) error {
	prev := ReadDesiredState(home)
	until := js.ISOString(time.Now().UnixMilli() + ms)
	return write(home, prev.Clone().Set("pauseUntil", until), keptLegacy(home))
}

// ResumeStarts is resumeStarts(home): drops pauseUntil.
func ResumeStarts(home string) error {
	prev := ReadDesiredState(home).Clone()
	prev.Delete("pauseUntil")
	return write(home, prev, keptLegacy(home))
}

// randomUUID is crypto.randomUUID(): a version 4 UUID.
func randomUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// Intent is what the user chose for this PC (intent.json); nil: no choice recorded.
type Intent struct {
	Supervision     *string `js:"supervision,omitempty"`
	Guardian        *string `js:"guardian,omitempty"`
	GuardianActions *string `js:"guardianActions,omitempty"`
	UpdatedAt       *string `js:"updatedAt,omitempty"`
}

// IntentFile is intentFile(home): <home>/intent.json.
func IntentFile(home string) string { return filepath.Join(home, "intent.json") }

// ReadIntent is readIntent(home): only "on" / "off" values are kept, updatedAt only if a string;
// a missing or unreadable file is no choice at all.
func ReadIntent(home string) Intent {
	v, err := readJSON(IntentFile(home))
	raw, ok := v.(*js.Object)
	if err != nil || !ok {
		// JSON.parse failed, or raw.supervision threw on null; a non-object has no properties.
		return Intent{}
	}
	onOff := func(k string) *string {
		if s, ok := raw.Value(k).(string); ok && (s == "on" || s == "off") {
			return &s
		}
		return nil
	}
	in := Intent{Supervision: onOff("supervision"), Guardian: onOff("guardian"), GuardianActions: onOff("guardianActions")}
	if s, ok := raw.Value("updatedAt").(string); ok {
		in.UpdatedAt = &s
	}
	return in
}
