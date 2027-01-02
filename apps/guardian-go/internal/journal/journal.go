// Package journal is the Guardian's action journal (ActionJournal in guardian/actions.ts):
// what was received, started and finished, and which results are acknowledged. Append-only and
// fsynced: "started" is on disk before an action runs, so a Guardian killed during one never
// runs it again (the next one reports it failed). Kept for 30 days (actions live 2 minutes).
//
// Replay is as forgiving as the TypeScript one: a line that is not JSON (a torn write) or has no
// string actionId is skipped, and the other fields are kept as they are (JavaScript values), so a
// journal written by either Guardian reads the same in both.
package journal

import (
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// Outcomes.
const (
	Done    = "done"
	Failed  = "failed"
	Refused = "refused"
)

// StoppedMidAction is STOPPED_MID_ACTION.
const StoppedMidAction = "the Guardian stopped during this action; not run again"

// CompactAbove is the file size over which opening the journal compacts it.
const CompactAbove = 256 * 1024

// KeepMs is how long records are kept by a compaction.
const KeepMs = 30 * 24 * 60 * 60_000

// Outcome is a recorded result. Its fields are the values the line held (normally strings and
// a number).
type Outcome struct {
	Outcome any
	Detail  any
	At      any
}

func (o *Outcome) object() *js.Object {
	return js.NewObject().Set("outcome", o.Outcome).Set("detail", o.Detail).Set("at", o.At)
}

// Record is what the journal knows about one action (JournalRecord). Type and Started are
// js.Undefined until a "started" entry; Outcome is nil until an "outcome" entry.
type Record struct {
	Type    any
	Started any
	Outcome *Outcome
	// Done: acknowledged or given up.
	Done bool
	// Last is the latest time seen (Math.max over the entries' at; NaN if one was not a number).
	Last float64
	// order of the properties as the TypeScript object gets them (for an identical JSON text).
	keys []string
}

func (r *Record) touch(k string) {
	for _, x := range r.keys {
		if x == k {
			return
		}
	}
	r.keys = append(r.keys, k)
}

// IsStarted is r.started !== undefined.
func (r *Record) IsStarted() bool {
	_, u := r.Started.(js.UndefinedType)
	return !u
}

// object is {...r}.
func (r *Record) object(o *js.Object) *js.Object {
	for _, k := range r.keys {
		switch k {
		case "last":
			o.Set("last", r.Last)
		case "type":
			o.Set("type", r.Type)
		case "started":
			o.Set("started", r.Started)
		case "outcome":
			if r.Outcome != nil {
				o.Set("outcome", r.Outcome.object())
			}
		case "done":
			if r.Done {
				o.Set("done", true)
			}
		}
	}
	return o
}

// Journal is ActionJournal: one file, replayed when opened.
type Journal struct {
	file    string
	now     func() int64
	records map[string]*Record
	order   []string
}

// Open is new ActionJournal(file, now, readOnly): it replays the file (none yet is fine) and,
// unless readOnly, compacts it when it is over 256 KiB. now gives the time entries carry.
func Open(file string, now func() int64, readOnly bool) (*Journal, error) {
	j := &Journal{file: file, now: now, records: map[string]*Record{}}
	b, _ := os.ReadFile(file) // missing or unreadable: as none
	for _, line := range strings.Split(js.DecodeUTF8(b), "\n") {
		if js.Trim(line) == "" {
			continue
		}
		e, err := js.Parse(line)
		if err != nil {
			continue // a torn last line
		}
		j.apply(e)
	}
	if !readOnly {
		if st, err := os.Stat(file); err == nil && st.Size() > CompactAbove {
			if err := j.compact(); err != nil {
				return j, err
			}
		}
	}
	return j, nil
}

func prop(v any, k string) any {
	if o, ok := v.(*js.Object); ok {
		return o.Value(k)
	}
	return js.Undefined
}

// max is Math.max(a, b) (NaN if either is).
func max(a, b float64) float64 {
	if math.IsNaN(a) || math.IsNaN(b) {
		return math.NaN()
	}
	return math.Max(a, b)
}

func (j *Journal) apply(e any) {
	id, ok := prop(e, "actionId").(string)
	if !js.Truthy(e) || !ok {
		return
	}
	at := prop(e, "at")
	r, known := j.records[id]
	if !known {
		r = &Record{Type: js.Undefined, Started: js.Undefined, Last: js.ToNumber(at)}
		r.touch("last")
	}
	r.Last = max(r.Last, js.ToNumber(at))
	switch prop(e, "kind") {
	case "started":
		r.Type, r.Started = prop(e, "type"), at
		r.touch("type")
		r.touch("started")
	case "outcome":
		r.Outcome = &Outcome{Outcome: prop(e, "outcome"), Detail: prop(e, "detail"), At: at}
		r.touch("outcome")
		r.Done = false // a re-sent result is pending again
	case "acked", "dropped":
		r.Done = true
		r.touch("done")
	}
	if !known {
		j.records[id] = r
		j.order = append(j.order, id)
	}
}

// nowValue is now() as a JavaScript number (entries are applied as parsed JSON would be).
func (j *Journal) nowValue() float64 { return float64(j.now()) }

// write appends one entry (JSON.stringify(e) and a newline), fsyncs it, then applies it.
func (j *Journal) write(e *js.Object) error {
	if err := os.MkdirAll(filepath.Dir(j.file), 0o777); err != nil {
		return err
	}
	f, err := os.OpenFile(j.file, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.Write(js.EncodeUTF8(js.MustStringify(e) + "\n"))
	serr := f.Sync()
	cerr := f.Close()
	for _, err := range []error{werr, serr, cerr} {
		if err != nil {
			return err
		}
	}
	j.apply(e)
	return nil
}

func (j *Journal) compact() error {
	keep := float64(j.now() - KeepMs)
	var lines []string
	var kept []string
	for _, id := range j.order {
		r := j.records[id]
		if r.Last < keep {
			delete(j.records, id)
			continue
		}
		kept = append(kept, id)
		if r.IsStarted() {
			typ := r.Type
			switch typ.(type) {
			case nil, js.UndefinedType:
				typ = ""
			}
			lines = append(lines, js.MustStringify(js.NewObject().Set("kind", "started").Set("actionId", id).
				Set("type", typ).Set("at", r.Started)))
		}
		if r.Outcome != nil {
			lines = append(lines, js.MustStringify(js.NewObject().Set("kind", "outcome").Set("actionId", id).
				Assign(r.Outcome.object())))
		}
		if r.Done {
			lines = append(lines, js.MustStringify(js.NewObject().Set("kind", "acked").Set("actionId", id).
				Set("at", r.Last)))
		}
	}
	j.order = kept
	text := ""
	if len(lines) > 0 {
		text = strings.Join(lines, "\n") + "\n"
	}
	if err := os.WriteFile(j.file+".tmp", js.EncodeUTF8(text), 0o600); err != nil {
		return err
	}
	return os.Rename(j.file+".tmp", j.file)
}

// Seen is seen(actionId).
func (j *Journal) Seen(actionID string) bool {
	_, ok := j.records[actionID]
	return ok
}

// Get is get(actionId) (nil when unknown). The record must not be changed.
func (j *Journal) Get(actionID string) *Record { return j.records[actionID] }

// Started is started(actionId, type): written before the action runs.
func (j *Journal) Started(actionID, typ string) error {
	return j.write(js.NewObject().Set("kind", "started").Set("actionId", actionID).Set("type", typ).
		Set("at", j.nowValue()))
}

// RecordOutcome is outcome(actionId, {outcome, detail}): detail is cut to 500 UTF-16 units
// (String.slice: a surrogate pair can be split).
func (j *Journal) RecordOutcome(actionID, outcome, detail string) error {
	return j.write(js.NewObject().Set("kind", "outcome").Set("actionId", actionID).Set("outcome", outcome).
		Set("detail", js.Slice16(detail, 0, 500)).Set("at", j.nowValue()))
}

// Acked is acked(actionId): the API acknowledged the result.
func (j *Journal) Acked(actionID string) error {
	return j.write(js.NewObject().Set("kind", "acked").Set("actionId", actionID).Set("at", j.nowValue()))
}

// Dropped is dropped(actionId, why): given up (forged, for another PC, expired).
func (j *Journal) Dropped(actionID, why string) error {
	return j.write(js.NewObject().Set("kind", "dropped").Set("actionId", actionID).Set("at", j.nowValue()).
		Set("why", why))
}

// Resend is resend(actionId): a repeat of a finished action: its recorded result goes out again.
func (j *Journal) Resend(actionID string) error {
	r := j.records[actionID]
	if r == nil || r.Outcome == nil || !r.Done {
		return nil
	}
	return j.write(js.NewObject().Set("kind", "outcome").Set("actionId", actionID).Assign(r.Outcome.object()).
		Set("at", j.nowValue()))
}

// RecoverInterrupted is recoverInterrupted(): actions started by a Guardian that died before
// finishing are recorded failed (never run again); it returns their ids.
func (j *Journal) RecoverInterrupted() ([]string, error) {
	ids := []string{}
	for _, id := range append([]string(nil), j.order...) {
		r := j.records[id]
		if r.IsStarted() && r.Outcome == nil {
			if err := j.RecordOutcome(id, Failed, StoppedMidAction); err != nil {
				return ids, err
			}
			ids = append(ids, id)
		}
	}
	return ids, nil
}

// Pending is one result to send: {actionId, outcome, detail, at}.
type Pending struct {
	ActionID string
	Outcome
}

// JSValue is {actionId, ...outcome}.
func (p Pending) JSValue() any {
	return js.NewObject().Set("actionId", p.ActionID).Assign(p.Outcome.object())
}

// sortBy is Array.prototype.sort with a numeric comparator (stable; NaN compares equal).
func sortBy[T any](xs []T, key func(T) float64, desc bool) {
	sort.SliceStable(xs, func(a, b int) bool {
		d := key(xs[a]) - key(xs[b])
		if desc {
			d = -d
		}
		return d < 0
	})
}

// Pending is pending(): results not acknowledged yet, oldest first.
func (j *Journal) Pending() []Pending {
	out := []Pending{}
	for _, id := range j.order {
		if r := j.records[id]; r.Outcome != nil && !r.Done {
			out = append(out, Pending{ActionID: id, Outcome: *r.Outcome})
		}
	}
	sortBy(out, func(p Pending) float64 { return js.ToNumber(p.At) }, false)
	return out
}

// Recent is one record with its id ({actionId, ...record}).
type Recent struct {
	ActionID string
	*Record
}

// JSValue is {actionId, ...r}.
func (r Recent) JSValue() any { return r.Record.object(js.NewObject().Set("actionId", r.ActionID)) }

// Recent is recent(n): the n most recently touched records, newest first.
func (j *Journal) Recent(n int) []Recent {
	out := []Recent{}
	for _, id := range j.order {
		out = append(out, Recent{ActionID: id, Record: j.records[id]})
	}
	sortBy(out, func(r Recent) float64 { return r.Last }, true)
	if len(out) > n {
		out = out[:n]
	}
	return out
}
