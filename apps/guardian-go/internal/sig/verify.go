package sig

import (
	"math"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/runtimes"
)

// ActionTypes is ACTION_TYPES (actions.ts): the G2 actions.
var ActionTypes = []string{"status", "diagnostics", "restart", "start", "stop", "stop-all", "repair-supervision"}

// RepairTypes is REPAIR_TYPES (repairs.ts): the G3 repairs, which need a fresh sign-in.
var RepairTypes = []string{"rollback", "reinstall", "update", "reset-state-file", "fix-api-url", "provision-runtime"}

// ResettableStateFiles is RESETTABLE_STATE_FILES: never credentials, the vault, pairing, chats
// or approvals (nor the Guardian's own memory).
var ResettableStateFiles = []string{"desired-state.json", "features.json", "inflight-commands.json", "supervisor-state.json"}

const (
	// ActionTTLMs is GUARDIAN_ACTION_TTL_MS.
	ActionTTLMs = 2 * 60_000
	// FutureSkewMs is FUTURE_SKEW_MS: an action dated this far ahead of this PC's clock is refused.
	FutureSkewMs = 5 * 60_000
	// StepUpWindowMs is STEP_UP_WINDOW_MS.
	StepUpWindowMs = 15 * 60_000
	// NoStepUp is NO_STEP_UP.
	NoStepUp = "no fresh sign-in recorded (stepUpAt)"
	// StepUpTooOld is STEP_UP_TOO_OLD.
	StepUpTooOld = "the fresh sign-in is too old for this action"
	// ReleaseManifestKind is RELEASE_MANIFEST_KIND.
	ReleaseManifestKind = "release-manifest"
	// NPMPackage is NPM_PACKAGE.
	NPMPackage = "@mrcodium/pocket-agent"
)

func includes(xs []string, v string) bool {
	for _, x := range xs {
		if x == v {
			return true
		}
	}
	return false
}

// IsRepairType is isRepairType(t).
func IsRepairType(t any) bool {
	s, ok := t.(string)
	return ok && includes(RepairTypes, s)
}

// isISO: typeof s === 'string' && !Number.isNaN(Date.parse(s)).
func isISO(v any) bool {
	s, ok := v.(string)
	return ok && !math.IsNaN(js.DateParse(s))
}

// prop is v[key] for a value that may not be an object (missing: Undefined).
func prop(v any, key string) any {
	if o, ok := v.(*js.Object); ok {
		return o.Value(key)
	}
	return js.Undefined
}

// nullish: v ?? fallback.
func nullish(v, fallback any) any {
	switch v.(type) {
	case nil, js.UndefinedType:
		return fallback
	}
	return v
}

// Envelope is a verified G2 action or G3 repair (ActionEnvelope in actions.ts), normalised.
type Envelope struct {
	V           int        `js:"v"`
	ActionID    string     `js:"actionId"`
	DeviceID    string     `js:"deviceId"`
	Type        string     `js:"type"`
	Params      *js.Object `js:"params"`
	RequestedBy string     `js:"requestedBy"`
	IssuedAt    string     `js:"issuedAt"`
	ExpiresAt   string     `js:"expiresAt"`
	KeyID       string     `js:"keyId"`
	// StepUpAt (repairs): when the owner signed in again for this.
	StepUpAt *string `js:"stepUpAt,omitempty"`
}

// Verified is verifyAction's answer: OK with the Action, or refused with a Reason. Trusted: it
// was signed by a pinned key (its ActionID, when set, can be journalled and answered).
type Verified struct {
	OK            bool
	Action        *Envelope
	Trusted       bool
	Reason        string
	ActionID      string // "" when unknown
	ForThisDevice *bool  // set when Trusted
}

// JSValue is the answer as actions.ts returns it.
func (v Verified) JSValue() any {
	if v.OK {
		return js.NewObject().Set("ok", true).Set("action", v.Action)
	}
	o := js.NewObject().Set("ok", false).Set("trusted", v.Trusted).Set("reason", v.Reason)
	if v.ActionID != "" {
		o.Set("actionId", v.ActionID)
	}
	if v.ForThisDevice != nil {
		o.Set("forThisDevice", *v.ForThisDevice)
	}
	return o
}

// VerifyAction is verifyAction(signed, deviceId, keys, now): one signed action ({action,
// signature}, as parsed from the poll answer). Nothing in it is believed before its signature
// verifies against a pinned key; then: actionId, this PC's deviceId, version, the action list,
// params, requestedBy, its time window, and a repair's own fields, in that order.
func VerifyAction(signed any, deviceID string, keys Keys, now int64) Verified {
	malformed := Verified{Reason: "malformed"}
	text, ok1 := prop(signed, "action").(string)
	signature, ok2 := prop(signed, "signature").(string)
	if !js.Truthy(signed) || !ok1 || js.Len16(text) > 4096 || !ok2 || !signatureRe.MatchString(signature) {
		return malformed
	}
	parsed, err := js.Parse(text)
	a, isObj := parsed.(*js.Object)
	if err != nil || !isObj {
		return malformed
	}
	keyID, _ := a.Value("keyId").(string)
	if !keyIDRe.MatchString(keyID) {
		keyID = ""
	}
	key, found := keys[keyID]
	if keyID == "" || !found {
		if keyID != "" {
			return Verified{Reason: `unknown key "` + keyID + `"`}
		}
		return Verified{Reason: "unknown key (none)"}
	}
	if !verify(key, text, signature) {
		return Verified{Reason: "bad signature"}
	}

	actionID, _ := a.Value("actionId").(string)
	if !uuidRe.MatchString(actionID) {
		actionID = ""
	}
	fail := func(reason string, forThisDevice bool) Verified {
		return Verified{Trusted: true, Reason: reason, ActionID: actionID, ForThisDevice: &forThisDevice}
	}
	if actionID == "" {
		return fail("malformed", true)
	}
	dev, ok := a.Value("deviceId").(string)
	if !ok || js.ToLower(dev) != js.ToLower(deviceID) {
		return fail("for another PC", false)
	}
	if v, ok := a.Value("v").(float64); !ok || v != 1 {
		return fail("unsupported version "+js.ToString(a.Value("v")), true)
	}
	typ, ok := a.Value("type").(string)
	if !ok || !(includes(ActionTypes, typ) || IsRepairType(typ)) {
		return fail(`unknown action "`+js.Slice16(js.ToString(a.Value("type")), 0, 40)+`"`, true)
	}
	params, ok := nullish(a.Value("params"), js.NewObject()).(*js.Object)
	if !ok {
		return fail("malformed", true)
	}
	requestedBy, ok := a.Value("requestedBy").(string)
	if !ok || !uuidRe.MatchString(requestedBy) {
		return fail("malformed", true)
	}
	if !isISO(a.Value("issuedAt")) || !isISO(a.Value("expiresAt")) {
		return fail("malformed", true)
	}
	issuedAt, expiresAt := a.Value("issuedAt").(string), a.Value("expiresAt").(string)
	issued, expires := js.DateParse(issuedAt), js.DateParse(expiresAt)
	t := float64(now)
	if expires <= t {
		return fail("expired", true)
	}
	if issued > t+FutureSkewMs {
		return fail("issued in the future (check this PC's clock)", true)
	}
	if expires-issued > ActionTTLMs+5_000 || expires < issued {
		return fail("lifetime too long", true)
	}
	if IsRepairType(typ) {
		if bad, refused := CheckRepairFields(a.Clone().Set("params", params), issued); refused {
			return fail(bad, true)
		}
	}
	env := &Envelope{
		V: 1, ActionID: actionID, DeviceID: dev, Type: typ, Params: params, RequestedBy: requestedBy,
		IssuedAt: issuedAt, ExpiresAt: expiresAt, KeyID: keyID,
	}
	if s, ok := a.Value("stepUpAt").(string); ok {
		env.StepUpAt = &s
	}
	return Verified{OK: true, Action: env}
}

// CheckRepairFields is checkRepairFields(a, issuedAt): the checks a repair envelope needs
// beyond a G2 one (after its signature verified): the fresh sign-in, and the parameters of its
// type. It returns why it is refused and true, or "" and false.
func CheckRepairFields(a *js.Object, issuedAt float64) (string, bool) {
	stepUp := math.NaN()
	if s, ok := a.Value("stepUpAt").(string); ok {
		stepUp = js.DateParse(s)
	}
	if math.IsNaN(stepUp) {
		return NoStepUp, true
	}
	// A minute of slack for the API's own clocks; never a sign-in older than the window.
	if stepUp > issuedAt+60_000 || issuedAt-stepUp > StepUpWindowMs {
		return StepUpTooOld, true
	}
	params := nullish(a.Value("params"), js.NewObject())
	switch typ, _ := a.Value("type").(string); typ {
	case "reinstall", "update":
		if v, ok := prop(params, "version").(string); !ok || !VersionRe.MatchString(v) {
			return "bad params: a version like 3.18.0 is required", true
		}
	case "reset-state-file":
		f, ok := prop(params, "file").(string)
		if !ok || !includes(ResettableStateFiles, f) {
			detail := ""
			if ok {
				detail = ` ("` + js.Slice16(f, 0, 60) + `")`
			}
			return "bad params: not a resettable state file" + detail, true
		}
	case "provision-runtime":
		if v, ok := prop(params, "node").(string); !ok || !runtimes.NodeVersionRe.MatchString(v) {
			return runtimes.BadVersion, true
		}
	}
	return "", false
}

// RevocationCheck is what a request the Guardian signed carried, to check a revocation answer
// against (RevocationCheck in identity.ts).
type RevocationCheck struct {
	DeviceID string
	// Nonce of the refused request: the API's statement must carry it.
	Nonce string
	// Keys: the action keys in effect.
	Keys Keys
}

// VerifyRevocation is verifyRevocation(revocation, reason, check): true only for the API's
// statement {kind:'revocation', deviceId, reason, nonce, ts} signed by one of check.Keys, about
// this PC (any case), this reason and this very request.
func VerifyRevocation(revocation any, reason string, check RevocationCheck) bool {
	statement, ok1 := prop(revocation, "statement").(string)
	signature, ok2 := prop(revocation, "signature").(string)
	keyID, ok3 := prop(revocation, "keyId").(string)
	if !js.Truthy(revocation) || !ok1 || js.Len16(statement) > 1024 || !ok2 || !signatureRe.MatchString(signature) || !ok3 {
		return false
	}
	key, found := check.Keys[keyID]
	if !found || !verify(key, statement, signature) {
		return false
	}
	v, err := js.Parse(statement)
	s, isObj := v.(*js.Object)
	if err != nil || !isObj {
		return false // JSON.parse threw, or s['kind'] is undefined / throws on null
	}
	dev, ok := s.Value("deviceId").(string)
	return js.StrictEqual(s.Value("kind"), "revocation") && ok && js.ToLower(dev) == js.ToLower(check.DeviceID) &&
		js.StrictEqual(s.Value("reason"), reason) && js.StrictEqual(s.Value("nonce"), check.Nonce)
}

// ReleaseEntry is one release of the signed manifest (ReleaseEntry in repairs.ts).
type ReleaseEntry struct {
	Version string `js:"version"`
	// Integrity is npm's integrity for the tarball: "sha512-<base64>".
	Integrity   string  `js:"integrity"`
	PublishedAt *string `js:"publishedAt,omitempty"`
	MinFrom     *string `js:"minFrom,omitempty"`
	// Withdrawn: pulled after publishing, never installed again.
	Withdrawn *bool `js:"withdrawn,omitempty"`
}

// ManifestCheck is verifyManifest's answer. Manifest is the parsed manifest as signed (unknown
// fields kept); Releases its releases, typed.
type ManifestCheck struct {
	OK       bool
	Manifest *js.Object
	Releases []ReleaseEntry
	KeyID    string
	Reason   string
}

// JSValue is the answer as repairs.ts returns it.
func (m ManifestCheck) JSValue() any {
	if m.OK {
		return js.NewObject().Set("ok", true).Set("manifest", m.Manifest).Set("keyId", m.KeyID)
	}
	return js.NewObject().Set("ok", false).Set("reason", m.Reason)
}

// VerifyManifest is verifyManifest(signed, keys): the signed release manifest ({manifest,
// signature, keyId}). Nothing in it is believed before its signature verifies against a pinned
// RELEASE key.
func VerifyManifest(signed any, keys Keys) ManifestCheck {
	refuse := func(reason string) ManifestCheck { return ManifestCheck{Reason: reason} }
	text, ok1 := prop(signed, "manifest").(string)
	signature, ok2 := prop(signed, "signature").(string)
	keyID, ok3 := prop(signed, "keyId").(string)
	if !js.Truthy(signed) || !ok1 || js.Len16(text) > 65536 || !ok2 || !signatureRe.MatchString(signature) ||
		!ok3 || !keyIDRe.MatchString(keyID) {
		return refuse("the release manifest is malformed")
	}
	key, found := keys[keyID]
	if !found {
		return refuse(`the release manifest is signed by an unknown key "` + keyID + `"`)
	}
	if !verify(key, text, signature) {
		return refuse("the release manifest has a bad signature")
	}
	v, err := js.Parse(text)
	if err != nil {
		return refuse("the release manifest is not JSON")
	}
	m, isObj := v.(*js.Object)
	if !isObj || !js.StrictEqual(m.Value("kind"), ReleaseManifestKind) {
		return refuse("the signed text is not a release manifest")
	}
	unexpected := refuse("the release manifest has an unexpected shape")
	releases, isArray := m.Value("releases").([]any)
	if !js.StrictEqual(m.Value("v"), 1.0) || !js.StrictEqual(m.Value("package"), NPMPackage) || !isArray || len(releases) > 200 {
		return unexpected
	}
	typed := make([]ReleaseEntry, 0, len(releases))
	for _, rv := range releases {
		r, ok := rv.(*js.Object)
		if !ok {
			return unexpected
		}
		version, ok := r.Value("version").(string)
		if !ok || !VersionRe.MatchString(version) {
			return unexpected
		}
		integrity, ok := r.Value("integrity").(string)
		if !ok || !IntegrityRe.MatchString(integrity) {
			return unexpected
		}
		e := ReleaseEntry{Version: version, Integrity: integrity}
		if mf, present := r.Get("minFrom"); present {
			s, ok := mf.(string)
			if !ok || !VersionRe.MatchString(s) {
				return unexpected
			}
			e.MinFrom = &s
		}
		if w, present := r.Get("withdrawn"); present {
			b, ok := w.(bool)
			if !ok {
				return unexpected
			}
			e.Withdrawn = &b
		}
		if p, ok := r.Value("publishedAt").(string); ok {
			e.PublishedAt = &p
		}
		typed = append(typed, e)
	}
	return ManifestCheck{OK: true, Manifest: m, Releases: typed, KeyID: keyID}
}
