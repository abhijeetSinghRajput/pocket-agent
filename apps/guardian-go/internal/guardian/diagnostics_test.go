package guardian

// Scenarios of apps/local-agent/test/guardian-diagnostics.test.ts.

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

const mark = "FORBIDDEN-CONTENT-MARKER"

func diagHome(t *testing.T) string {
	h := t.TempDir()
	w := func(rel, text string) { writeFile(t, filepath.Join(h, filepath.FromSlash(rel)), text) }
	var lines []string
	for i := 0; i < 800; i++ {
		lines = append(lines, fmt.Sprintf("line %d", i))
	}
	w("agent.log", strings.Join(lines, "\n")+"\n")
	w("supervisor.log", "supervisor started\n")
	w("guardian/guardian.log", "guardian started\n")
	w("deploy.log", "deployed\n")
	w("hosts/chat-1.log", "host started\n")
	w("desired-state.json", `{"state":"running"}`)
	w("intent.json", `{"supervision":"on"}`)
	w("supervisor.json", `{"version":"1","nodePath":"node","cliPath":"cli.js","env":{"PATH":"C:\\x","GH_TOKEN":"`+mark+`"}}`)
	w("guardian/guardian.json", `{"schema":1}`)
	w("guardian/state/memory.json", `{"starts":[]}`)
	w("guardian/state/health.json", `{"condition":"ok"}`)
	for _, rel := range []string{"credentials.dpapi", "credentials", "guardian/state/key.dpapi", "config.json",
		"hosts/chat-1.json", "hosts/chat-1.env.json", "hosts/chat-1.launch", "hosts/chat-1.spool.jsonl",
		"vault/secrets.json", "integrations/tokens.dpapi", "attachments/photo.txt", "sessions/transcript.jsonl",
		"env.json", "ingest.json"} {
		w(rel, mark)
	}
	return h
}

func TestDiagnosticsHoldsOnlyTheAllowedFiles(t *testing.T) {
	h := diagHome(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) }))
	defer srv.Close()
	api := srv.URL
	b, size := BuildDiagnostics(DiagnosticsContext{
		Home: h, APIURL: &api, GuardianVersion: "1.1.0", HTTP: http.DefaultClient, Platform: newFakePlatform(),
		DiagnosticsSeams: DiagnosticsSeams{
			ProcessTable: func() []ProcRow {
				return []ProcRow{
					{PID: 10, PPID: 1, Cmd: `"node.exe" "` + h + `\npm\cli.js" start --token ` + mark},
					{PID: 11, PPID: 10, Cmd: `node.exe ` + h + `\supervisor\supervisor.js`},
					{PID: 12, PPID: 1, Cmd: "notepad.exe"},
				}
			},
			DNSLookup: func(string) error { return nil }, UserNames: []string{"tester"},
		},
	})
	text := js.MustStringify(b)
	if strings.Contains(text, mark) {
		t.Fatal("a forbidden file is in the bundle")
	}
	logs := b.Logs.Keys()
	sort.Strings(logs)
	if strings.Join(logs, ",") != "agent.log,deploy.log,guardian/guardian.log,hosts/chat-1.log,supervisor.log" {
		t.Fatal(logs)
	}
	agent := b.Logs.Value("agent.log").([]any)
	if len(agent) != 500 || agent[499] != "line 799" {
		t.Fatal(len(agent))
	}
	if b.State.Has("config.json") || !strings.Contains(asStr(b.State.Value("supervisor.json")), "GH_TOKEN") {
		t.Fatal(b.State.Keys())
	}
	if js.MustStringify(b.Processes) != `[{"pid":10,"ppid":1,"name":"agent"},{"pid":11,"ppid":10,"name":"supervisor"}]` {
		t.Fatal(js.MustStringify(b.Processes))
	}
	if !b.Network.DNS.OK || !b.Network.HTTPS.OK || *b.Network.HTTPS.Status != 200 || size > DiagnosticsMaxBytes {
		t.Fatal(js.MustStringify(b.Network))
	}
	if strings.Join(b.Versions.Keys(), ",") != "guardian,installed,guardianInstalledWith,lastKnownGood,node,os" ||
		!regexp.MustCompile(`^win32 10\.0\.26300 (x64|arm64|ia32)$`).MatchString(asStr(b.Versions.Value("os"))) {
		t.Fatal(js.MustStringify(b.Versions))
	}
	bv, _ := js.ToValue(b)
	if strings.Join(bv.(*js.Object).Keys(), ",") != "schema,generatedAt,versions,state,logs,processes,disk,network,truncated" {
		t.Fatal("bundle shape")
	}
}

func TestDiagnosticsIsRedacted(t *testing.T) {
	h := diagHome(t)
	var raw [32]byte
	_, _ = rand.Read(raw[:])
	secret := base64.RawURLEncoding.EncodeToString(raw[:])
	writeFile(t, filepath.Join(h, "agent.log"), "auth PocketAgent-Device 0190c1a0-0000-7000-8000-000000000001:"+secret+"\nC:\\Users\\tester\\AppData\nmail a.b@example.com\n")
	b, _ := BuildDiagnostics(DiagnosticsContext{Home: h, GuardianVersion: "1",
		DiagnosticsSeams: DiagnosticsSeams{UserNames: []string{"tester"}, ProcessTable: func() []ProcRow { return nil }}})
	text := js.MustStringify(b)
	for _, s := range []string{secret, "tester", "a.b@example.com"} {
		if strings.Contains(text, s) {
			t.Fatal(s)
		}
	}
	if b.Network != nil {
		t.Fatal("no API: no network checks")
	}
}

func TestDiagnosticsStaysUnder1MB(t *testing.T) {
	h := diagHome(t)
	big := func(tag string) string {
		var l []string
		for i := 0; i < 500; i++ {
			l = append(l, fmt.Sprintf("%s %d %s", tag, i, strings.Repeat("x", 3000)))
		}
		return strings.Join(l, "\n")
	}
	writeFile(t, filepath.Join(h, "agent.log"), big("agent"))
	writeFile(t, filepath.Join(h, "supervisor.log"), big("sup"))
	b, size := BuildDiagnostics(DiagnosticsContext{Home: h, GuardianVersion: "1",
		DiagnosticsSeams: DiagnosticsSeams{ProcessTable: func() []ProcRow { return nil }}})
	if size > DiagnosticsMaxBytes || float64(size) <= DiagnosticsMaxBytes*0.9 || js.ToNumber(b.Truncated.Value("agent.log")) <= 0 {
		t.Fatal(size, js.MustStringify(b.Truncated))
	}
	last := func(k string) string { l := b.Logs.Value(k).([]any); return asStr(l[len(l)-1]) }
	if !strings.HasPrefix(last("agent.log"), "agent 499 ") || !strings.HasPrefix(last("supervisor.log"), "sup 499 ") ||
		js.MustStringify(b.Logs.Value("guardian/guardian.log")) != `["guardian started"]` {
		t.Fatal("the newest lines are not kept")
	}
}

func TestCapBundleWorksOnAnyBundle(t *testing.T) {
	lines := []any{}
	for i := 0; i < 100; i++ {
		lines = append(lines, strings.Repeat("z", 100))
	}
	b := &Bundle{Schema: 1, Versions: js.NewObject(), State: js.NewObject().Set("a", strings.Repeat("y", 5000)),
		Logs: js.NewObject().Set("x", lines), Processes: []ProcessEntry{}, Truncated: js.NewObject()}
	CapBundle(b, 3000)
	if bundleSize(b) > 3000 || js.MustStringify(b.Logs.Value("x")) != "[]" || b.State.Value("a") != nil {
		t.Fatal(js.MustStringify(b))
	}
}

func TestWhatLeavesThePCHasNoUserName(t *testing.T) {
	h := diagHome(t)
	prof := `C:\Users\tester`
	writeFile(t, filepath.Join(h, "guardian", "guardian.json"), js.MustStringify(js.NewObject().Set("schema", 1.0).Set("slot", "a").
		Set("version", "1").Set("home", prof+`\AppData\Roaming\PocketAgent`).Set("nodePath", `C:\Program Files\nodejs\node.exe`).
		Set("prefix", prof+`\AppData\Roaming\npm`).Set("userId", `PC\tester`).Set("supervisorTask", "Pocket Agent").
		Set("guardianTask", "Pocket Agent Guardian").
		Set("guardianAction", js.NewObject().Set("command", "conhost.exe").Set("args", []any{prof + `\x\guardian.js`})).
		Set("supervisorAction", js.NewObject().Set("command", "conhost.exe").Set("args", []any{}))))
	b, _ := BuildDiagnostics(DiagnosticsContext{Home: h, Cfg: ReadConfig(h), GuardianVersion: "1", Platform: newFakePlatform(),
		DiagnosticsSeams: DiagnosticsSeams{UserNames: []string{"tester"}, ProcessTable: func() []ProcRow { return nil }}})
	text := DiagnosticsText(b, []string{"tester"})
	if regexp.MustCompile(`(?i)tester`).MatchString(text) {
		t.Fatal("a user name left the PC")
	}
	if v, err := js.Parse(text); err != nil || v == nil {
		t.Fatal("not a readable bundle")
	}
	if !strings.HasPrefix(text, "{\n \"schema\": 1,") {
		t.Fatal(text[:30])
	}
}

func TestTailLinesAndRoles(t *testing.T) {
	h := t.TempDir()
	writeFile(t, filepath.Join(h, "a.log"), "one\r\ntwo\r\n"+strings.Repeat("é", 4001)+"\n")
	l := TailLines(filepath.Join(h, "a.log"), 500)
	if len(l) != 3 || l[0] != "one" || l[2] != strings.Repeat("é", 4000)+"…" {
		t.Fatal(l)
	}
	for cmd, want := range map[string]string{
		`node C:\g\slot-a\guardian.js --home x`: "guardian", `"C:\Program Files\Git\bin\bash.exe" -c x`: "bash.exe",
		`node host-main.js`: "session-host", `node "C:\npm\cli.js" status`: "pocket-agent command", `C:\x\y.exe`: "y.exe",
	} {
		if got := role(cmd); got != want {
			t.Error(cmd, got)
		}
	}
	if !IsForbidden("hosts/chat-1.env.json") || !IsForbidden(`guardian\state\key.dpapi`) || IsForbidden("agent.log") {
		t.Fatal("forbidden")
	}
}
