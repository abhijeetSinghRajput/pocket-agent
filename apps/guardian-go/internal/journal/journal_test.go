package journal

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Compaction (files over 256 KiB) is not in journal.json: records older than 30 days go, the
// others are rewritten as at most one started, outcome and acked line each.
func TestCompaction(t *testing.T) {
	const now = int64(1_800_000_000_000)
	old := now - KeepMs - 1000
	f := filepath.Join(t.TempDir(), "actions.jsonl")
	var b strings.Builder
	for i := 0; b.Len() <= CompactAbove; i++ {
		fmt.Fprintf(&b, `{"kind":"started","actionId":"old-%d","type":"status","at":%d}`+"\n", i, old)
	}
	b.WriteString(`{"kind":"started","actionId":"new","at":` + fmt.Sprint(now-5000) + "}\n")
	b.WriteString(`{"kind":"outcome","actionId":"new","outcome":"done","detail":"ok","at":` + fmt.Sprint(now-4000) + "}\n")
	b.WriteString(`{"kind":"acked","actionId":"new","at":` + fmt.Sprint(now-3000) + "}\n")
	if err := os.WriteFile(f, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	j, err := Open(f, func() int64 { return now }, false)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(f)
	want := fmt.Sprintf(`{"kind":"started","actionId":"new","type":"","at":%d}
{"kind":"outcome","actionId":"new","outcome":"done","detail":"ok","at":%d}
{"kind":"acked","actionId":"new","at":%d}
`, now-5000, now-4000, now-3000)
	if string(got) != want {
		t.Errorf("compacted file:\n%s\nwant:\n%s", got, want)
	}
	if j.Seen("old-0") || !j.Seen("new") || len(j.Pending()) != 0 {
		t.Error("records after compaction are wrong")
	}
	// Read-only: never rewritten.
	if err := os.WriteFile(f, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(f, func() int64 { return now }, true); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(f); st.Size() <= CompactAbove {
		t.Error("a read-only journal was compacted")
	}
}
