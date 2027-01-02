package sig

import (
	"crypto/ed25519"
	"crypto/sha256"
	"testing"
)

// A payload built as Go structs (as the real Guardian builds it) signs to the very text and
// signature of signing.json's "heartbeat" case.
func TestSignPayloadStruct(t *testing.T) {
	type agent struct {
		State   string `js:"state"`
		PID     int    `js:"pid"`
		Version string `js:"version"`
	}
	type health struct {
		V               int     `js:"v"`
		GuardianVersion string  `js:"guardianVersion"`
		Condition       string  `js:"condition"`
		Note            *string `js:"note,omitempty"`
		Agent           agent   `js:"agent"`
		CheckedAt       string  `js:"checkedAt"`
	}
	type heartbeat struct {
		DeviceID string `js:"deviceId"`
		TS       string `js:"ts"`
		Nonce    string `js:"nonce"`
		Health   health `js:"health"`
	}
	note := "the installed 3.16.2 predates the Guardian (3.17.0) & <more>"
	seed := sha256.Sum256([]byte("guardian-contract-test-key:guardian-device-key"))
	got, err := SignPayload(ed25519.NewKeyFromSeed(seed[:]), heartbeat{
		DeviceID: "0190c1a0-0000-7000-8000-00000000abcd",
		TS:       "2026-12-27T10:00:00.000Z",
		Nonce:    "AAAAAAAAAAAAAAAAAAAAAAAA",
		Health: health{V: 1, GuardianVersion: "1.2.1", Condition: "ok", Note: &note,
			Agent: agent{State: "held", PID: 1234, Version: "3.18.2"}, CheckedAt: "2026-12-27T10:00:00.000Z"},
	})
	if err != nil {
		t.Fatal(err)
	}
	const text = `{"deviceId":"0190c1a0-0000-7000-8000-00000000abcd","ts":"2026-12-27T10:00:00.000Z","nonce":"AAAAAAAAAAAAAAAAAAAAAAAA","health":{"v":1,"guardianVersion":"1.2.1","condition":"ok","note":"the installed 3.16.2 predates the Guardian (3.17.0) & <more>","agent":{"state":"held","pid":1234,"version":"3.18.2"},"checkedAt":"2026-12-27T10:00:00.000Z"}}`
	const signature = "j0YT3QRubhR62e0Zbj9VyIQE+Gs5BFc2zKURQLh/VItS3WkbwFI5Zd7W9wHzPUIwQ1DzP/3ygrZcnl0PvCbTAg=="
	if got.Payload != text || got.Signature != signature {
		t.Errorf("got %s / %s", got.Payload, got.Signature)
	}
}

func TestClockIsMonotonic(t *testing.T) {
	var c Clock
	if a, b := c.At(1000), c.At(1000); a != "1970-01-01T00:00:01.000Z" || b != "1970-01-01T00:00:01.001Z" {
		t.Errorf("got %s, %s", a, b)
	}
}
