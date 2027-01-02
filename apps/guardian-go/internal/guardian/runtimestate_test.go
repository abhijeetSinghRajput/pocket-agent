package guardian

import (
	"path/filepath"
	"testing"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
)

func TestTaskTrustOnlyTheVerifiedRuntime(t *testing.T) {
	h := t.TempDir()
	p := newFakePlatform()
	node := filepath.Join(h, "runtime", "node-24.12.0-win32-x64", "node.exe")
	cfg := &Config{Home: h, NodePath: node}
	action := js.NewObject().Set("command", conhost()).Set("args", []any{"--headless", node, SupervisorScript(h)})
	check := func() names.TaskCheck { return names.CheckTaskAction(action, TaskTrust(p, cfg), systemRoot()) }
	if c := check(); c.OK || c.Reason != "the task's node is not a verified runtime" {
		t.Fatal(c) // no runtime.json
	}
	st := &RuntimeState{Current: &RuntimeRecord{Node: "24.12.0", Platform: "win32", Arch: "x64", Dir: "elsewhere"}, Attempts: []int64{}}
	if err := st.Save(h); err != nil {
		t.Fatal(err)
	}
	if c := check(); c.OK {
		t.Fatal("trusted a runtime whose node is not there")
	}
	writeFile(t, node, "MZ")
	if c := check(); !c.OK {
		t.Fatal(c)
	}
	// A junction or symlink in the way: the final path is elsewhere.
	p.finalPaths[node] = `C:\Temp\evil\node.exe`
	if c := check(); c.OK {
		t.Fatal("trusted a link")
	}
	delete(p.finalPaths, node)
	// Another version recorded: not this one.
	st.Current.Node = "24.13.0"
	_ = st.Save(h)
	if c := check(); c.OK {
		t.Fatal("trusted a runtime that is not current")
	}
}

func TestRuntimeStateKeepsUnknownFieldsAndRejectsBadRecords(t *testing.T) {
	h := t.TempDir()
	writeFile(t, RuntimeFile(h), `{"current":{"node":"24.12.0","platform":"win32","arch":"x64","dir":"x","sha256":"y","at":"z","extra":1},"previous":null,"systemNodePath":"C:\\node.exe","attempts":[5],"later":true}`)
	st := ReadRuntimeState(h)
	if st.Current == nil || st.Current.Node != "24.12.0" || len(st.Attempts) != 1 || *st.SystemNodePath != `C:\node.exe` {
		t.Fatalf("%+v %q %+v", st, *st.SystemNodePath, *st.Current)
	}
	st.Attempts = append(st.Attempts, 6)
	if err := st.Save(h); err != nil {
		t.Fatal(err)
	}
	v, _ := readJSONFile(RuntimeFile(h))
	if v.(*js.Object).Value("later") != true {
		t.Fatal(js.MustStringify(v))
	}
	for _, bad := range []RuntimeRecord{{Node: "v24.12.0", Platform: "win32", Arch: "x64"}, {Node: "24.12.0", Platform: "win", Arch: "x64"},
		{Node: "24.12.0", Platform: "win32", Arch: "ia32"}, {Node: `..\..\x`, Platform: "win32", Arch: "x64"}} {
		if RecordNodePath(h, &bad) != "" {
			t.Error(bad)
		}
	}
	if got := RecordNodePath(h, &RuntimeRecord{Node: "24.12.0", Platform: "linux", Arch: "arm64"}); got != filepath.Join(h, "runtime", "node-24.12.0-linux-arm64", "bin", "node") {
		t.Error(got)
	}
	writeFile(t, RuntimeFile(h), `{"current":"x"}`)
	if ReadRuntimeState(h).Current != nil {
		t.Fatal("a malformed record was trusted")
	}
}
