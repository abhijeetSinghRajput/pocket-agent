package contract

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/fingerprint"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/journal"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
)

// put writes text as Node's writeFileSync(file, text, 'utf8') does.
func put(t *testing.T, file, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, js.EncodeUTF8(text), 0o666); err != nil {
		t.Fatal(err)
	}
}

// parsedFile is the generator's parsed(): JSON.parse(readFileSync(f, 'utf8')), or null.
func parsedFile(file string) any {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	v, err := js.Parse(js.DecodeUTF8(b))
	if err != nil {
		return nil
	}
	return v
}

func orNull(s string, ok bool) any {
	if !ok {
		return nil
	}
	return s
}

// fingerprint.json (files.ts fingerprintFixture).
func TestFingerprint(t *testing.T) {
	run(t, "fingerprint", func(t *testing.T, input, _ any) any {
		files := obj(t, obj(t, input).Value("files"))
		dir := t.TempDir()
		for _, rel := range files.Keys() {
			p := filepath.Join(append([]string{dir}, strings.Split(rel, "/")...)...)
			switch content := files.Value(rel).(type) {
			case nil:
				if err := os.MkdirAll(p, 0o777); err != nil {
					t.Fatal(err)
				}
			case string:
				put(t, p, content)
			default:
				t.Fatalf("files[%q] is neither text nor null", rel)
			}
		}
		return js.NewObject().
			Set("fingerprint", orNull(fingerprint.PackageFingerprint(dir))).
			Set("version", orNull(fingerprint.PackageVersion(dir)))
	})
}

// desired-state.json (files.ts desiredStateFixture).
func TestDesiredState(t *testing.T) {
	run(t, "desired-state", func(t *testing.T, input, _ any) any {
		in := obj(t, input)
		dir := t.TempDir()
		f := state.DesiredStateFile(dir)
		putFile := func() {
			_ = os.Remove(f)
			if s, ok := in.Value("file").(string); ok {
				put(t, f, s)
			}
		}
		putFile()
		read := state.ReadDesiredState(dir)
		out := js.NewObject().
			Set("read", read).
			Set("keepsChats", state.KeepsChats(read)).
			Set("startsPaused", state.StartsPaused(read, num(t, in, "now")))
		rewrote, err := state.ForOlderRuntime(dir)
		if err != nil {
			t.Fatal(err)
		}
		out.Set("afterForOlderRuntime", js.NewObject().Set("rewrote", rewrote).Set("file", parsedFile(f)))
		putFile()
		if err := state.ResumeStarts(dir); err != nil {
			t.Fatal(err)
		}
		return out.Set("afterResumeStarts", parsedFile(f))
	})
}

// intent.json (files.ts intentFixture).
func TestIntent(t *testing.T) {
	run(t, "intent", func(t *testing.T, input, _ any) any {
		dir := t.TempDir()
		if s, ok := obj(t, input).Value("file").(string); ok {
			put(t, state.IntentFile(dir), s)
		}
		return state.ReadIntent(dir)
	})
}

// knows-keep-chats.json (files.ts keepChatsPackageFixture).
func TestKnowsKeepChats(t *testing.T) {
	run(t, "knows-keep-chats", func(t *testing.T, input, _ any) any {
		dir := t.TempDir()
		files := obj(t, obj(t, input).Value("files"))
		if err := os.Mkdir(filepath.Join(dir, "dist"), 0o777); err != nil {
			t.Fatal(err)
		}
		for _, n := range files.Keys() {
			put(t, filepath.Join(dir, "dist", n), str(t, files, n))
		}
		return state.PackageKnowsKeepChatsState(dir)
	})
}

// journal.json (files.ts journalFixture): ops run at now = startMs + i*1000.
func TestJournal(t *testing.T) {
	run(t, "journal", func(t *testing.T, input, _ any) any {
		in := obj(t, input)
		f := filepath.Join(t.TempDir(), "actions.jsonl")
		file, hasFile := in.Value("file").(string)
		if hasFile {
			put(t, f, file)
		}
		start := num(t, in, "startMs")
		now := start
		j, err := journal.Open(f, func() int64 { return now }, false)
		if err != nil {
			t.Fatal(err)
		}
		before := ""
		if hasFile {
			b, _ := os.ReadFile(f)
			before = js.DecodeUTF8(b)
		}
		ops, _ := in.Value("ops").([]any)
		recovered := []any{}
		for i, ov := range ops {
			o := obj(t, ov)
			now = start + int64(i)*1000
			id, _ := o.Value("actionId").(string)
			var err error
			switch op := str(t, o, "op"); op {
			case "started":
				err = j.Started(id, str(t, o, "type"))
			case "outcome":
				err = j.RecordOutcome(id, str(t, o, "outcome"), str(t, o, "detail"))
			case "acked":
				err = j.Acked(id)
			case "resend":
				err = j.Resend(id)
			case "dropped":
				err = j.Dropped(id, str(t, o, "why"))
			default:
				var ids []string
				ids, err = j.RecoverInterrupted()
				recovered = append(recovered, ids)
			}
			if err != nil {
				t.Fatal(err)
			}
		}
		after := ""
		if b, err := os.ReadFile(f); err == nil {
			after = js.DecodeUTF8(b)
		}
		appended := []any{}
		for _, l := range strings.Split(js.SliceFrom16(after, js.Len16(before)), "\n") {
			if js.Trim(l) == "" {
				continue
			}
			v, err := js.Parse(l)
			if err != nil {
				t.Fatalf("appended line is not JSON: %q", l)
			}
			appended = append(appended, v)
		}
		var ids []string
		seenID := map[string]bool{}
		addID := func(id string) {
			if !seenID[id] {
				seenID[id] = true
				ids = append(ids, id)
			}
		}
		for n := 0; n < 20; n++ {
			addID("0190c1a0-0000-7000-8000-" + leftPad(n))
		}
		for _, ov := range ops {
			if id, ok := obj(t, ov).Get("actionId"); ok {
				addID(js.ToString(id))
			}
		}
		seen := []string{}
		for _, id := range ids {
			if j.Seen(id) {
				seen = append(seen, id)
			}
		}
		return js.NewObject().Set("seen", seen).Set("pending", j.Pending()).Set("recent", j.Recent(10)).
			Set("recovered", recovered).Set("appended", appended)
	})
}

func leftPad(n int) string {
	s := js.NumberToString(float64(n))
	return strings.Repeat("0", 12-len(s)) + s
}
