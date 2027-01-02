package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/dpapi"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/keeper"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/keystore"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/pipelock"
)

func keeperSpec() keeper.Spec {
	var s struct {
		Command          string            `json:"command"`
		Args             []string          `json:"args"`
		Env              map[string]string `json:"env"`
		Description      string            `json:"description"`
		WorkingDirectory string            `json:"workingDirectory"`
		LogFile          string            `json:"logFile"`
	}
	if err := json.Unmarshal([]byte(stdin()), &s); err != nil {
		die(1, "keeper spec: %v", err)
	}
	return keeper.Spec{Command: s.Command, Args: s.Args, Env: s.Env, Description: s.Description, WorkingDirectory: s.WorkingDirectory, LogFile: s.LogFile}
}

// keeperFor: <backend> <name>. systemd units go to the user's unit folder; linger is never asked
// for (the test must not change the user's login settings).
func keeperFor(b, name string) keeper.Keeper {
	switch keeper.Backend(b) {
	case keeper.Systemd:
		s := keeper.NewSystemd(name, nil, "", "")
		s.Linger = false
		return s
	case keeper.Cron:
		return keeper.NewCron(name, nil, nil)
	case keeper.Launchd:
		return keeper.NewLaunchd(name, nil, "", -1)
	}
	die(1, "backend %q", b)
	return nil
}

func keeperStatus(s keeper.Status) map[string]any {
	m := map[string]any{"installed": s.Installed}
	if !s.Installed {
		return m
	}
	m["status"] = s.Status
	if s.Disabled {
		m["disabled"] = true
	}
	if s.Command != "" {
		m["command"] = s.Command
	}
	if s.Pid > 0 {
		m["pid"] = s.Pid
	}
	return m
}

func posixCommand(cmd string, a []string) bool {
	switch cmd {
	case "lock-hold-home": // <home> <address> <role> <version> <seconds>: Acquire with the home's fresh rule
		l, st, err := pipelock.Acquire(a[0], a[2], a[3], func(string, string) string { return a[1] })
		if err != nil {
			die(1, "%v", err)
		}
		if l == nil {
			out(status(st))
			os.Exit(3)
		}
		fmt.Println("ready")
		var secs int
		fmt.Sscan(a[4], &secs)
		sleepSeconds(secs)
		l.Release()
	case "runtime-dir": // <base>
		d, err := pipelock.PrivateRuntimeDir(a[0])
		out(map[string]any{"dir": d, "ok": err == nil})
	case "on-drvfs": // <home>
		out(pipelock.OnDrvFs(a[0]))
	case "keeper-name": // <backend> <role> <home> <defaultHome>
		fmt.Print(keeper.Name(keeper.Backend(a[0]), keeper.Role(a[1]), a[2], a[3]))
	case "keeper-render": // <backend> <name>, spec on stdin
		t, err := keeperFor(a[0], a[1]).Render(keeperSpec())
		if err != nil {
			die(2, "%v", err)
		}
		fmt.Print(t)
	case "keeper-install": // <backend> <name> [explicit]
		notes, err := keeperFor(a[0], a[1]).Install(keeperSpec(), len(a) > 2 && a[2] == "explicit")
		if err != nil {
			die(2, "%v", err)
		}
		out(notes)
	case "keeper-current": // <backend> <name>, spec on stdin
		out(keeperFor(a[0], a[1]).IsCurrent(keeperSpec()))
	case "keeper-status":
		out(keeperStatus(keeperFor(a[0], a[1]).Status()))
	case "keeper-run":
		out(keeperFor(a[0], a[1]).RunNow())
	case "keeper-end":
		keeperFor(a[0], a[1]).End()
	case "keeper-remove":
		ok, err := keeperFor(a[0], a[1]).Remove()
		if err != nil {
			die(2, "%v", err)
		}
		out(ok)
	case "store-save": // <backend> <home>, secret on stdin
		s, err := keystore.DeviceStore(keystore.Backend(a[0]), a[1], nil)
		if err == nil {
			err = s.Save(stdin())
		}
		if err != nil {
			die(2, "%v", err)
		}
	case "store-load": // <backend> <home>
		s, _ := keystore.DeviceStore(keystore.Backend(a[0]), a[1], nil)
		v, err := s.Load()
		out(map[string]any{"value": v, "found": err == nil, "exists": s.Exists()})
	case "gkey-ensure": // <home> <backend>
		pub, err := keystore.EnsureGuardianKey(a[0], keystore.Backend(a[1]), nil)
		if err != nil {
			die(2, "%v", err)
		}
		fmt.Print(pub)
	case "gkey-sign": // <home> <file>
		k, err := keystore.LoadGuardianKey(a[0], nil)
		if err != nil {
			die(2, "%v", err)
		}
		msg, err := os.ReadFile(a[1])
		if err != nil {
			die(1, "%v", err)
		}
		out(map[string]any{
			"signature": base64.StdEncoding.EncodeToString(ed25519.Sign(k, msg)),
			"publicKey": dpapi.PublicKeyText(k.Public().(ed25519.PublicKey)),
			"backend":   keystore.GuardianKeyBackend(a[0]),
		})
	default:
		return false
	}
	return true
}

func sleepSeconds(n int) { time.Sleep(time.Duration(n) * time.Second) }
