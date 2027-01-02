package guardian

import (
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/runtimes"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// RuntimeFile is guardianRuntimeFile(home): <home>\guardian\state\runtime.json, the Node runtime
// this Guardian provisioned (docs/guardian-node-runtime.md §4.7).
func RuntimeFile(home string) string {
	return winpath.Join(names.GuardianStateDir(home), "runtime.json")
}

// RuntimeRecord is one provisioned runtime in runtime.json.
type RuntimeRecord struct {
	Node     string `js:"node"`
	Platform string `js:"platform"`
	Arch     string `js:"arch"`
	// Dir is layout.dir ("runtime/node-…", "/" separated): informative, never trusted (the path
	// is always recomputed from node/platform/arch).
	Dir    string `js:"dir"`
	SHA256 string `js:"sha256"`
	At     string `js:"at"`
}

// RuntimeSwitch is runtime.json's switching: set before the files are switched, cleared after
// the switch is confirmed or reverted (a tick that finds it set finishes the job).
type RuntimeSwitch struct {
	From *RuntimeRecord `js:"from"`
	To   RuntimeRecord  `js:"to"`
	At   string         `js:"at"`
	// Previous nodePath values, to put back (guardian.json nodePath; supervisor.json nodePath).
	PrevNodePath           string `js:"prevNodePath"`
	PrevSupervisorNodePath string `js:"prevSupervisorNodePath"`
}

// RuntimeState is runtime.json.
type RuntimeState struct {
	Current  *RuntimeRecord `js:"current"`
	Previous *RuntimeRecord `js:"previous"`
	// Ready: verified and placed but not in use (this PC's own Node worked).
	Ready *RuntimeRecord `js:"ready,omitempty"`
	// SystemNodePath is guardian.json's nodePath before the first switch (the system Node).
	SystemNodePath *string        `js:"systemNodePath"`
	Switching      *RuntimeSwitch `js:"switching,omitempty"`
	// Attempts: when provisioning was tried on the Guardian's own (ms; the last 7 days kept).
	Attempts []int64 `js:"attempts"`
	raw      *js.Object
}

// ReadRuntimeState reads runtime.json (an empty state when there is none or it is unreadable).
func ReadRuntimeState(home string) *RuntimeState {
	st := &RuntimeState{Attempts: []int64{}}
	v, err := readJSONFile(RuntimeFile(home))
	o, ok := v.(*js.Object)
	if err != nil || !ok {
		return st
	}
	var parsed RuntimeState
	if js.Unmarshal(o, &parsed) != nil {
		// A field of the wrong type: keep what can be kept, trust nothing about runtimes.
		return &RuntimeState{Attempts: []int64{}, raw: o}
	}
	if parsed.Attempts == nil {
		parsed.Attempts = []int64{}
	}
	parsed.raw = o
	return &parsed
}

// Save writes runtime.json (tmp + rename), keeping fields this Guardian does not know.
func (s *RuntimeState) Save(home string) error {
	out, err := js.Overlay(s.raw, s)
	if err != nil {
		return err
	}
	return writeJSON(RuntimeFile(home), out)
}

// RecordNodePath is the absolute node binary of a record (runtimeLayout), "" when the record is
// not a valid runtime (so nothing malformed can name a path).
func RecordNodePath(home string, r *RuntimeRecord) string {
	if r == nil || !runtimes.NodeVersionRe.MatchString(r.Node) {
		return ""
	}
	if r.Platform != "win32" && r.Platform != "linux" && r.Platform != "darwin" || r.Arch != "x64" && r.Arch != "arm64" {
		return ""
	}
	l := runtimes.LayoutOf(r.Node, r.Platform, r.Arch)
	return winpath.Join(append([]string{home}, strings.Split(l.NodePath, "/")...)...)
}

// CurrentRuntimeNodePath is currentRuntimeNodePath(home) (trust.ts).
func CurrentRuntimeNodePath(home string) string {
	return RecordNodePath(home, ReadRuntimeState(home).Current)
}

// TaskTrust is taskTrust(cfg) (trust.ts), with the Go Guardian's extra rule: the verified
// runtime's node counts only if its final path (symlinks and junctions resolved) is the path
// itself, so a link planted under <home>\runtime can't stand in for the binary.
func TaskTrust(p Platform, cfg *Config) names.TaskTrust {
	t := names.TaskTrust{NodePath: cfg.NodePath, Home: cfg.Home, RuntimeNodePath: CurrentRuntimeNodePath(cfg.Home)}
	if t.RuntimeNodePath != "" && !noLinkBelow(p, winpath.Join(cfg.Home, "runtime"), t.RuntimeNodePath) {
		t.RuntimeNodePath = ""
	}
	return t
}

// noLinkBelow: path is inside root and nothing between root and path is a link (symlink,
// junction): its final path is root's final path plus the same relative part. Links above root
// (a redirected profile folder) and 8.3 short names in the path are the PC's own layout, not a
// planted link, so they are compared on both sides rather than refused.
func noLinkBelow(p Platform, root, path string) bool {
	n := func(s string) string { return js.ToLower(strings.TrimRight(winpath.Resolve(s), `\/`)) }
	r, f := n(root), n(path)
	if !strings.HasPrefix(f, r+winpath.Sep) {
		return false
	}
	rel := strings.TrimRight(winpath.Resolve(path), `\/`)[len(r)+1:]
	finalRoot, err := p.FinalPath(root)
	if err != nil {
		return false
	}
	final, err := p.FinalPath(path)
	return err == nil && samePath(final, winpath.Join(finalRoot, rel))
}

// samePath: equal after resolve, trailing separators dropped, lower case (checkTaskAction's norm).
func samePath(a, b string) bool {
	n := func(p string) string { return js.ToLower(strings.TrimRight(winpath.Resolve(p), `\/`)) }
	return n(a) == n(b)
}
