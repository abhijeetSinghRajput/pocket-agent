package guardian

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/journal"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/sig"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// The protocol's constants, repeated in actions.ts.
const (
	PollPath = "/guardian/actions/poll"
	// PollHoldMs is GUARDIAN_POLL_HOLD_MS.
	PollHoldMs      = 25_000
	DeviceHeader    = "x-pocket-device"
	SignatureHeader = "x-pocket-signature"
	// ResultRetryMs: a result not acknowledged within a day is given up.
	ResultRetryMs = 24 * 60 * 60_000

	ActionsOff       = "remote actions are off on this PC"
	StoppedMidAction = journal.StoppedMidAction
	UpdateRunning    = "an update was running"
	ExpiredBeforeRun = "expired before it could run"
	StoppedOnPurpose = "Pocket Agent is stopped on purpose; use Start"
)

// ResultPath is GUARDIAN_ACTIONS_RESULT_PATH(actionId).
func ResultPath(actionID string) string { return "/guardian/actions/" + actionID + "/result" }

// DiagnosticsPath is GUARDIAN_DIAGNOSTICS_PATH(actionId).
func DiagnosticsPath(actionID string) string { return "/guardian/actions/" + actionID + "/diagnostics" }

// ActionsJournalFile is actionsJournalFile(home).
func ActionsJournalFile(home string) string {
	return winpath.Join(names.GuardianStateDir(home), "actions.jsonl")
}

// Outcomes (Outcome in actions.ts).
const (
	Done          = journal.Done
	Failed        = journal.Failed
	RefusedResult = journal.Refused
)

// Result is ActionResult.
type Result struct {
	Outcome string
	Detail  string
}

var goneForGood = map[string]bool{"disconnect": true, "uninstall": true, "revoked": true}

// mutating: every action that changes the install or its state (never while an update holds its
// lock): restart, start, stop, stop-all, repair-supervision and every repair.
func mutating(t string) bool {
	switch t {
	case "restart", "start", "stop", "stop-all", "repair-supervision":
		return true
	}
	return sig.IsRepairType(t)
}

// Identity is this PC's identity for the API (Identity in actions.ts).
type Identity struct {
	APIURL   string
	DeviceID string
	Key      ed25519.PrivateKey
}

// DiagnosticsSeams are the parts of DiagnosticsContext the caller may set (tests).
type DiagnosticsSeams struct {
	ProcessTable func() []ProcRow
	DNSLookup    func(host string) error
	UserNames    []string
	MaxBytes     int
}

// ActionContext is ActionContext (actions.ts). Nil funcs are absent; Platform, HTTP, Now and
// Sleep default to the real ones where nil.
type ActionContext struct {
	Home            string
	GuardianVersion string
	Cfg             func() *Config
	// Identity is nil when the Guardian can't use the API (not paired, key not registered).
	Identity func() *Identity
	Log      func(level, msg string)
	Event    func(kind string, detail *js.Object)
	// OnAuth: every 401 a Guardian route answers goes to the same revocation latch as heartbeats.
	OnAuth             func(outcome string)
	FreshHealth        func() (*Health, error)
	HeartbeatNow       func()
	OnSupervisorRepair func()
	LastKnownGood      func() *string
	Diagnostics        DiagnosticsSeams
	// Repairs (G3).
	RollbackTarget   func() *RollbackTarget
	OnRollback       func(from *string, to string)
	OnInstallChanged func()
	// OnReplayed: each poll answer, 409 or not.
	OnReplayed  func(replayed bool)
	NpmRegistry string
	NpmCli      string
	// RuntimeHTTP downloads Node runtimes (default: a client that stays on https://nodejs.org).
	RuntimeHTTP HTTPDoer
	// RuntimeSystem is this PC's {platform, arch} (default RuntimeSystem()).
	RuntimeSystem func() (platform, arch string)
	// Seams.
	Platform       Platform
	HTTP           HTTPDoer
	LockOf         func(role string) LockState
	AskAgentToStop func(keepChats bool) bool
	Sleep          func(ms int64)
	Now            func() int64
	Waits          Waits
}

func (c *ActionContext) event(kind string, detail *js.Object) {
	if c.Event != nil {
		c.Event(kind, detail)
	}
}

func (c *ActionContext) onAuth(o string) {
	if c.OnAuth != nil {
		c.OnAuth(o)
	}
}

// Actions is GuardianActions (actions.ts): the G2 channel (a signed long-poll, never an inbound
// connection), running only actions signed by a pinned API key, for this PC, unexpired and never
// seen before, and reporting signed results. The G3 repairs travel on it too.
type Actions struct {
	ctx     ActionContext
	Journal *journal.Journal
	Repairs *Repairs

	backoff     int64
	lastFailure string
	stopped     atomic.Bool
}

// NewActions is new GuardianActions(ctx): opens the journal and reports actions a previous
// Guardian started and never finished (failed, never run again).
func NewActions(ctx ActionContext) (*Actions, error) {
	if ctx.Now == nil {
		ctx.Now = func() int64 { return time.Now().UnixMilli() }
	}
	if ctx.Sleep == nil {
		ctx.Sleep = func(ms int64) { time.Sleep(time.Duration(ms) * time.Millisecond) }
	}
	if ctx.HTTP == nil {
		ctx.HTTP = http.DefaultClient
	}
	if ctx.LockOf == nil {
		p, home := ctx.Platform, ctx.Home
		ctx.LockOf = func(role string) LockState { return p.QueryLock(home, role) }
	}
	if ctx.AskAgentToStop == nil {
		home := ctx.Home
		ctx.AskAgentToStop = func(keep bool) bool { return AskAgentToStop(home, keep) }
	}
	if ctx.Log == nil {
		ctx.Log = func(string, string) {}
	}
	ctx.Waits = ctx.Waits.withDefaults()
	j, err := journal.Open(ActionsJournalFile(ctx.Home), ctx.Now, false)
	if err != nil {
		return nil, err
	}
	a := &Actions{ctx: ctx, Journal: j}
	a.Repairs = &Repairs{a: a}
	ids, err := j.RecoverInterrupted()
	for _, id := range ids {
		ctx.Log("warn", "action "+id+" was running when the Guardian stopped: reported failed, not run again")
		ctx.event("action-interrupted", js.NewObject().Set("actionId", id))
	}
	if err != nil {
		return nil, err
	}
	return a, nil
}

// ActionsOn is actionsOn(): the PC's owner turned remote actions on here.
func (a *Actions) ActionsOn() bool {
	g := state.ReadIntent(a.ctx.Home).GuardianActions
	return g != nil && *g == "on"
}

func encodeSigned(s sig.Signed) []byte { return js.EncodeUTF8(js.MustStringify(s)) }

// post is post(id, pathname, payload, timeoutMs): the signed {payload, signature} as JSON.
func (a *Actions) post(id *Identity, pathname string, payload any, timeout time.Duration) (*response, error) {
	u, err := resolve(id.APIURL, pathname)
	if err != nil {
		return nil, err
	}
	signed, err := sig.SignPayload(id.Key, payload)
	if err != nil {
		return nil, err
	}
	return fetch(a.ctx.HTTP, http.MethodPost, u, map[string]string{"content-type": "application/json"},
		encodeSigned(signed), timeout)
}

// postRaw is postRaw(...): the payload's exact JSON text as the body, the device id and the
// Ed25519 signature over those bytes in headers (the diagnostics upload).
func (a *Actions) postRaw(id *Identity, pathname string, payload any, timeout time.Duration) (*response, error) {
	u, err := resolve(id.APIURL, pathname)
	if err != nil {
		return nil, err
	}
	text, err := js.Stringify(payload)
	if err != nil {
		return nil, err
	}
	b := js.EncodeUTF8(text)
	return fetch(a.ctx.HTTP, http.MethodPost, u, map[string]string{
		"content-type":  "application/octet-stream",
		DeviceHeader:    id.DeviceID,
		SignatureHeader: base64.StdEncoding.EncodeToString(ed25519.Sign(id.Key, b)),
	}, b, timeout)
}

// authOutcome: a 401 to a request this Guardian signed; a revocation counts only when proven.
func (a *Actions) authOutcome(res *response, id *Identity, nonce string) string {
	return UnauthorizedOutcome(res.Response, &sig.RevocationCheck{
		DeviceID: id.DeviceID, Nonce: nonce,
		Keys: ActionKeys(a.ctx.Home, func(m string) { a.ctx.Log("warn", m) }),
	})
}

type pollPayload struct {
	DeviceID string `js:"deviceId"`
	TS       string `js:"ts"`
	Nonce    string `js:"nonce"`
	Kind     string `js:"kind"`
}

func (a *Actions) signingTime() string { return sig.SigningTime(time.Now()) }

// PollOnce is pollOnce(): asks for actions once (the API holds it up to 25 s) and handles what
// comes. It returns how long to wait before the next poll; a failure only lengthens the wait
// (5 s doubling to 60 s).
func (a *Actions) PollOnce() (wait int64) {
	defer func() {
		if p := recover(); p != nil {
			wait = a.fail(0, fmt.Sprint(p))
		}
	}()
	w, err := a.pollOnce()
	if err != nil {
		return a.fail(0, err.Error())
	}
	return w
}

func (a *Actions) pollOnce() (int64, error) {
	id := a.ctx.Identity()
	if id == nil {
		return 15_000, nil
	}
	if err := a.FlushResults(id); err != nil {
		return 0, err
	}
	if !a.ActionsOn() {
		return 15_000, nil
	}
	payload := pollPayload{DeviceID: id.DeviceID, TS: a.signingTime(), Nonce: NewNonce(), Kind: "poll"}
	t0 := a.ctx.Now()
	res, err := a.post(id, PollPath, payload, (PollHoldMs+15_000)*time.Millisecond)
	if err != nil {
		return 0, errors.New(fetchMessage(err))
	}
	defer res.Close()
	if res.StatusCode == 401 {
		o := a.authOutcome(res, id, payload.Nonce)
		a.ctx.onAuth(o)
		if o == Revoked || o == GuardianRevoked {
			return a.fail(70_000, ""), nil
		}
		return a.fail(60_000, ""), nil
	}
	if res.StatusCode == 409 {
		if a.ctx.OnReplayed != nil {
			a.ctx.OnReplayed(true)
		}
		return a.fail(0, "the API refused the poll as replayed"), nil
	}
	if !res.ok() {
		return a.fail(0, ""), nil
	}
	// At most 64 KB of JSON.
	body := ReadJSONCapped(res.Response, MaxJSONBody)
	a.ctx.onAuth(Sent)
	if a.ctx.OnReplayed != nil {
		a.ctx.OnReplayed(false)
	}
	a.backoff = 0
	list, _ := prop(body, "actions").([]any)
	if len(list) > 10 {
		list = list[:10]
	}
	if len(list) > 0 {
		if err := a.Handle(id, list); err != nil {
			return 0, err
		}
		return 0, nil
	}
	// Answered at once with nothing (an API that doesn't hold): don't spin.
	if a.ctx.Now()-t0 < 5_000 {
		return 5_000, nil
	}
	return 0, nil
}

func (a *Actions) fail(atLeast int64, why string) int64 {
	if a.backoff != 0 {
		a.backoff = min64(60_000, a.backoff*2)
	} else {
		a.backoff = 5_000
	}
	if why != "" && why != a.lastFailure {
		a.ctx.Log("warn", "action poll: "+why)
	}
	a.lastFailure = why
	if atLeast > a.backoff {
		return atLeast
	}
	return a.backoff
}

// Run is run(): the loop, independent of the tick and of heartbeats.
func (a *Actions) Run() {
	for !a.stopped.Load() {
		if w := a.PollOnce(); w > 0 {
			a.ctx.Sleep(w)
		}
	}
}

// Stop is stop().
func (a *Actions) Stop() { a.stopped.Store(true) }

// FlushResults is flushResults(id): sends results not yet acknowledged, oldest first (persisted,
// so a restarted Guardian sends them too); a day old: given up.
func (a *Actions) FlushResults(id *Identity) error {
	for _, p := range a.Journal.Pending() {
		at, _ := p.At.(float64)
		if float64(a.ctx.Now())-at > ResultRetryMs {
			if err := a.Journal.Dropped(p.ActionID, "a day old"); err != nil {
				return err
			}
			continue
		}
		outcome, _ := p.Outcome.Outcome.(string)
		detail := js.ToString(p.Outcome.Detail)
		switch a.sendResult(id, p.ActionID, Result{outcome, detail}) {
		case "acked":
			if err := a.Journal.Acked(p.ActionID); err != nil {
				return err
			}
		case "dropped":
			if err := a.Journal.Dropped(p.ActionID, "the API does not know it"); err != nil {
				return err
			}
		default:
			return nil // the API is unreachable: later
		}
	}
	return nil
}

type resultPayload struct {
	DeviceID string `js:"deviceId"`
	ActionID string `js:"actionId"`
	TS       string `js:"ts"`
	Nonce    string `js:"nonce"`
	Outcome  string `js:"outcome"`
	Detail   string `js:"detail"`
}

func (a *Actions) sendResult(id *Identity, actionID string, r Result) string {
	payload := resultPayload{DeviceID: id.DeviceID, ActionID: actionID, TS: a.signingTime(), Nonce: NewNonce(),
		Outcome: r.Outcome, Detail: js.Slice16(r.Detail, 0, 500)}
	res, err := a.post(id, ResultPath(actionID), payload, 15*time.Second)
	if err != nil {
		return "retry"
	}
	defer res.Close()
	if res.ok() || res.StatusCode == 409 {
		return "acked" // 409: it already has this result
	}
	if res.StatusCode == 404 || res.StatusCode == 410 {
		return "dropped"
	}
	if res.StatusCode == 401 {
		a.ctx.onAuth(a.authOutcome(res, id, payload.Nonce))
	}
	return "retry"
}

func (a *Actions) finish(id *Identity, actionID string, r Result) error {
	if err := a.Journal.RecordOutcome(actionID, r.Outcome, r.Detail); err != nil {
		return err
	}
	level := "warn"
	if r.Outcome == Done {
		level = "info"
	}
	a.ctx.Log(level, "action "+actionID+": "+r.Outcome+" ("+r.Detail+")")
	a.ctx.event("action-result", js.NewObject().Set("actionId", actionID).Set("outcome", r.Outcome))
	return a.FlushResults(id)
}

// Handle is handle(id, list): what the API sent. Untrusted ones are never run nor answered;
// trusted refusals are journalled and answered; the verified ones run oldest first.
func (a *Actions) Handle(id *Identity, list []any) error {
	keys := ActionKeys(a.ctx.Home, func(m string) { a.ctx.Log("warn", m) })
	checked := make([]sig.Verified, len(list))
	for i, x := range list {
		checked[i] = sig.VerifyAction(x, id.DeviceID, keys, a.ctx.Now())
	}
	var ok []*sig.Envelope
	for _, c := range checked {
		if c.OK {
			ok = append(ok, c.Action)
		}
	}
	sort.SliceStable(ok, func(i, j int) bool { return js.DateParse(ok[i].IssuedAt) < js.DateParse(ok[j].IssuedAt) })
	for _, c := range checked {
		if c.OK {
			continue
		}
		if !c.Trusted {
			// Not from the API's key: never run, never journalled (nothing in it is believed).
			a.ctx.Log("warn", "refused an action that is not signed by a trusted key: "+c.Reason)
			a.ctx.event("action-forged", js.NewObject().Set("reason", c.Reason))
			continue
		}
		if c.ActionID == "" || c.ForThisDevice == nil || !*c.ForThisDevice {
			a.ctx.Log("warn", "refused an action: "+c.Reason)
			continue
		}
		if a.Journal.Seen(c.ActionID) {
			if err := a.Journal.Resend(c.ActionID); err != nil {
				return err
			}
			if err := a.FlushResults(id); err != nil {
				return err
			}
			continue
		}
		if err := a.finish(id, c.ActionID, Result{RefusedResult, c.Reason}); err != nil {
			return err
		}
	}
	for _, e := range ok {
		if err := a.execute(id, e); err != nil {
			return err
		}
	}
	return nil
}

func (a *Actions) execute(id *Identity, e *sig.Envelope) error {
	if a.Journal.Seen(e.ActionID) {
		// A repeat: never run again; the first result goes out again.
		a.ctx.Log("info", "action "+e.ActionID+" ("+e.Type+") seen before: not run again")
		if err := a.Journal.Resend(e.ActionID); err != nil {
			return err
		}
		return a.FlushResults(id)
	}
	if !a.ActionsOn() {
		return a.finish(id, e.ActionID, Result{RefusedResult, ActionsOff})
	}
	expires := js.DateParse(e.ExpiresAt)
	if mutating(e.Type) {
		// Never while an update (or a rollback) changes the install: wait, while the action is valid.
		for a.ctx.LockOf(RoleUpdate).State != LockFree {
			if float64(a.ctx.Now()) >= expires {
				return a.finish(id, e.ActionID, Result{Failed, UpdateRunning})
			}
			a.ctx.Sleep(a.ctx.Waits.StepMs * 2)
		}
	}
	// Checked again right before it runs: a slow poll or the wait above may have outlived it.
	if float64(a.ctx.Now()) >= expires {
		return a.finish(id, e.ActionID, Result{RefusedResult, ExpiredBeforeRun})
	}
	if err := a.Journal.Started(e.ActionID, e.Type); err != nil {
		return err
	}
	stepUp := ""
	if e.StepUpAt != nil && *e.StepUpAt != "" {
		stepUp = ", signed in again at " + *e.StepUpAt
	}
	a.ctx.Log("info", "action "+e.ActionID+": "+e.Type+" (asked by "+e.RequestedBy+stepUp+")")
	a.ctx.event("action-started", js.NewObject().Set("actionId", e.ActionID).Set("type", e.Type))
	r, err := a.performSafely(id, e.ActionID, e.Type, e.Params)
	if err != nil {
		r = Result{Failed, js.Slice16("error: "+err.Error(), 0, 300)}
	}
	return a.finish(id, e.ActionID, r)
}

// performSafely is the try around perform: a panic is an error like a throw.
func (a *Actions) performSafely(id *Identity, actionID, typ string, params *js.Object) (r Result, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("%v", p)
		}
	}()
	return a.Perform(id, actionID, typ, params)
}

func paramString(params *js.Object, k string) string {
	v := params.Value(k)
	switch v.(type) {
	case nil, js.UndefinedType:
		return ""
	}
	return js.ToString(v)
}

// Perform is perform(id, a): runs one verified action of this PC.
func (a *Actions) Perform(id *Identity, actionID, typ string, params *js.Object) (Result, error) {
	switch typ {
	case "status":
		return a.status(), nil
	case "restart":
		return a.restart()
	case "start":
		return a.start()
	case "stop":
		return a.stopAgent(false)
	case "stop-all":
		return a.stopAgent(true)
	case "repair-supervision":
		return a.RepairSupervision()
	case "diagnostics":
		return a.diagnostics(id, actionID), nil
	case "rollback":
		return a.Repairs.Rollback()
	case "reinstall", "update":
		return a.Repairs.Reinstall(typ, paramString(params, "version"), id.APIURL)
	case "reset-state-file":
		return a.Repairs.ResetStateFile(paramString(params, "file"))
	case "fix-api-url":
		return a.Repairs.FixAPIURL()
	case "provision-runtime":
		return a.Repairs.ProvisionRuntime(paramString(params, "node"))
	}
	return Result{}, errors.New("unknown action " + typ)
}

func desiredOf(home string) (st, reason string) {
	d := state.ReadDesiredState(home)
	st, _ = d.Value("state").(string)
	if js.Truthy(d.Value("reason")) {
		reason = js.ToString(d.Value("reason"))
	}
	return st, reason
}

func (a *Actions) gone() string {
	st, reason := desiredOf(a.ctx.Home)
	if st != "stopped" || reason == "" || !goneForGood[reason] {
		return ""
	}
	what := "disconnected"
	switch reason {
	case "revoked":
		what = "removed from its account"
	case "uninstall":
		what = "uninstalled"
	}
	return "Pocket Agent was " + what + " on this PC; only the PC itself can bring it back"
}

// waitFor is waitFor(ms, probe): the probe's value once it has one, or false after ms.
func waitFor[T any](a *Actions, ms int64, probe func() (T, bool)) (T, bool) {
	until := a.ctx.Now() + ms
	for {
		if v, ok := probe(); ok {
			return v, true
		}
		if a.ctx.Now() >= until {
			var zero T
			return zero, false
		}
		a.ctx.Sleep(a.ctx.Waits.StepMs)
	}
}

// lockText is lockText(l).
func lockText(l LockState) string {
	switch l.State {
	case LockHeld:
		v := ""
		if l.Info.Version != "" {
			v = ", " + l.Info.Version
		}
		return "running (PID " + strconv.FormatInt(l.Info.PID, 10) + v + ")"
	case LockFree:
		return "not running"
	}
	return "not responding"
}

func secs(ms int64) string { return strconv.FormatInt(int64(jsRound(float64(ms)/1000)), 10) }

func (a *Actions) status() Result {
	var h *Health
	if a.ctx.FreshHealth != nil {
		h, _ = a.ctx.FreshHealth()
	}
	if a.ctx.HeartbeatNow != nil {
		a.ctx.HeartbeatNow()
	}
	if h != nil {
		lock := func(l LockView) string {
			switch l.State {
			case LockHeld:
				if l.PID != nil && *l.PID != 0 {
					return "running (PID " + strconv.FormatInt(*l.PID, 10) + ")"
				}
				return "running"
			case LockFree:
				return "not running"
			}
			return "not responding"
		}
		d := h.Condition
		if h.Note != nil && *h.Note != "" {
			d += " (" + *h.Note + ")"
		}
		inst := "unknown"
		if h.Installed.Version != nil {
			inst = *h.Installed.Version
		}
		d += "; agent " + lock(h.Agent) + "; supervisor " + lock(h.Supervisor) + "; installed " + inst +
			"; desired " + h.Desired.State
		if h.Desired.Reason != nil && *h.Desired.Reason != "" {
			d += " (" + *h.Desired.Reason + ")"
		}
		return Result{Done, d}
	}
	agent, sup := a.ctx.LockOf(RoleAgent), a.ctx.LockOf(RoleSupervisor)
	return Result{Done, "agent " + lockText(agent) + "; supervisor " + lockText(sup)}
}

// needSupervision: "running", "repair", or a refusal (the Guardian never starts the agent itself).
func (a *Actions) needSupervision() (string, *Result) {
	if a.ctx.LockOf(RoleSupervisor).State != LockFree {
		return "running", nil
	}
	sup := state.ReadIntent(a.ctx.Home).Supervision
	if sup == nil || *sup != "on" {
		d := "no supervision choice is recorded on this PC; run pocket-agent autostart enable there"
		if sup != nil && *sup == "off" {
			d = "supervision is off on this PC (autostart disabled); turn it on there"
		}
		return "", &Result{RefusedResult, d}
	}
	return "repair", nil
}

func (a *Actions) restart() (Result, error) {
	if g := a.gone(); g != "" {
		return Result{RefusedResult, g}, nil
	}
	// Stopped by the user: a restart would undo that choice; start does, by design.
	if st, reason := desiredOf(a.ctx.Home); st == "stopped" && reason == "user_stop" {
		return Result{RefusedResult, StoppedOnPurpose}, nil
	}
	need, refused := a.needSupervision()
	if refused != nil {
		return *refused, nil
	}
	before := a.ctx.LockOf(RoleAgent)
	var beforePID int64
	if before.State == LockHeld {
		beforePID = before.Info.PID
	}
	// The supervisor carries it out (chats in session hosts keep running through it).
	if _, err := state.RequestRestart(a.ctx.Home); err != nil {
		return Result{}, err
	}
	if need == "repair" {
		r, err := a.RepairSupervision()
		if err != nil {
			return Result{}, err
		}
		if r.Outcome != Done {
			return Result{r.Outcome, "restart requested, but: " + r.Detail}, nil
		}
	}
	pid, ok := waitFor(a, a.ctx.Waits.EffectMs, func() (int64, bool) {
		l := a.ctx.LockOf(RoleAgent)
		return l.Info.PID, l.State == LockHeld && l.Info.PID != beforePID
	})
	if ok {
		if beforePID != 0 {
			return Result{Done, "restarted: agent PID " + strconv.FormatInt(beforePID, 10) + " → " + strconv.FormatInt(pid, 10)}, nil
		}
		return Result{Done, "restarted: agent started, PID " + strconv.FormatInt(pid, 10)}, nil
	}
	agent, sup := a.ctx.LockOf(RoleAgent), a.ctx.LockOf(RoleSupervisor)
	same := ""
	if beforePID != 0 && agent.State == LockHeld && agent.Info.PID == beforePID {
		same = " (the same process)"
	}
	return Result{Failed, "restart requested; after " + secs(a.ctx.Waits.EffectMs) + " s the agent is " + lockText(agent) + same +
		", the supervisor " + lockText(sup)}, nil
}

func (a *Actions) start() (Result, error) {
	if g := a.gone(); g != "" {
		return Result{RefusedResult, g}, nil
	}
	agent := a.ctx.LockOf(RoleAgent)
	if st, _ := desiredOf(a.ctx.Home); agent.State == LockHeld && st == "running" {
		return Result{Done, "already running (PID " + strconv.FormatInt(agent.Info.PID, 10) + ")"}, nil
	}
	need, refused := a.needSupervision()
	if refused != nil {
		return *refused, nil
	}
	// A user start (from the app): overrides an earlier user stop, as `pocket-agent start` does.
	if _, err := state.SetDesiredRunning(a.ctx.Home, "start"); err != nil {
		return Result{}, err
	}
	if need == "repair" {
		r, err := a.RepairSupervision()
		if err != nil {
			return Result{}, err
		}
		if r.Outcome != Done {
			return Result{r.Outcome, "start recorded, but: " + r.Detail}, nil
		}
	}
	pid, ok := waitFor(a, a.ctx.Waits.EffectMs, func() (int64, bool) {
		l := a.ctx.LockOf(RoleAgent)
		return l.Info.PID, l.State == LockHeld
	})
	if ok {
		return Result{Done, "started (PID " + strconv.FormatInt(pid, 10) + ")"}, nil
	}
	sup := a.ctx.LockOf(RoleSupervisor)
	return Result{Failed, "start recorded; the agent has not started within " + secs(a.ctx.Waits.EffectMs) +
		" s (supervisor " + lockText(sup) + ")"}, nil
}

// stopAgent: stop (only the runtime stops; chats in session hosts keep running) or stop-all
// (the chats end too).
func (a *Actions) stopAgent(all bool) (Result, error) {
	st, _ := desiredOf(a.ctx.Home)
	if g := a.gone(); g != "" {
		return Result{RefusedResult, g}, nil
	}
	// A user stop (from the app): it stays stopped, through sign-ins, until started again.
	if _, err := state.SetDesiredStopped(a.ctx.Home, "user_stop", !all); err != nil {
		return Result{}, err
	}
	if a.ctx.LockOf(RoleAgent).State == LockFree {
		if st == "stopped" {
			return Result{Done, "already stopped"}, nil
		}
		return Result{Done, "stopped (it was not running)"}, nil
	}
	// Asked to shut down cleanly through its own local endpoint. Never killed.
	asked := a.ctx.AskAgentToStop(!all)
	_, freed := waitFor(a, a.ctx.Waits.EffectMs, func() (bool, bool) {
		return true, a.ctx.LockOf(RoleAgent).State == LockFree
	})
	if freed {
		if all {
			return Result{Done, "stopped, and its chats ended; it stays stopped until started again"}, nil
		}
		return Result{Done, "stopped (its chats keep running); it stays stopped until started again"}, nil
	}
	tail := ""
	if !asked {
		tail = " (it did not answer)"
	}
	return Result{Failed, "stop recorded (it will not be started again), but the agent is still running after " +
		secs(a.ctx.Waits.EffectMs) + " s" + tail}, nil
}

var disabledRe = regexp.MustCompile(`(?i)disabled`)

// systemRoot is process.env['SystemRoot'] ?? 'C:\\Windows'.
func systemRoot() string {
	if v, ok := os.LookupEnv("SystemRoot"); ok {
		return v
	}
	return `C:\Windows`
}

// RepairSupervision is repairSupervision(): what the tick does for a missing supervisor task, a
// dead supervisor or a corrupt supervisor script, now: the script restored if needed, the task
// registered from guardian.json, started through Task Scheduler. Never the agent itself.
func (a *Actions) RepairSupervision() (Result, error) {
	home := a.ctx.Home
	cfg := a.ctx.Cfg()
	if cfg == nil {
		return Result{Failed, noConfig}, nil
	}
	if sup := state.ReadIntent(home).Supervision; sup == nil || *sup != "on" {
		d := "no supervision choice is recorded on this PC"
		if sup != nil && *sup == "off" {
			d = "supervision is off on this PC (autostart disabled); turn it on there"
		}
		return Result{RefusedResult, d}, nil
	}
	if !supervisorConfigOK(home) {
		return Result{Failed, "no supervisor.json to start the agent with"}, nil
	}
	task := a.ctx.Platform.Task(cfg.SupervisorTask)
	var did []string
	st := task.Status()
	if st.Installed && disabledRe.MatchString(st.Status) {
		return Result{RefusedResult, "the supervisor task is disabled in Task Scheduler (a choice made on this PC)"}, nil
	}
	// The script: a supervisor we know (the package's or the Guardian's own copy), else restored.
	fromPkg := winpath.Join(names.Packages(cfg.Prefix).PkgDir, "dist", "supervisor.js")
	ours := winpath.Join(names.GuardianSlotDir(home, cfg.Slot), "supervisor.js")
	target := SupervisorScript(home)
	current := sha256File(target)
	if current == "" || (current != sha256File(fromPkg) && current != sha256File(ours)) {
		source := ""
		if exists(fromPkg) {
			source = fromPkg
		} else if exists(ours) {
			source = ours
		}
		if source == "" {
			return Result{Failed, "no good supervisor code to restore"}, nil
		}
		if err := copyAtomic(source, target); err != nil {
			return Result{}, err
		}
		from := "the installed package"
		if source == ours {
			from = "the Guardian's copy"
		}
		did = append(did, "restored the supervisor's code from "+from)
	}
	if !st.Installed {
		// Only an action the runtime itself would write: a tampered guardian.json registers nothing.
		chk := names.CheckTaskAction(cfg.SupervisorAction, TaskTrust(a.ctx.Platform, cfg), systemRoot())
		if !chk.OK {
			return Result{RefusedResult, "the supervisor task in guardian.json is not one the Guardian may register: " + chk.Reason}, nil
		}
		spec := actionOf(cfg.SupervisorAction)
		spec.UserID = cfg.UserID
		if err := task.Install(spec); err != nil {
			return Result{}, err
		}
		did = append(did, `re-registered the "`+cfg.SupervisorTask+`" task`)
	}
	if a.ctx.LockOf(RoleSupervisor).State != LockFree {
		if a.ctx.OnSupervisorRepair != nil {
			a.ctx.OnSupervisorRepair()
		}
		if len(did) == 0 {
			return Result{Done, "supervision is fine: the supervisor is running"}, nil
		}
		return Result{Done, strings.Join(did, "; ")}, nil
	}
	if !task.RunNow() {
		return Result{Failed, strings.Join(append(did, "Task Scheduler did not start the supervisor"), "; ")}, nil
	}
	if a.ctx.OnSupervisorRepair != nil {
		a.ctx.OnSupervisorRepair()
	}
	did = append(did, "started the supervisor through Task Scheduler")
	up, ok := waitFor(a, a.ctx.Waits.SupervisorMs, func() (int64, bool) {
		l := a.ctx.LockOf(RoleSupervisor)
		return l.Info.PID, l.State == LockHeld
	})
	if !ok {
		return Result{Failed, strings.Join(append(did, "the supervisor has not started within "+secs(a.ctx.Waits.SupervisorMs)+" s"), "; ")}, nil
	}
	return Result{Done, strings.Join(did, "; ") + " (PID " + strconv.FormatInt(up, 10) + ")"}, nil
}

type diagnosticsPayload struct {
	DeviceID string `js:"deviceId"`
	ActionID string `js:"actionId"`
	TS       string `js:"ts"`
	Nonce    string `js:"nonce"`
	Bundle   string `js:"bundle"`
}

func (a *Actions) diagnostics(id *Identity, actionID string) Result {
	var lkg *string
	if a.ctx.LastKnownGood != nil {
		lkg = a.ctx.LastKnownGood()
	}
	apiURL := id.APIURL
	bundle, size := BuildDiagnostics(DiagnosticsContext{
		Home: a.ctx.Home, Cfg: a.ctx.Cfg(), APIURL: &apiURL, GuardianVersion: a.ctx.GuardianVersion,
		LastKnownGood: lkg, HTTP: a.ctx.HTTP, Platform: a.ctx.Platform, DiagnosticsSeams: a.ctx.Diagnostics,
	})
	last := ""
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			a.ctx.Sleep(5_000 * int64(attempt))
		}
		// As text: what the API stores and the app shows (the bundle is at most 1 MB as JSON).
		payload := diagnosticsPayload{DeviceID: id.DeviceID, ActionID: actionID, TS: a.signingTime(), Nonce: NewNonce(),
			Bundle: DiagnosticsText(bundle, nil)}
		res, err := a.postRaw(id, DiagnosticsPath(actionID), payload, 60*time.Second)
		if err != nil {
			last = fetchMessage(err)
			continue
		}
		status := res.StatusCode
		if res.ok() {
			res.Close()
			kb := int64(jsRound(float64(size) / 1024))
			cut := int64(0)
			for _, k := range bundle.Truncated.Keys() {
				cut += int64(js.ToNumber(bundle.Truncated.Value(k)))
			}
			extra := ""
			if cut != 0 {
				extra = ", " + strconv.FormatInt(cut, 10) + " old log lines left out"
			}
			return Result{Done, "diagnostics uploaded (" + strconv.FormatInt(kb, 10) + " KB" + extra + ")"}
		}
		if status == 401 {
			a.ctx.onAuth(a.authOutcome(res, id, payload.Nonce))
		}
		res.Close()
		last = "the API answered " + strconv.Itoa(status)
		if status == 413 || status == 400 || status == 404 || status == 409 {
			break
		}
	}
	return Result{Failed, js.Slice16("could not upload diagnostics: "+last, 0, 300)}
}

// AskAgentToStop is askAgentToStop(home, keepChats): POST /shutdown on the running agent's local
// endpoint (127.0.0.1 and the per-run token from ingest.json), 30 s. True on a 2xx answer.
func AskAgentToStop(home string, keepChats bool) bool {
	v, err := readJSONFile(winpath.Join(home, "ingest.json"))
	if err != nil {
		return false
	}
	port, token := prop(v, "port"), prop(v, "token")
	u := "http://127.0.0.1:" + js.ToString(port) + "/shutdown"
	body := js.MustStringify(js.NewObject().Set("keepChats", keepChats))
	res, err := fetch(&http.Client{Transport: &http.Transport{DisableKeepAlives: true}}, http.MethodPost, u, map[string]string{
		"accept": "application/json", "x-pocket-agent-token": js.ToString(token), "content-type": "application/json",
	}, []byte(body), 30*time.Second)
	if err != nil {
		return false
	}
	defer res.Close()
	return res.StatusCode >= 200 && res.StatusCode < 300
}
