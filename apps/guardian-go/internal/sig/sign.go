package sig

import (
	"crypto/ed25519"
	"encoding/base64"
	"sync"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

var (
	jsUTF8       = js.EncodeUTF8
	decodeBase64 = js.DecodeBase64
)

// Signed is a signed request body: the payload's JSON text and its signature (base64).
type Signed struct {
	Payload   string `js:"payload"`
	Signature string `js:"signature"`
}

// SignPayload is signPayload(key, payload): text = JSON.stringify(payload) (js.Stringify:
// properties in the order the payload gives them, JavaScript escaping and number formatting),
// signature = base64(Ed25519(utf8(text))). Build payloads as structs or *js.Object, never maps.
func SignPayload(key ed25519.PrivateKey, payload any) (Signed, error) {
	text, err := js.Stringify(payload)
	if err != nil {
		return Signed{}, err
	}
	sig := ed25519.Sign(key, js.EncodeUTF8(text))
	return Signed{Payload: text, Signature: base64.StdEncoding.EncodeToString(sig)}, nil
}

// Clock hands out signing times (signingTime in identity.ts): never the same as or earlier
// than the previous one it gave (the API keeps the latest time it accepted, so two requests in
// the same millisecond would otherwise refuse each other). The zero value is a fresh process.
type Clock struct {
	mu   sync.Mutex
	last int64
}

// At is signingTime(new Date(nowMs)): max(now, previous + 1 ms) as toISOString().
func (c *Clock) At(nowMs int64) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	ms := nowMs
	if c.last+1 > ms {
		ms = c.last + 1
	}
	c.last = ms
	return js.ISOString(ms)
}

// processClock is the module-level lastSignedMs of identity.ts.
var processClock Clock

// SigningTime is signingTime(now) for this process.
func SigningTime(now time.Time) string { return processClock.At(now.UnixMilli()) }
