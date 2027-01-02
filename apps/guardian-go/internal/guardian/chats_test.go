package guardian

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// The runtime's local endpoint (ingest.json + GET /status), answering what the test sets.
type fakeLocal struct {
	mu     sync.Mutex
	status int
	body   string
	calls  int
}

func newFakeLocal(t *testing.T, home string) *fakeLocal {
	f := &fakeLocal{status: 200, body: `{"chats":{"known":[]}}`}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.calls++
		if r.URL.Path != "/status" || r.Header.Get("x-pocket-agent-token") != "tok" {
			w.WriteHeader(401)
			return
		}
		w.WriteHeader(f.status)
		_, _ = w.Write([]byte(f.body))
	}))
	t.Cleanup(srv.Close)
	port := srv.Listener.Addr().String()[strings.LastIndex(srv.Listener.Addr().String(), ":")+1:]
	putFile(t, filepath.Join(home, "ingest.json"), `{"port":`+port+`,"token":"tok","pid":1}`)
	return f
}

func (f *fakeLocal) set(status int, body string) {
	f.mu.Lock()
	f.status, f.body = status, body
	f.mu.Unlock()
}

// A live session host (process alive, pipe held) of a Claude chat, or of Codex.
func addHost(t *testing.T, home string, p *fakePlatform, name string, pid int64, provider, chatID string) {
	pipe := `\\.\pipe\host-` + name
	meta := `{"provider":"` + provider + `"` + map[bool]string{true: `,"chatId":"` + chatID + `"`, false: ""}[chatID != ""] + `}`
	putFile(t, filepath.Join(home, "hosts", name+".json"),
		`{"name":"`+name+`","pid":`+strconv.FormatInt(pid, 10)+`,"pipe":"`+strings.ReplaceAll(pipe, `\`, `\\`)+`","meta":`+meta+`}`)
	p.alive[pid] = true
	p.pipes[pipe] = true
}

// main.ts refreshChats (3.18.3): "<n> of <m> hosted chat(s) not shown by the runtime".
func TestHostedChatsTheRuntimeDoesNotShow(t *testing.T) {
	l := newLoop(t, nil)
	l.g.syncChats = true
	local := newFakeLocal(t, l.home)
	addHost(t, l.home, l.p, "claude-a", 901, "claude-code", "chat-a")
	addHost(t, l.home, l.p, "claude-b", 902, "claude-code", "chat-b")
	addHost(t, l.home, l.p, "codex-p1", 903, "codex", "")
	// A crashed host's file and an env file are not hosts.
	putFile(t, filepath.Join(l.home, "hosts", "claude-dead.json"), `{"pid":999,"pipe":"x","meta":{"provider":"claude-code","chatId":"chat-dead"}}`)
	putFile(t, filepath.Join(l.home, "hosts", "claude-a.env.json"), `{"pid":901}`)

	note := func(h *Health) string {
		if h == nil || h.Note == nil {
			return ""
		}
		return *h.Note
	}
	// The runtime shows only chat-a: one of the two Claude chats is missing (Codex isn't counted).
	local.set(200, `{"chats":{"known":["chat-a"]}}`)
	h, _ := l.tick()
	if got := note(h); !strings.Contains(got, "1 of 2 hosted chat(s) not shown by the runtime") {
		t.Fatalf("note %q", got)
	}
	if h.SessionHosts != 3 {
		t.Fatalf("sessionHosts %d", h.SessionHosts)
	}
	if !strings.Contains(l.log(), "1 of 2 hosted chat(s) not shown by the runtime") {
		t.Fatal("not logged")
	}
	// At most once a minute: no second call within it, and the note stays.
	calls := local.calls
	l.advance(30_000)
	h, _ = l.tick()
	if local.calls != calls || !strings.Contains(note(h), "not shown by the runtime") {
		t.Fatalf("checked again within a minute (%d calls) or note lost %q", local.calls-calls, note(h))
	}
	// A runtime that doesn't answer (500): unknown, the last note stays.
	local.set(500, `{}`)
	l.advance(61_000)
	if h, _ = l.tick(); !strings.Contains(note(h), "1 of 2") {
		t.Fatalf("note after a 500: %q", note(h))
	}
	// They agree again: the note goes, and that is logged.
	local.set(200, `{"chats":{"known":["chat-a","chat-b"]}}`)
	l.advance(61_000)
	if h, _ = l.tick(); strings.Contains(note(h), "not shown") {
		t.Fatalf("note after agreeing: %q", note(h))
	}
	if !strings.Contains(l.log(), "hosted chats and the runtime agree again") {
		t.Fatal("agreement not logged")
	}
	// An older runtime (no `chats` in /status): nothing to compare, no note.
	local.set(200, `{"chats":{"known":["chat-a"]}}`)
	l.advance(61_000)
	l.tick()
	local.set(200, `{"version":"3.18.2"}`)
	l.advance(61_000)
	if h, _ = l.tick(); strings.Contains(note(h), "not shown") {
		t.Fatalf("note with an older runtime: %q", note(h))
	}
	// No endpoint at all (runtime not running): unknown, nothing breaks.
	_ = os.Remove(filepath.Join(l.home, "ingest.json"))
	l.advance(61_000)
	if h, _ = l.tick(); h == nil {
		t.Fatal("no health without an endpoint")
	}
}

func TestGuardianVersionIs122(t *testing.T) {
	if Version != "1.2.2" {
		t.Fatalf("Version %s: the Go Guardian reproduces the 3.18.3 Node Guardian (1.2.2)", Version)
	}
}

func putFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}
