// Command probe exposes the platform packages on the command line, so interop.test.ts can drive
// them against the Node modules. A test tool only; never shipped.
package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/disk"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/dpapi"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/httpcap"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/pipelock"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/proc"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/schtasks"
)

func die(code int, f string, a ...any) {
	fmt.Fprintf(os.Stderr, f+"\n", a...)
	os.Exit(code)
}

func out(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func stdin() string {
	b, err := io.ReadAll(os.Stdin)
	if err != nil {
		die(1, "stdin: %v", err)
	}
	return string(b)
}

func spec() schtasks.Spec {
	var s struct {
		UserID           string   `json:"userId"`
		Command          string   `json:"command"`
		Args             []string `json:"args"`
		Description      string   `json:"description"`
		WorkingDirectory string   `json:"workingDirectory"`
	}
	if err := json.Unmarshal([]byte(stdin()), &s); err != nil {
		die(1, "spec: %v", err)
	}
	return schtasks.Spec{UserID: s.UserID, Command: s.Command, Args: s.Args, Description: s.Description, WorkingDirectory: s.WorkingDirectory}
}

func status(s pipelock.Status) map[string]any {
	m := map[string]any{"state": s.State.String()}
	if s.State == pipelock.Held {
		m["info"] = map[string]any{"role": s.Info.Role, "pid": s.Info.Pid, "version": s.Info.Version, "since": s.Info.Since}
	}
	return m
}

func main() {
	if len(os.Args) < 2 {
		die(1, "usage: probe <command> ...")
	}
	a := os.Args[2:]
	switch os.Args[1] {
	case "dpapi-protect": // <entropy>, plain text on stdin
		s, err := dpapi.ProtectText(stdin(), a[0])
		if err != nil {
			die(2, "%v", err)
		}
		fmt.Print(s)
	case "dpapi-unprotect": // <entropy>, blob on stdin
		s, err := dpapi.UnprotectText(stdin(), a[0])
		if err != nil {
			die(2, "%v", err)
		}
		fmt.Print(s)
	case "key-ensure": // <home>
		pub, err := dpapi.EnsureGuardianKey(a[0])
		if err != nil {
			die(2, "%v", err)
		}
		fmt.Print(pub)
	case "key-sign": // <home> <file>: signs the file's bytes with key.dpapi
		t0 := time.Now()
		k, err := dpapi.LoadGuardianKey(a[0])
		if err != nil {
			die(2, "%v", err)
		}
		ms := float64(time.Since(t0).Microseconds()) / 1000
		msg, err := os.ReadFile(a[1])
		if err != nil {
			die(1, "%v", err)
		}
		out(map[string]any{
			"signature":   base64.StdEncoding.EncodeToString(ed25519.Sign(k, msg)),
			"publicKey":   dpapi.PublicKeyText(k.Public().(ed25519.PublicKey)),
			"unprotectMs": ms,
		})
	case "secret-load": // <home>
		s, err := dpapi.LoadDeviceSecret(a[0])
		if err != nil {
			die(2, "%v", err)
		}
		fmt.Print(s)
	case "secret-save": // <home>, secret on stdin
		if err := dpapi.SaveDeviceSecret(a[0], stdin()); err != nil {
			die(2, "%v", err)
		}
	case "lock-hold": // <pipe> <role> <version> <seconds>: prints "ready" once held; exit 3 if held elsewhere
		l, st, err := pipelock.AcquireAt(a[0], a[1], a[2])
		if err != nil {
			die(1, "%v", err)
		}
		if l == nil {
			out(status(st))
			os.Exit(3)
		}
		fmt.Println("ready")
		secs, _ := strconv.Atoi(a[3])
		time.Sleep(time.Duration(secs) * time.Second)
		l.Release()
	case "lock-query": // <pipe> <timeoutMs>
		ms, _ := strconv.Atoi(a[1])
		out(status(pipelock.QueryAt(a[0], time.Duration(ms)*time.Millisecond)))
	case "pipe-held": // <pipe> <timeoutMs>
		ms, _ := strconv.Atoi(a[1])
		out(pipelock.HeldAt(a[0], time.Duration(ms)*time.Millisecond))
	case "disk": // <path>
		sp, err := disk.Stat(a[0])
		if err != nil {
			die(2, "%v", err)
		}
		out(map[string]any{"bsize": sp.BlockSize, "blocks": sp.Blocks, "bavail": sp.BlocksAvail, "freeMb": sp.FreeMB(), "totalMb": sp.TotalMB()})
	case "task-xml": // spec on stdin; <startMs> optional
		start := schtasks.DefaultStart()
		if len(a) > 0 {
			ms, _ := strconv.ParseInt(a[0], 10, 64)
			start = time.UnixMilli(ms)
		}
		fmt.Print(schtasks.XML(spec(), start))
	case "quote-args": // args...
		q := make([]string, len(a))
		for i, s := range a {
			q[i] = schtasks.QuoteArg(s)
		}
		out(q)
	case "task-install": // <name>, spec on stdin
		if err := schtasks.New(a[0]).Install(spec()); err != nil {
			die(2, "%v", err)
		}
	case "task-status": // <name>
		s := schtasks.New(a[0]).Status()
		m := map[string]any{"installed": s.Installed, "disabled": s.Disabled()}
		if s.Installed {
			m["command"] = s.Command
			if s.Status != "" {
				m["status"] = s.Status
			}
		}
		out(m)
	case "task-run": // <name>
		out(schtasks.New(a[0]).RunNow())
	case "task-end": // <name>
		schtasks.New(a[0]).End()
	case "task-remove": // <name>
		ok, err := schtasks.New(a[0]).Remove()
		if err != nil {
			die(2, "%v", err)
		}
		out(ok)
	case "proc-table":
		t0 := time.Now()
		rows := proc.Table()
		ms := float64(time.Since(t0).Microseconds()) / 1000
		list := make([]map[string]any, len(rows))
		for i, r := range rows {
			list[i] = map[string]any{"pid": r.Pid, "ppid": r.Ppid, "cmd": r.Cmd}
		}
		out(map[string]any{"ms": ms, "rows": list})
	case "alive": // <pid>
		pid, _ := strconv.Atoi(a[0])
		out(proc.Alive(pid))
	case "http-capped": // <url> <max>: {ok, body (base64)} | {error}
		max, _ := strconv.ParseInt(a[1], 10, 64)
		res, err := http.Get(a[0])
		if err != nil {
			out(map[string]any{"error": err.Error()})
			return
		}
		b, ok, err := httpcap.ReadBodyCapped(res, max)
		if err != nil {
			out(map[string]any{"error": err.Error()})
			return
		}
		m := map[string]any{"ok": ok}
		if ok {
			m["body"] = base64.StdEncoding.EncodeToString(b)
		}
		out(m)
	case "http-json": // <url> <max>: {ok, value}
		max, _ := strconv.ParseInt(a[1], 10, 64)
		res, err := http.Get(a[0])
		if err != nil {
			out(map[string]any{"ok": false})
			return
		}
		v, ok := httpcap.ReadJSONCapped(res, max)
		out(map[string]any{"ok": ok, "value": v})
	default:
		if !posixCommand(os.Args[1], a) {
			die(1, "unknown command %q", os.Args[1])
		}
	}
}
