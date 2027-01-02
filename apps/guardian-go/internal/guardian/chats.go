package guardian

import (
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// chatsCheckEveryMs and chatsCheckTimeout are main.ts refreshChats's 60 s gap and its /status
// call's 5 s timeout (3.18.3, Guardian 1.2.2).
const (
	chatsCheckEveryMs = 60_000
	chatsCheckTimeout = 5 * time.Second
)

// liveHosts is liveHosts(home) (session-host/protocol.ts): the host records whose process is
// alive and whose pipe is held. A crashed host leaves its file; an env file is not a host.
func (g *Guardian) liveHosts() []any {
	dir := filepath.Join(g.home, "hosts")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []any
	for _, e := range entries {
		name := e.Name()
		if len(name) < 5 || name[len(name)-5:] != ".json" || (len(name) >= 9 && name[len(name)-9:] == ".env.json") {
			continue
		}
		v, err := readJSONFile(filepath.Join(dir, name))
		if err != nil || v == nil {
			continue
		}
		pid, ok := prop(v, "pid").(float64)
		if !ok || pid != float64(int64(pid)) || pid <= 0 || !g.p.PIDAlive(int64(pid)) {
			continue
		}
		pipe, _ := prop(v, "pipe").(string)
		if g.p.PipeHeld(pipe, time.Second) {
			out = append(out, v)
		}
	}
	return out
}

// CallLocalAgent is callLocalAgent(home, method, pathname, body, timeoutMs) (local-client.ts): the
// running agent's local endpoint (127.0.0.1 and the per-run token from ingest.json). An error
// when there is no endpoint or it doesn't answer in time; otherwise the status and parsed body.
func CallLocalAgent(home, method, pathname string, body []byte, timeout time.Duration) (int, any, error) {
	v, err := readJSONFile(winpath.Join(home, "ingest.json"))
	if err != nil {
		return 0, nil, err
	}
	u := "http://127.0.0.1:" + js.ToString(prop(v, "port")) + pathname
	headers := map[string]string{"accept": "application/json", "x-pocket-agent-token": js.ToString(prop(v, "token"))}
	if body != nil {
		headers["content-type"] = "application/json"
	}
	res, err := fetch(&http.Client{Transport: &http.Transport{DisableKeepAlives: true}}, method, u, headers, body, timeout)
	if err != nil {
		return 0, nil, err
	}
	defer res.Close()
	b, ok, err := ReadBodyCapped(res.Response, MaxJSONBody)
	var parsed any
	if err == nil && ok {
		parsed, _ = js.Parse(string(b))
	}
	return res.StatusCode, parsed, nil
}

// refreshChats is main.ts refreshChats (3.18.3): hosted Claude chats the runtime doesn't show
// (27 Dec 2026: 3 hosts, "No live sessions", nothing said so). In the background, at most once
// a minute; it never slows a tick, and a runtime that doesn't answer is the hang check's
// business: the last note stays. A runtime without `chats` (older) gives no note.
func (g *Guardian) refreshChats() {
	now := g.now()
	g.mu.Lock()
	if now-g.chatsCheckedAt < chatsCheckEveryMs {
		g.mu.Unlock()
		return
	}
	g.chatsCheckedAt = now
	g.mu.Unlock()
	run := func() {
		defer g.recoverTo("hosted chats check: ")
		var hosted []string
		for _, h := range g.liveHosts() {
			if prop(prop(h, "meta"), "provider") == "claude-code" {
				if id, ok := prop(prop(h, "meta"), "chatId").(string); ok && id != "" {
					hosted = append(hosted, id)
				}
			}
		}
		status, body, err := CallLocalAgent(g.home, http.MethodGet, "/status", nil, chatsCheckTimeout)
		if err != nil || status != 200 {
			return // not answering: unknown, the last note stays
		}
		known, ok := prop(prop(body, "chats"), "known").([]any)
		if !ok {
			g.setChatsNote("") // an older runtime: nothing to compare
			return
		}
		set := map[string]bool{}
		for _, k := range known {
			if s, ok := k.(string); ok {
				set[s] = true
			}
		}
		missing := 0
		for _, id := range hosted {
			if !set[id] {
				missing++
			}
		}
		next := ""
		if missing > 0 {
			next = js.ToString(float64(missing)) + " of " + js.ToString(float64(len(hosted))) + " hosted chat(s) not shown by the runtime"
		}
		g.mu.Lock()
		changed := next != g.chatsNote
		g.chatsNote = next
		g.mu.Unlock()
		if changed {
			if next != "" {
				g.Log("warn", next)
			} else {
				g.Log("info", "hosted chats and the runtime agree again")
			}
		}
	}
	if g.syncChats {
		run()
	} else {
		go run()
	}
}

// setChatsNote clears or sets the note without a log line (an older runtime: no comparison).
func (g *Guardian) setChatsNote(n string) {
	g.mu.Lock()
	g.chatsNote = n
	g.mu.Unlock()
}

// withChatsNote is `[note, chatsNote].filter(Boolean).join('; ') || undefined`.
func (g *Guardian) withChatsNote(note *string) *string {
	g.mu.Lock()
	c := g.chatsNote
	g.mu.Unlock()
	base := ""
	if note != nil {
		base = *note
	}
	switch {
	case base != "" && c != "":
		s := base + "; " + c
		return &s
	case base != "":
		return &base
	case c != "":
		return &c
	}
	return nil
}
