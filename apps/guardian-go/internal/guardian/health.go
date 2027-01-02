package guardian

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/brain"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// LockView is brain.LockView: {state, pid?, version?}.
type LockView = brain.LockView

// HealthGuardian is GuardianHealth['guardian'].
type HealthGuardian struct {
	Version string `js:"version"`
	PID     *int64 `js:"pid,omitempty"`
}

// HealthInstalled is GuardianHealth['installed'].
type HealthInstalled struct {
	Version *string `js:"version"`
}

// HealthLKG is GuardianHealth['lastKnownGood'].
type HealthLKG struct {
	Version string `js:"version"`
	At      string `js:"at"`
}

// Health is the protocol's GuardianHealth (health.json and the heartbeat), its properties in
// main.ts's order.
type Health struct {
	Schema        int             `js:"schema"`
	At            string          `js:"at"`
	Guardian      HealthGuardian  `js:"guardian"`
	Condition     string          `js:"condition"`
	Note          *string         `js:"note,omitempty"`
	Desired       brain.Desired   `js:"desired"`
	Agent         LockView        `js:"agent"`
	Supervisor    LockView        `js:"supervisor"`
	Installed     HealthInstalled `js:"installed"`
	LastKnownGood *HealthLKG      `js:"lastKnownGood"`
	SessionHosts  int             `js:"sessionHosts"`
	DiskFreeMb    *int64          `js:"diskFreeMb"`
}

// maxLog is MAX_LOG: guardian.log and events.jsonl roll over to <file>.1 past 512 KB.
const maxLog = 512 * 1024

// appendCapped is appendCapped(file, line) of main.ts: never stops for logging.
func appendCapped(file, line string) {
	_ = os.MkdirAll(filepath.Dir(file), 0o777)
	if st, err := os.Stat(file); err == nil && st.Size() > maxLog {
		_ = os.Rename(file, file+".1")
	}
	f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o666)
	if err != nil {
		return
	}
	_, _ = f.Write(js.EncodeUTF8(line))
	_ = f.Close()
}

// logLine is `${ISO} ${LEVEL.padEnd(5)} ${msg}\n`.
func logLine(atMs int64, level, msg string) string {
	l := strings.ToUpper(level)
	for len(l) < 5 {
		l += " "
	}
	return js.ISOString(atMs) + " " + l + " " + msg + "\n"
}

// eventLine is `${JSON.stringify({at, kind, ...detail})}\n`.
func eventLine(atMs int64, kind string, detail *js.Object) string {
	o := js.NewObject().Set("at", js.ISOString(atMs)).Set("kind", kind)
	if detail != nil {
		for _, k := range detail.Keys() {
			o.Set(k, detail.Value(k))
		}
	}
	return js.MustStringify(o) + "\n"
}
