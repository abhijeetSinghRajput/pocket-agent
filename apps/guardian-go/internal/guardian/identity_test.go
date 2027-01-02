package guardian

// Scenarios of apps/local-agent/test/guardian-identity.test.ts (the Guardian's side: loading the
// key, signing, heartbeats, revocation; making and registering the key is the runtime's).

import (
	"crypto/ed25519"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/sig"
)

func testHealth() *Health {
	return &Health{Schema: 1, At: js.ISOString(nowMs()), Guardian: HealthGuardian{Version: "1.0.0", PID: ptr(int64(1))},
		Condition: "ok", Desired: desiredView("running"), Agent: LockView{State: "held", PID: ptr(int64(2)), Version: ptr("3.17.0")},
		Supervisor: LockView{State: "held", PID: ptr(int64(3))}, Installed: HealthInstalled{Version: ptr("3.17.0")}, DiskFreeMb: ptr(int64(10))}
}

// writeKeyFiles is what the runtime's ensureGuardianKey + registerGuardianKey leave (with the
// fake DPAPI of fakePlatform).
func writeKeyFiles(t *testing.T, home string, k ed25519.PrivateKey, registered bool) {
	writeFile(t, KeyFile(home), "P:"+keyEntropy+":"+pkcs8(k))
	writeFile(t, PublicKeyFile(home), spki(k))
	if registered {
		writeFile(t, RegisteredFile(home), "2026-12-27T10:00:00.000Z\n"+spki(k)+"\n")
	}
}

func TestKeyLoadsSignsAndVerifies(t *testing.T) {
	h := t.TempDir()
	writeKeyFiles(t, h, guardianKey, true)
	p := newFakePlatform()
	k := LoadKey(h, p.DPAPIUnprotect)
	if k == nil || !KeyRegistered(h) {
		t.Fatal("not loaded")
	}
	body, err := SignHeartbeat(k, "0190c1a0-0000-7000-8000-000000000009", testHealth(), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	sigb, _ := base64.StdEncoding.DecodeString(body.Signature)
	if !ed25519.Verify(guardianKey.Public().(ed25519.PublicKey), []byte(body.Payload), sigb) {
		t.Fatal("bad signature")
	}
	v, _ := js.Parse(body.Payload)
	if js.MustStringify(v.(*js.Object).Keys()) != `["deviceId","ts","nonce","health"]` ||
		js.MustStringify(prop(v, "health").(*js.Object).Keys()) != `["schema","at","guardian","condition","desired","agent","supervisor","installed","lastKnownGood","sessionHosts","diskFreeMb"]` {
		t.Fatal(body.Payload)
	}
	again, _ := SignHeartbeat(k, "0190c1a0-0000-7000-8000-000000000009", testHealth(), time.Now())
	v2, _ := js.Parse(again.Payload)
	if prop(v, "nonce") == prop(v2, "nonce") || len(asStr(prop(v, "nonce"))) != 24 {
		t.Fatal("nonce reused")
	}
	// Another public key registered, or a blob DPAPI can't open: not usable.
	writeFile(t, RegisteredFile(h), "x\n"+spki(rogueKey)+"\n")
	if KeyRegistered(h) {
		t.Fatal("registered")
	}
	writeFile(t, KeyFile(h), "garbage")
	if LoadKey(h, p.DPAPIUnprotect) != nil {
		t.Fatal("loaded")
	}
}

func answering(status int, body string) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != HeartbeatPath || r.Header.Get("content-type") != "application/json" {
			w.WriteHeader(400)
			return
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
}

func TestHeartbeatThatCannotBeSentIsOffline(t *testing.T) {
	body := sig.Signed{Payload: "{}", Signature: "x"}
	if r := SendHeartbeat(http.DefaultClient, "http://127.0.0.1:9", body, nil); r != Offline {
		t.Fatal(r)
	}
	srv := answering(401, `{"error":"device_revoked"}`)
	defer srv.Close()
	if r := SendHeartbeat(http.DefaultClient, srv.URL, body, nil); r != Revoked {
		t.Fatal(r)
	}
	for status, want := range map[int]string{204: Sent, 409: Replayed, 500: RefusedOutcome} {
		s := answering(status, "")
		if r := SendHeartbeat(http.DefaultClient, s.URL, body, nil); r != want {
			t.Error(status, r)
		}
		s.Close()
	}
	nr := answering(401, `{"error":"unknown_key"}`)
	defer nr.Close()
	if r := SendHeartbeat(http.DefaultClient, nr.URL, body, nil); r != NotRegistered {
		t.Fatal(r)
	}
}

func TestAHeartbeatRevocationMustBeProven(t *testing.T) {
	const dev = "0190c1a0-0000-7000-8000-000000000001"
	body := sig.Signed{Payload: js.MustStringify(js.NewObject().Set("deviceId", dev).Set("nonce", "n0nce-0123456789abcdef").Set("ts", "x")), Signature: "x"}
	answer := func(nonce, reason string) *httptest.Server {
		st := js.MustStringify(js.NewObject().Set("kind", "revocation").Set("deviceId", dev).Set("reason", reason).
			Set("nonce", nonce).Set("ts", js.ISOString(nowMs())))
		rev := js.NewObject().Set("statement", st).
			Set("signature", base64.StdEncoding.EncodeToString(ed25519.Sign(apiKey, []byte(st)))).Set("keyId", "k-1")
		return answering(401, js.MustStringify(js.NewObject().Set("error", reason).Set("revocation", rev)))
	}
	keys := sig.Keys{"k-1": apiKey.Public().(ed25519.PublicKey)}
	ok := answer("n0nce-0123456789abcdef", "guardian_revoked")
	defer ok.Close()
	if r := SendHeartbeat(http.DefaultClient, ok.URL, body, keys); r != GuardianRevoked {
		t.Fatal(r)
	}
	other := answer("other-nonce-000000000", "guardian_revoked")
	defer other.Close()
	if r := SendHeartbeat(http.DefaultClient, other.URL, body, keys); r != RefusedOutcome {
		t.Fatal(r)
	}
	unsigned := answering(401, `{"error":"device_revoked"}`)
	defer unsigned.Close()
	if r := SendHeartbeat(http.DefaultClient, unsigned.URL, body, keys); r != RefusedOutcome {
		t.Fatal(r)
	}
	if r := SendHeartbeat(http.DefaultClient, ok.URL, body, sig.Keys{"k-1": rogueKey.Public().(ed25519.PublicKey)}); r != RefusedOutcome {
		t.Fatal(r)
	}
	// No action key pinned (before G2): the old rule.
	if r := SendHeartbeat(http.DefaultClient, unsigned.URL, body, sig.Keys{}); r != Revoked {
		t.Fatal(r)
	}
}

func TestRevocationLatch(t *testing.T) {
	l := NewRevocationLatch(60_000)
	for _, c := range []struct {
		o    string
		at   int64
		want string
	}{{Revoked, 0, ""}, {Revoked, 30_000, ""}, {Offline, 40_000, ""}, {Revoked, 50_000, ""}, {Revoked, 111_000, "device"}} {
		if got := l.Observe(c.o, c.at); got != c.want {
			t.Fatal(c, got)
		}
	}
	g := NewRevocationLatch(60_000)
	for _, c := range []struct {
		o    string
		at   int64
		want string
	}{{GuardianRevoked, 0, ""}, {Revoked, 70_000, ""}, {GuardianRevoked, 80_000, ""}, {GuardianRevoked, 150_000, "guardian"}} {
		if got := g.Observe(c.o, c.at); got != c.want {
			t.Fatal(c, got)
		}
	}
	n := NewRevocationLatch(60_000)
	for i := int64(0); i < 100; i++ {
		o := Offline
		if i%2 == 1 {
			o = NotRegistered
		}
		if n.Observe(o, i*60_000) != "" {
			t.Fatal(i)
		}
	}
}

func TestMutedChannelAndResetKey(t *testing.T) {
	m := NewMutedChannel(5)
	for i := 0; i < 4; i++ {
		if m.Observe(true) {
			t.Fatal(i)
		}
	}
	if m.Observe(false) {
		t.Fatal("an accepted answer starts over")
	}
	var got []bool
	for i := 0; i < 5; i++ {
		got = append(got, m.Observe(true))
	}
	if js.MustStringify(got) != "[false,false,false,false,true]" {
		t.Fatal(got)
	}
	h := t.TempDir()
	for _, f := range []string{KeyFile(h), PublicKeyFile(h), RegisteredFile(h)} {
		writeFile(t, f, "x")
	}
	ResetKey(h)
	for _, f := range []string{KeyFile(h), PublicKeyFile(h), RegisteredFile(h)} {
		if exists(f) {
			t.Fatal(f)
		}
	}
}
