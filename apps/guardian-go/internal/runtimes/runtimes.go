// Package runtimes holds the pure rules for pinned Node runtimes (provision-runtime;
// docs/guardian-node-runtime.md): verifyRuntimeEntry, manifestRuntimes, runtimeLayout and
// selectRuntime of repairs.ts, byte for byte (fixture select-runtime).
package runtimes

import (
	"math"
	"regexp"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/brain"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// Platforms and Archs are RUNTIME_PLATFORMS and RUNTIME_ARCHS.
var (
	Platforms = []string{"win32", "linux", "darwin"}
	Archs     = []string{"x64", "arm64"}
)

const (
	// MaxArchiveBytes is MAX_RUNTIME_ARCHIVE_BYTES.
	MaxArchiveBytes = 200 * 1024 * 1024
	// MaxManifestRuntimes is MAX_MANIFEST_RUNTIMES.
	MaxManifestRuntimes = 48
	// Dir is RUNTIME_DIR: <home>/runtime, the only place a provisioned Node lives.
	Dir = "runtime"
	// BadVersion is the refusal of a Node version that is not x.y.z.
	BadVersion = "bad params: a Node version like 24.12.0 is required"
)

var (
	// NodeVersionRe is NODE_RUNTIME_VERSION_RE: official releases only ("24.12.0").
	NodeVersionRe = regexp.MustCompile(`^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$`)
	sha256Hex     = regexp.MustCompile(`^[0-9a-f]{64}$`)
	isoUTC        = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$`)
)

func includes(xs []string, v string) bool {
	for _, x := range xs {
		if x == v {
			return true
		}
	}
	return false
}

// NodeURL is nodeRuntimeUrl: nodejs.org's dist file for one build, the only URL an entry may name.
func NodeURL(node, platform, arch string) string {
	os, ext := platform, "tar.gz"
	if platform == "win32" {
		os, ext = "win", "zip"
	}
	return "https://nodejs.org/dist/v" + node + "/node-v" + node + "-" + os + "-" + arch + "." + ext
}

// Entry is RuntimeEntry.
type Entry struct {
	Node        string  `js:"node"`
	Platform    string  `js:"platform"`
	Arch        string  `js:"arch"`
	URL         string  `js:"url"`
	SHA256      string  `js:"sha256"`
	Size        float64 `js:"size"`
	PublishedAt string  `js:"publishedAt"`
	Withdrawn   bool    `js:"withdrawn"`
}

// Key is node/platform/arch.
func (e Entry) Key() string { return e.Node + "/" + e.Platform + "/" + e.Arch }

// VerifyEntry is verifyRuntimeEntry: every field checked in order, unknown fields dropped,
// withdrawn defaulted to false. It returns the entry, or why it is refused.
func VerifyEntry(r any) (Entry, string) {
	bad := func(what string) (Entry, string) { return Entry{}, "bad runtime entry: " + what }
	e, ok := r.(*js.Object)
	if !ok {
		return bad("not an object")
	}
	node, ok := e.Value("node").(string)
	if !ok || !NodeVersionRe.MatchString(node) {
		return bad("node")
	}
	platform, ok := e.Value("platform").(string)
	if !ok || !includes(Platforms, platform) {
		return bad("platform")
	}
	arch, ok := e.Value("arch").(string)
	if !ok || !includes(Archs, arch) {
		return bad("arch")
	}
	url, ok := e.Value("url").(string)
	if !ok || url != NodeURL(node, platform, arch) {
		return bad("url is not the nodejs.org file")
	}
	sum, ok := e.Value("sha256").(string)
	if !ok || !sha256Hex.MatchString(sum) {
		return bad("sha256")
	}
	size, ok := e.Value("size").(float64)
	if !ok || size != math.Trunc(size) || math.IsInf(size, 0) || size < 1 || size > MaxArchiveBytes {
		return bad("size")
	}
	pub, ok := e.Value("publishedAt").(string)
	if !ok || !isoUTC.MatchString(pub) || math.IsNaN(js.DateParse(pub)) {
		return bad("publishedAt")
	}
	withdrawn := false
	if w, present := e.Get("withdrawn"); present && !js.StrictEqual(w, js.Undefined) {
		b, ok := w.(bool)
		if !ok {
			return bad("withdrawn")
		}
		withdrawn = b
	}
	return Entry{Node: node, Platform: platform, Arch: arch, URL: url, SHA256: sum, Size: size, PublishedAt: pub, Withdrawn: withdrawn}, ""
}

// Skip is one entry never considered (index in runtimes, why).
type Skip struct {
	Index  int    `js:"index"`
	Reason string `js:"reason"`
}

// List is manifestRuntimes(m): the usable runtimes of a VERIFIED manifest (absent: none). Not
// a list, or too long: refused as a whole (reason != ""). Malformed or duplicated entries are
// skipped and reported.
func List(manifest *js.Object) (runtimes []Entry, skipped []Skip, reason string) {
	runtimes, skipped = []Entry{}, []Skip{}
	v := manifest.Value("runtimes")
	if js.StrictEqual(v, js.Undefined) {
		return runtimes, skipped, ""
	}
	list, ok := v.([]any)
	if !ok {
		return nil, nil, "the release manifest's runtimes are not a list"
	}
	if len(list) > MaxManifestRuntimes {
		return nil, nil, "the release manifest lists too many runtimes"
	}
	type checked struct {
		e   Entry
		bad string
	}
	all := make([]checked, len(list))
	seen := map[string]int{}
	for i, r := range list {
		e, bad := VerifyEntry(r)
		all[i] = checked{e, bad}
		if bad == "" {
			seen[e.Key()]++
		}
	}
	for i, c := range all {
		switch {
		case c.bad != "":
			skipped = append(skipped, Skip{i, c.bad})
		case seen[c.e.Key()] > 1:
			skipped = append(skipped, Skip{i, "bad runtime entry: listed more than once"})
		default:
			runtimes = append(runtimes, c.e)
		}
	}
	return runtimes, skipped, ""
}

// Layout is RuntimeLayout: paths relative to the Guardian's home, "/" separated.
type Layout struct {
	Dir         string `js:"dir"`
	ArchiveRoot string `js:"archiveRoot"`
	NodePath    string `js:"nodePath"`
	NpmCli      string `js:"npmCli"`
}

// LayoutOf is runtimeLayout(e).
func LayoutOf(node, platform, arch string) Layout {
	dir := Dir + "/node-" + node + "-" + platform + "-" + arch
	os, win := platform, platform == "win32"
	if win {
		os = "win"
	}
	l := Layout{Dir: dir, ArchiveRoot: "node-v" + node + "-" + os + "-" + arch}
	if win {
		l.NodePath, l.NpmCli = dir+"/node.exe", dir+"/node_modules/npm/bin/npm-cli.js"
	} else {
		l.NodePath, l.NpmCli = dir+"/bin/node", dir+"/lib/node_modules/npm/bin/npm-cli.js"
	}
	return l
}

// Selection is selectRuntime's answer.
type Selection struct {
	OK      bool
	Entry   Entry
	Layout  Layout
	Skipped []Skip
	Reason  string
}

// JSValue is the answer as repairs.ts returns it.
func (s Selection) JSValue() any {
	if !s.OK {
		return js.NewObject().Set("ok", false).Set("reason", s.Reason)
	}
	return struct {
		OK      bool   `js:"ok"`
		Entry   Entry  `js:"entry"`
		Layout  Layout `js:"layout"`
		Skipped []Skip `js:"skipped"`
	}{true, s.Entry, s.Layout, s.Skipped}
}

// Select is selectRuntime(m, {platform, arch, node?}): exactly the version named (node != nil,
// the repair from the app) or, with none named (the Guardian on its own), the newest one listed
// for this platform and arch. A withdrawn entry is never chosen; naming one is refused.
func Select(manifest *js.Object, platform, arch string, node *string) Selection {
	refuse := func(r string) Selection { return Selection{Reason: r} }
	if !includes(Platforms, platform) || !includes(Archs, arch) {
		return refuse("no Node runtime is provisioned on " + platform + "-" + arch)
	}
	if node != nil && !NodeVersionRe.MatchString(*node) {
		return refuse(BadVersion)
	}
	list, skipped, reason := List(manifest)
	if reason != "" {
		return refuse(reason)
	}
	sys := platform + "-" + arch
	var entry *Entry
	for i := range list {
		r := &list[i]
		if r.Platform != platform || r.Arch != arch {
			continue
		}
		if node != nil {
			if r.Node == *node && entry == nil {
				entry = r
			}
		} else if !r.Withdrawn && (entry == nil || brain.OlderThan(entry.Node, r.Node)) {
			entry = r
		}
	}
	if node != nil {
		if entry == nil {
			return refuse("Node " + *node + " for " + sys + " is not in the signed release manifest")
		}
		if entry.Withdrawn {
			return refuse("Node " + *node + " for " + sys + " was withdrawn; it is not provisioned again")
		}
	} else if entry == nil {
		return refuse("the signed release manifest lists no Node runtime for " + sys)
	}
	return Selection{OK: true, Entry: *entry, Layout: LayoutOf(entry.Node, entry.Platform, entry.Arch), Skipped: skipped}
}
