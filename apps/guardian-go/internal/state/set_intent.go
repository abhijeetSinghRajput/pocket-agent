package state

import (
	"fmt"
	"os"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// SetIntent is setIntent(home, patch) (intent.ts): {...readIntent(home), ...patch, updatedAt:
// now}, written as JSON.stringify(next, null, 2) into <home>/intent.json.<pid>.tmp (0600), then
// renamed. patch holds "on" / "off" values by key (supervision, guardian, guardianActions), in
// the order given; an existing key keeps its place, as in a JavaScript spread.
func SetIntent(home string, patch ...[2]string) (Intent, error) {
	cur := ReadIntent(home)
	next := js.NewObject()
	for _, kv := range []struct {
		k string
		v *string
	}{{"supervision", cur.Supervision}, {"guardian", cur.Guardian}, {"guardianActions", cur.GuardianActions}, {"updatedAt", cur.UpdatedAt}} {
		if kv.v != nil {
			next.Set(kv.k, *kv.v)
		}
	}
	for _, kv := range patch {
		next.Set(kv[0], kv[1])
	}
	next.Set("updatedAt", nowISO())
	if err := os.MkdirAll(home, 0o777); err != nil {
		return Intent{}, err
	}
	text, err := js.StringifyIndent(next, "  ")
	if err != nil {
		return Intent{}, err
	}
	file := IntentFile(home)
	tmp := fmt.Sprintf("%s.%d.tmp", file, os.Getpid())
	if err := os.WriteFile(tmp, js.EncodeUTF8(text), 0o600); err != nil {
		return Intent{}, err
	}
	if err := os.Rename(tmp, file); err != nil {
		return Intent{}, err
	}
	return ReadIntent(home), nil
}
