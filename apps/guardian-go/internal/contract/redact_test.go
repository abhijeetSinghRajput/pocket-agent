package contract

import (
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/redact"
)

// redact.json (text.ts redactFixture): redact(text, {userNames}), the output text exactly.
func TestRedact(t *testing.T) {
	runRaw(t, "redact", func(t *testing.T, c Case, _ any) {
		in := obj(t, c.Input)
		names := []string{}
		if err := js.Unmarshal(in.Value("userNames"), &names); err != nil {
			t.Fatal(err)
		}
		got := redact.Redact(str(t, in, "text"), names)
		if want, _ := c.Expect.(string); got != want {
			t.Errorf("\n got: %q\nwant: %q", got, want)
		}
	})
}
