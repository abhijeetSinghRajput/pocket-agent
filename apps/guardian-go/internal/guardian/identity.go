package guardian

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/sig"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// Constants of identity.ts (the protocol's, repeated).
const (
	keyEntropy = "pocket-agent-guardian-key-v1"
	// HeartbeatPath is GUARDIAN_HEARTBEAT_PATH.
	HeartbeatPath = "/guardian/heartbeat"
	// HeartbeatMs is GUARDIAN_HEARTBEAT_MS.
	HeartbeatMs = 60_000
	// MaxJSONBody is MAX_JSON_BODY: the largest JSON body read from any answer (but the manifest).
	MaxJSONBody = 64 * 1024
)

// Heartbeat outcomes (HeartbeatOutcome in identity.ts).
const (
	Sent            = "sent"
	Offline         = "offline"
	NotRegistered   = "not-registered"
	Revoked         = "revoked"
	GuardianRevoked = "guardian-revoked"
	RefusedOutcome  = "refused"
	// Replayed: 409, the API saw this time or nonce before.
	Replayed = "replayed"
)

// KeyFile is guardianKeyFile(home): the DPAPI-protected private key.
func KeyFile(home string) string { return winpath.Join(names.GuardianStateDir(home), "key.dpapi") }

// PublicKeyFile is guardianPublicKeyFile(home).
func PublicKeyFile(home string) string { return winpath.Join(names.GuardianStateDir(home), "key.pub") }

// RegisteredFile is guardianRegisteredFile(home): present once the API accepted the public key.
func RegisteredFile(home string) string {
	return winpath.Join(names.GuardianStateDir(home), "key.registered")
}

// LoadKey is loadGuardianKey(home, unprotect): the private key, or nil when the file is missing
// or can't be unprotected or parsed. key.dpapi holds the protected base64 text of the PKCS#8 DER.
func LoadKey(home string, unprotect func(blob, entropy string) (string, error)) ed25519.PrivateKey {
	b, err := os.ReadFile(KeyFile(home))
	if err != nil {
		return nil
	}
	der, err := unprotect(js.Trim(js.DecodeUTF8(b)), keyEntropy)
	if err != nil {
		return nil
	}
	k, err := sig.ParsePKCS8(js.DecodeBase64(js.Trim(der)))
	if err != nil {
		return nil
	}
	return k
}

// KeyRegistered is guardianKeyRegistered(home): the key on disk is the one the API accepted.
func KeyRegistered(home string) bool {
	reg, err1 := os.ReadFile(RegisteredFile(home))
	pub, err2 := os.ReadFile(PublicKeyFile(home))
	if err1 != nil || err2 != nil {
		return false
	}
	lines := strings.Split(js.DecodeUTF8(reg), "\n")
	if len(lines) < 2 {
		return false
	}
	r := js.Trim(lines[1])
	return r != "" && r == js.Trim(js.DecodeUTF8(pub))
}

// ResetKey is resetGuardianKey(home): the key pair and its registration removed (the runtime
// makes and registers a new one).
func ResetKey(home string) {
	for _, f := range []string{KeyFile(home), PublicKeyFile(home), RegisteredFile(home)} {
		_ = os.Remove(f)
	}
}

// NewNonce is newNonce(): 18 random bytes, base64url (24 characters).
func NewNonce() string {
	var b [18]byte
	_, _ = rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

// heartbeatPayload is GuardianHeartbeatPayload.
type heartbeatPayload struct {
	DeviceID string  `js:"deviceId"`
	TS       string  `js:"ts"`
	Nonce    string  `js:"nonce"`
	Health   *Health `js:"health"`
}

// SignHeartbeat is signHeartbeat(key, deviceId, health, now).
func SignHeartbeat(key ed25519.PrivateKey, deviceID string, h *Health, now time.Time) (sig.Signed, error) {
	return sig.SignPayload(key, heartbeatPayload{DeviceID: deviceID, TS: sig.SigningTime(now), Nonce: NewNonce(), Health: h})
}

// HTTPDoer is the fetch the Guardian uses (*http.Client).
type HTTPDoer interface {
	Do(req *http.Request) (*http.Response, error)
}

// resolve is new URL(pathname, base).
func resolve(base, pathname string) (string, error) {
	b, err := url.Parse(base)
	if err != nil {
		return "", err
	}
	if b.Scheme == "" || b.Host == "" {
		return "", errors.New("Invalid URL")
	}
	ref, err := url.Parse(pathname)
	if err != nil {
		return "", err
	}
	return b.ResolveReference(ref).String(), nil
}

// response is an answer whose body is read within the request's own time limit.
type response struct {
	*http.Response
	cancel context.CancelFunc
}

func (r *response) Close() {
	_ = r.Body.Close()
	r.cancel()
}

// ok is res.ok.
func (r *response) ok() bool { return r.StatusCode >= 200 && r.StatusCode <= 299 }

// fetch is fetch(url, {method, headers, body, signal: AbortSignal.timeout(timeout)}). The time
// limit covers reading the body too; Close the response.
func fetch(doer HTTPDoer, method, u string, headers map[string]string, body []byte, timeout time.Duration) (*response, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, rd)
	if err != nil {
		cancel()
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := doer.Do(req)
	if err != nil {
		cancel()
		return nil, err
	}
	return &response{Response: res, cancel: cancel}, nil
}

// fetchMessage is what Node's fetch error says ((e as Error).message): "fetch failed" for a
// network error, the timeout's own text for AbortSignal.timeout.
func fetchMessage(err error) string {
	if errors.Is(err, context.DeadlineExceeded) || strings.Contains(err.Error(), "deadline exceeded") {
		return "The operation was aborted due to timeout"
	}
	if strings.Contains(err.Error(), "Invalid URL") {
		return "Invalid URL"
	}
	return "fetch failed"
}

// ReadBodyCapped is readBodyCapped(res, max): the body, or false when it is larger than max
// (never read whole); an error reading it is an error.
func ReadBodyCapped(res *http.Response, max int64) ([]byte, bool, error) {
	if n, err := strconv.ParseFloat(res.Header.Get("content-length"), 64); err == nil && n > float64(max) {
		return nil, false, nil
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, max+1))
	if err != nil {
		return nil, false, err
	}
	if int64(len(b)) > max {
		return nil, false, nil
	}
	return b, true, nil
}

// ReadJSONCapped is readJsonCapped(res, max): the JSON value, or js.Undefined when larger or not
// JSON. Never fails.
func ReadJSONCapped(res *http.Response, max int64) any {
	b, ok, err := ReadBodyCapped(res, max)
	if err != nil || !ok {
		return js.Undefined
	}
	v, err := js.Parse(js.DecodeUTF8(b))
	if err != nil {
		return js.Undefined
	}
	return v
}

func prop(v any, k string) any {
	if o, ok := v.(*js.Object); ok {
		return o.Value(k)
	}
	return js.Undefined
}

// UnauthorizedOutcome is unauthorizedOutcome(res, check): what a 401 from a Guardian route means.
// A revocation counts only when proven by a statement signed by a key in check for this request;
// with no check, or no key in it, the old rule (the answer counts).
func UnauthorizedOutcome(res *http.Response, check *sig.RevocationCheck) string {
	body := ReadJSONCapped(res, MaxJSONBody)
	e := prop(body, "error")
	if !js.StrictEqual(e, "device_revoked") && !js.StrictEqual(e, "guardian_revoked") {
		return NotRegistered
	}
	reason := e.(string)
	outcome := GuardianRevoked
	if reason == "device_revoked" {
		outcome = Revoked
	}
	if check == nil || len(check.Keys) == 0 {
		return outcome
	}
	if sig.VerifyRevocation(prop(body, "revocation"), reason, *check) {
		return outcome
	}
	return RefusedOutcome
}

// SignedRequestOf is signedRequestOf(body, keys): the deviceId and nonce of a signed body.
func SignedRequestOf(body sig.Signed, keys sig.Keys) *sig.RevocationCheck {
	v, err := js.Parse(body.Payload)
	if err != nil {
		return nil
	}
	d, ok1 := prop(v, "deviceId").(string)
	n, ok2 := prop(v, "nonce").(string)
	if !ok1 || !ok2 {
		return nil
	}
	return &sig.RevocationCheck{DeviceID: d, Nonce: n, Keys: keys}
}

// SendHeartbeat is sendHeartbeat(apiUrl, body, fetch, actionKeys) (10 s). keys nil: no check.
func SendHeartbeat(doer HTTPDoer, apiURL string, body sig.Signed, keys sig.Keys) string {
	u, err := resolve(apiURL, HeartbeatPath)
	if err != nil {
		return Offline
	}
	res, err := fetch(doer, http.MethodPost, u, map[string]string{"content-type": "application/json"},
		[]byte(js.MustStringify(body)), 10*time.Second)
	if err != nil {
		return Offline
	}
	defer res.Close()
	switch {
	case res.ok():
		return Sent
	case res.StatusCode == 401:
		var check *sig.RevocationCheck
		if keys != nil {
			check = SignedRequestOf(body, keys)
		}
		return UnauthorizedOutcome(res.Response, check)
	case res.StatusCode == 409:
		return Replayed
	}
	return RefusedOutcome
}

// MutedChannel is MutedChannel (identity.ts): after limit "replayed" answers in a row the key is
// reset (the runtime makes and registers a new pair).
type MutedChannel struct {
	count int
	limit int
}

// NewMutedChannel is new MutedChannel(limit) (5 by default).
func NewMutedChannel(limit int) *MutedChannel { return &MutedChannel{limit: limit} }

// Observe is observe(replayed): true when the key should be reset now (the count starts over).
func (m *MutedChannel) Observe(replayed bool) bool {
	if replayed {
		m.count++
	} else {
		m.count = 0
	}
	if m.count < m.limit {
		return false
	}
	m.count = 0
	return true
}

// RevocationLatch is RevocationLatch (identity.ts): acting on a revocation is final, so it takes
// two answers in a row, at least apartMs apart; anything else in between starts over.
type RevocationLatch struct {
	apartMs   int64
	firstKind string
	firstAt   int64
}

// NewRevocationLatch is new RevocationLatch(apartMs) (60 s by default).
func NewRevocationLatch(apartMs int64) *RevocationLatch { return &RevocationLatch{apartMs: apartMs} }

// Observe is observe(outcome, now): "device", "guardian" or "" (null).
func (l *RevocationLatch) Observe(outcome string, now int64) string {
	if outcome != Revoked && outcome != GuardianRevoked {
		l.firstKind = ""
		return ""
	}
	if l.firstKind != outcome {
		l.firstKind, l.firstAt = outcome, now
		return ""
	}
	if now-l.firstAt < l.apartMs {
		return ""
	}
	if outcome == Revoked {
		return "device"
	}
	return "guardian"
}
