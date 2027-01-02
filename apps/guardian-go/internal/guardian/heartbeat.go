package guardian

import (
	"crypto/ed25519"
	"fmt"
	"os"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/brain"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// Read-only health to the API (G1b), with the Guardian's own key, and remote actions (G2/G3).
// Never awaited by recovery: no network, a slow API or a refusal changes nothing in what the
// Guardian does locally.

// resetKeys is resetKeys(why): a new key pair is made and registered by the runtime.
func (g *Guardian) resetKeys(why string) {
	ResetKey(g.home)
	g.mu.Lock()
	g.key = nil
	g.mu.Unlock()
	g.Log("warn", "guardian key reset ("+why+"): the runtime will make and register a new one")
	g.Event("guardian-key-reset", js.NewObject().Set("why", why))
}

// loadKey is loadKey(): the key, or nil; a key file that is there but can't be read is reset.
func (g *Guardian) loadKey() ed25519.PrivateKey {
	k := LoadKey(g.home, g.p.DPAPIUnprotect)
	if k == nil && exists(KeyFile(g.home)) {
		g.resetKeys("key.dpapi is unreadable")
	}
	return k
}

// currentKey is `key ??= await loadKey()`.
func (g *Guardian) currentKey() ed25519.PrivateKey {
	g.mu.Lock()
	k := g.key
	g.mu.Unlock()
	if k != nil {
		return k
	}
	k = g.loadKey()
	g.mu.Lock()
	g.key = k
	g.mu.Unlock()
	return k
}

// replayed is replayed(r): many 409s in a row reset the key.
func (g *Guardian) replayed(r bool) {
	g.mu.Lock()
	reset := g.muted.Observe(r)
	g.mu.Unlock()
	if reset {
		g.resetKeys("the API keeps refusing this key as replayed")
	}
}

// observeAuth is latch.observe(o, Date.now()) and, when confirmed, revoked(verdict).
func (g *Guardian) observeAuth(o string) bool {
	g.mu.Lock()
	verdict := g.latch.Observe(o, g.now())
	g.mu.Unlock()
	if verdict != "" {
		g.revoked(verdict)
		return true
	}
	return false
}

// revoked is revoked(what): confirmed, the PC was removed from the account ("device") or its
// Guardian turned off in the app ("guardian"). Done here even when the runtime can't run.
func (g *Guardian) revoked(what string) {
	if what == "device" {
		// As the runtime does on revocation: credentials are dead, nothing starts it again.
		for _, f := range []string{"credentials.dpapi", "credentials"} {
			_ = os.Remove(winpath.Join(g.home, f))
		}
		file := winpath.Join(g.home, "config.json")
		if v, err := readJSONFile(file); err == nil {
			if c, ok := v.(*js.Object); ok {
				_ = writeJSON(file, c.Clone().Set("revokedAt", js.ISOString(g.now())))
			}
		}
		_, _ = state.SetDesiredStopped(g.home, "revoked", false)
		g.Log("warn", "this PC was removed from its account: credentials removed, nothing will start Pocket Agent again")
		g.Event("device-revoked", nil)
	} else {
		_, _ = state.SetIntent(g.home, [2]string{"guardian", "off"})
		g.Log("warn", "the Guardian was turned off in the app: turning itself off (only the app can allow it again)")
		g.Event("guardian-revoked", nil)
	}
	for _, f := range []string{KeyFile(g.home), PublicKeyFile(g.home), RegisteredFile(g.home)} {
		_ = os.Remove(f)
	}
	_, _ = g.p.Task(g.config().GuardianTask).Remove()
	g.remember()
	g.exit(0)
}

// exit is the end of the process (process.exit): the lock released, the actions stopped.
func (g *Guardian) exit(code int) {
	g.beatMu.Lock()
	g.exited = true
	g.beatMu.Unlock()
	if g.actions != nil {
		g.actions.Stop()
	}
	if g.lock != nil {
		g.lock.Release()
	}
	g.exitFn(code)
}

// Exited reports whether the Guardian ended itself (tests).
func (g *Guardian) Exited() bool {
	g.beatMu.Lock()
	defer g.beatMu.Unlock()
	return g.exited
}

func (g *Guardian) apiURL(p pairing) string {
	if e, ok := g.config().Endpoint(); ok {
		return e
	}
	return p.apiURL
}

// Beat is beat(h): sends the health when due (a minute, or at once when the condition changed).
func (g *Guardian) Beat(h *Health) {
	g.beatMu.Lock()
	if g.beating || g.exited || (g.now() < g.nextBeat && h.Condition == g.lastCondition) {
		g.beatMu.Unlock()
		return
	}
	g.beating = true
	g.beatMu.Unlock()
	defer func() {
		if p := recover(); p != nil {
			g.setNextBeat(g.now() + HeartbeatMs)
			g.Log("warn", "health report failed: "+fmt.Sprint(p))
		}
		g.beatMu.Lock()
		g.beating = false
		g.beatMu.Unlock()
	}()
	if !KeyRegistered(g.home) {
		g.setNextBeat(g.now() + HeartbeatMs)
		return
	}
	key := g.currentKey()
	conf := readPairing(g.home)
	url := g.apiURL(conf)
	if key == nil || conf.deviceID == "" || url == "" {
		g.setNextBeat(g.now() + 10*HeartbeatMs)
		return
	}
	body, err := SignHeartbeat(key, conf.deviceID, h, time.UnixMilli(g.now()))
	if err != nil {
		g.setNextBeat(g.now() + HeartbeatMs)
		g.Log("warn", "health report failed: "+err.Error())
		return
	}
	r := SendHeartbeat(g.http, url, body, ActionKeys(g.home, func(m string) { g.Log("warn", m) }))
	g.beatMu.Lock()
	g.lastCondition = h.Condition
	g.beatMu.Unlock()
	g.replayed(r == Replayed)
	if g.observeAuth(r) {
		return
	}
	// Sent or offline: the normal pace. A first revocation answer: asked again a minute later to
	// be sure. Unknown key: reload it later (it may have been made again and registered).
	switch r {
	case Revoked, GuardianRevoked:
		g.setNextBeat(g.now() + 70_000)
	case Sent, Offline, Replayed:
		g.setNextBeat(g.now() + HeartbeatMs)
	default:
		g.setNextBeat(g.now() + 10*HeartbeatMs)
	}
	if r == NotRegistered {
		// The API doesn't know this key (removed, or never accepted): the runtime registers it again.
		g.mu.Lock()
		g.key = nil
		g.mu.Unlock()
		_ = os.Remove(RegisteredFile(g.home))
	}
	g.beatMu.Lock()
	last := g.lastOutcome
	g.lastOutcome = r
	g.beatMu.Unlock()
	if r != last {
		level := "warn"
		if r == Sent {
			level = "info"
		}
		g.Log(level, "health report: "+r)
	}
}

func (g *Guardian) setNextBeat(at int64) {
	g.beatMu.Lock()
	g.nextBeat = at
	g.beatMu.Unlock()
}

// identity is the actions' identity(): only with the key registered, the PC paired (not
// revoked, credentials there) and an API to reach.
func (g *Guardian) identity() *Identity {
	if !KeyRegistered(g.home) {
		return nil
	}
	conf := readPairing(g.home)
	url := g.apiURL(conf)
	if conf.deviceID == "" || url == "" || conf.revoked || !exists(credentialsFile(g.home)) {
		return nil
	}
	if k := g.currentKey(); k != nil {
		return &Identity{APIURL: url, DeviceID: conf.deviceID, Key: k}
	}
	return nil
}

// freshHealth is freshHealth(): a health as the tick builds it.
func (g *Guardian) freshHealth() (*Health, error) {
	s := g.snapshot()
	g.mu.Lock()
	d := brain.Decide(brain.Observe(g.mem, s, g.timing.timing), s, g.timing.timing)
	g.mu.Unlock()
	return g.health(s, d.Condition, d.Note, g.liveHostCount()), nil
}

// newActions is the GuardianActions of main.ts: their own loop, never awaited by recovery or
// heartbeats; they act only when the owner turned them on here.
func (g *Guardian) newActions(o Options) (*Actions, error) {
	cfg := g.config()
	ctx := ActionContext{
		Home: g.home, GuardianVersion: Version,
		Cfg: func() *Config {
			if c := ReadConfig(g.home); c != nil {
				return c
			}
			return g.config()
		},
		Identity: g.identity,
		Log:      g.Log,
		Event:    g.Event,
		// The same latch as heartbeats: only a confirmed revocation, acted on in one place.
		OnAuth:      func(o string) { g.observeAuth(o) },
		FreshHealth: g.freshHealth,
		HeartbeatNow: func() {
			g.beatMu.Lock()
			g.nextBeat = 0
			h := g.lastHealth
			g.beatMu.Unlock()
			if h != nil {
				go g.Beat(h)
			}
		},
		OnSupervisorRepair: func() {
			g.mu.Lock()
			g.mem.LastTaskRun, g.mem.LastTaskRegister = ptr(g.now()), ptr(g.now())
			g.mu.Unlock()
		},
		LastKnownGood: func() *string {
			g.mu.Lock()
			defer g.mu.Unlock()
			if g.mem.LKG == nil {
				return nil
			}
			return ptr(g.mem.LKG.Version)
		},
		OnReplayed: g.replayed,
		// Repairs (G3): the verified last known good backup, and the memory after a changed install.
		RollbackTarget: func() *RollbackTarget {
			s := g.snapshot()
			g.mu.Lock()
			b := brain.VerifiedBackup(s, g.mem)
			g.mu.Unlock()
			if b == nil || b.Version == nil || *b.Version == "" || b.Fingerprint == nil || *b.Fingerprint == "" {
				return nil
			}
			return &RollbackTarget{Dir: b.Dir, Version: *b.Version, Fingerprint: *b.Fingerprint}
		},
		OnRollback: func(from *string, _ string) {
			g.mu.Lock()
			g.mem.LastRollbackAt = ptr(g.now())
			g.addBadLocked(from)
			g.mu.Unlock()
			g.installChanged()
		},
		OnInstallChanged: g.installChanged,
		NpmRegistry:      cfg.NpmRegistry,
		Platform:         g.p,
		HTTP:             g.http,
	}
	if o.Actions != nil {
		o.Actions(&ctx)
	}
	return NewActions(ctx)
}
