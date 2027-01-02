package contract

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/runtimes"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/sig"
)

// keysOf reads a context's {id: spki} key list.
func keysOf(t *testing.T, v any) sig.Keys {
	t.Helper()
	m := map[string]string{}
	o := obj(t, v)
	for _, id := range o.Keys() {
		m[id] = str(t, o, id)
	}
	keys, err := sig.KeysFromSPKI(m)
	if err != nil {
		t.Fatal(err)
	}
	return keys
}

// signing.json (crypto.ts signingFixture): signPayload(key, payload), exact text and signature.
func TestSigning(t *testing.T) {
	runRaw(t, "signing", func(t *testing.T, c Case, ctx any) {
		k := obj(t, obj(t, ctx).Value("key"))
		seed, err := hex.DecodeString(str(t, k, "seed"))
		if err != nil {
			t.Fatal(err)
		}
		priv := ed25519.NewKeyFromSeed(seed)
		der, _ := x509.MarshalPKIXPublicKey(priv.Public())
		if got := base64.StdEncoding.EncodeToString(der); got != str(t, k, "spki") {
			t.Fatalf("public key %s, context says %s", got, str(t, k, "spki"))
		}
		got, err := sig.SignPayload(priv, obj(t, c.Input).Value("payload"))
		if err != nil {
			t.Fatal(err)
		}
		want := obj(t, c.Expect)
		if w := str(t, want, "payload"); got.Payload != w {
			t.Errorf("payload\n got: %s\nwant: %s", got.Payload, w)
		}
		if w := str(t, want, "signature"); got.Signature != w {
			t.Errorf("signature %s, want %s", got.Signature, w)
		}
	})
}

// signing-time.json (crypto.ts signingTimeFixture): signingTime for a fresh process, exact text.
func TestSigningTime(t *testing.T) {
	runRaw(t, "signing-time", func(t *testing.T, c Case, _ any) {
		var nowMs []int64
		if err := js.Unmarshal(obj(t, c.Input).Value("nowMs"), &nowMs); err != nil {
			t.Fatal(err)
		}
		var want []string
		if err := js.Unmarshal(c.Expect, &want); err != nil {
			t.Fatal(err)
		}
		var clock sig.Clock
		for i, ms := range nowMs {
			if got := clock.At(ms); got != want[i] {
				t.Errorf("call %d: %s, want %s", i, got, want[i])
			}
		}
	})
}

// verify-action.json (crypto.ts verifyActionFixture).
func TestVerifyAction(t *testing.T) {
	run(t, "verify-action", func(t *testing.T, input, ctx any) any {
		c, in := obj(t, ctx), obj(t, input)
		return sig.VerifyAction(in.Value("signed"), str(t, c, "deviceId"), keysOf(t, c.Value("actionKeys")), num(t, in, "now"))
	})
}

// verify-manifest.json (crypto.ts verifyManifestFixture).
func TestVerifyManifest(t *testing.T) {
	run(t, "verify-manifest", func(t *testing.T, input, ctx any) any {
		return sig.VerifyManifest(obj(t, input).Value("signed"), keysOf(t, obj(t, ctx).Value("releaseKeys")))
	})
}

// revocation.json (crypto.ts revocationFixture).
func TestRevocation(t *testing.T) {
	run(t, "revocation", func(t *testing.T, input, ctx any) any {
		in := obj(t, input)
		return sig.VerifyRevocation(in.Value("revocation"), str(t, in, "reason"), sig.RevocationCheck{
			DeviceID: str(t, in, "deviceId"),
			Nonce:    str(t, in, "nonce"),
			Keys:     keysOf(t, obj(t, ctx).Value("actionKeys")),
		})
	})
}

// select-runtime.json (crypto.ts selectRuntimeFixture): verifyManifest, then selectRuntime.
func TestSelectRuntime(t *testing.T) {
	run(t, "select-runtime", func(t *testing.T, input, ctx any) any {
		in := obj(t, input)
		m := sig.VerifyManifest(in.Value("signed"), keysOf(t, obj(t, ctx).Value("releaseKeys")))
		if !m.OK {
			return m
		}
		var node *string
		if s, ok := in.Value("node").(string); ok {
			node = &s
		}
		return runtimes.Select(m.Manifest, str(t, in, "platform"), str(t, in, "arch"), node)
	})
}
