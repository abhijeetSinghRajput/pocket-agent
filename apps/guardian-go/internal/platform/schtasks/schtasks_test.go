package schtasks

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// Vectors from scheduled-task.ts quoteArg (Node), as JSON [input, output] pairs.
const quoteVectors = `[["","\"\""],["a","a"],["a b","\"a b\""],["a\"b","\"a\\\"b\""],["a\\","a\\"],["a b\\","\"a b\\\\\""],["a\\\"b","\"a\\\\\\\"b\""],["x\\\\\"y z","\"x\\\\\\\\\\\"y z\""],["\t","\"\t\""],["C:\\Program Files\\x\\","\"C:\\Program Files\\x\\\\\""],["\"","\"\\\"\""],["v\u000bt","\"v\u000bt\""]]`

func TestQuoteArgMatchesNode(t *testing.T) {
	var pairs [][2]string
	if err := json.Unmarshal([]byte(quoteVectors), &pairs); err != nil {
		t.Fatal(err)
	}
	for _, p := range pairs {
		if got := QuoteArg(p[0]); got != p[1] {
			t.Errorf("QuoteArg(%q) = %q, want %q", p[0], got, p[1])
		}
	}
}

func TestXMLShape(t *testing.T) {
	x := XML(Spec{UserID: `PC\me`, Command: `C:\a&b.exe`, Args: []string{"--home", `C:\x y\`}}, time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))
	for _, want := range []string{
		`<?xml version="1.0" encoding="UTF-16"?>` + "\n",
		"<Description>" + DefaultDescription + "</Description>",
		`<UserId>PC\me</UserId>`,
		"<StartBoundary>2026-01-01T00:00:00</StartBoundary>",
		`<Command>C:\a&amp;b.exe</Command>`,
		`<Arguments>--home &quot;C:\x y\\&quot;</Arguments>` + "\n    </Exec>",
		"<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
		"<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
	} {
		if !strings.Contains(x, want) {
			t.Errorf("XML lacks %q", want)
		}
	}
	if strings.Contains(x, "WorkingDirectory") {
		t.Error("no WorkingDirectory expected")
	}
	b := UTF16File("A")
	if len(b) != 4 || b[0] != 0xff || b[1] != 0xfe || b[2] != 'A' || b[3] != 0 {
		t.Errorf("UTF16File = %v", b)
	}
}

const queryXML = `<?xml version="1.0" encoding="UTF-16"?>
<Task><Actions Context="Author"><Exec><Command>C:\Windows\System32\conhost.exe</Command><Arguments>--headless "C:\a b\node.exe" x &amp;amp; &lt;y&gt;</Arguments></Exec></Actions></Task>`

func fake(status string, code int) (Runner, *[][]string) {
	var calls [][]string
	return func(cmd string, args ...string) Result {
		calls = append(calls, append([]string{cmd}, args...))
		if code != 0 {
			return Result{Code: code, Stderr: "ERROR: The system cannot find the file specified.\r\n"}
		}
		if len(args) > 4 && args[3] == "/FO" {
			return Result{Stdout: `"\Pocket Agent","N/A","` + status + `"` + "\r\n"}
		}
		if len(args) > 3 && args[3] == "/XML" {
			return Result{Stdout: queryXML}
		}
		return Result{}
	}, &calls
}

func TestStatusParsing(t *testing.T) {
	run, calls := fake("Disabled", 0)
	s := (&Task{Name: "Pocket Agent", Run: run}).Status()
	if !s.Installed || s.Status != "Disabled" || !s.Disabled() {
		t.Fatalf("status = %+v", s)
	}
	if want := `C:\Windows\System32\conhost.exe --headless "C:\a b\node.exe" x &amp; <y>`; s.Command != want {
		t.Errorf("command = %q, want %q", s.Command, want)
	}
	if len(*calls) != 2 || (*calls)[0][0] != "schtasks.exe" {
		t.Errorf("calls = %v", *calls)
	}
	run, _ = fake("Ready", 0)
	if s := (&Task{Name: "x", Run: run}).Status(); s.Disabled() || s.Status != "Ready" {
		t.Errorf("ready = %+v", s)
	}
}

func TestMissingTask(t *testing.T) {
	run, calls := fake("", 1)
	task := &Task{Name: "x", Run: run}
	if s := task.Status(); s.Installed {
		t.Errorf("status = %+v", s)
	}
	if ok, err := task.Remove(); ok || err != nil {
		t.Errorf("remove = %v %v", ok, err)
	}
	if len(*calls) != 2 {
		t.Errorf("remove of a missing task must only query: %v", *calls)
	}
	err := task.Install(Spec{UserID: "u", Command: "c"})
	if err == nil || err.Error() != "Task Scheduler refused the task: ERROR: The system cannot find the file specified." {
		t.Errorf("install error = %v", err)
	}
}

func TestCurrentUserID(t *testing.T) {
	env := map[string]string{"USERNAME": "me", "USERDOMAIN": "PC"}
	if got := CurrentUserID(func(k string) string { return env[k] }, "fallback"); got != `PC\me` {
		t.Errorf("got %q", got)
	}
	if got := CurrentUserID(func(string) string { return "" }, "fallback"); got != "fallback" {
		t.Errorf("got %q", got)
	}
}
