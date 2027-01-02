// Package names computes the names and paths the Guardian shares with the Node runtime: the
// named-pipe lock addresses (instance-lock.ts lockAddress), the Guardian's Task Scheduler task
// name (guardian/paths.ts guardianTaskName), the Guardian's folders (guardian/paths.ts), and
// which Task Scheduler actions it may register (guardian/trust.ts checkTaskAction). All use
// Windows path semantics (winpath, i.e. node:path win32) and JavaScript's toLowerCase.
package names

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// Lock roles (LockRole in instance-lock.ts).
const (
	RoleAgent      = "agent"
	RoleSupervisor = "supervisor"
	RoleGuardian   = "guardian"
	RoleUpdate     = "update"
)

// ResolvedLower is path.resolve(home).toLowerCase() on Windows: the form every per-home name
// hashes.
func ResolvedLower(home string) string {
	return js.ToLower(winpath.Resolve(home))
}

func sha256Hex(s string) string {
	h := sha256.Sum256(js.EncodeUTF8(s))
	return hex.EncodeToString(h[:])
}

// LockAddress is lockAddress(home, role) on Windows:
// \\.\pipe\pocket-agent-<role>-<first 16 hex of sha256(utf8(lower(resolve(home))))>.
func LockAddress(home, role string) string {
	return `\\.\pipe\pocket-agent-` + role + "-" + sha256Hex(ResolvedLower(home))[:16]
}

// GuardianTaskName is guardianTaskName(home, defaultHome): "Pocket Agent Guardian" for the
// default home, else the name followed by the first 8 hex of sha256(lower(resolve(home))).
func GuardianTaskName(home, defaultHome string) string {
	h := ResolvedLower(home)
	if h == ResolvedLower(defaultHome) {
		return "Pocket Agent Guardian"
	}
	return "Pocket Agent Guardian " + sha256Hex(h)[:8]
}

// The Guardian's folders (guardian/paths.ts), joined with path.win32.join.

// GuardianDir is <home>\guardian.
func GuardianDir(home string) string { return winpath.Join(home, "guardian") }

// GuardianConfigFile is <home>\guardian\guardian.json.
func GuardianConfigFile(home string) string { return winpath.Join(GuardianDir(home), "guardian.json") }

// GuardianSlotDir is <home>\guardian\slot-<slot> (slot "a" or "b").
func GuardianSlotDir(home, slot string) string { return winpath.Join(GuardianDir(home), "slot-"+slot) }

// GuardianStateDir is <home>\guardian\state.
func GuardianStateDir(home string) string { return winpath.Join(GuardianDir(home), "state") }

// GuardianLogFile is <home>\guardian\guardian.log.
func GuardianLogFile(home string) string { return winpath.Join(GuardianDir(home), "guardian.log") }

// GuardianHealthFile is <home>\guardian\state\health.json.
func GuardianHealthFile(home string) string {
	return winpath.Join(GuardianStateDir(home), "health.json")
}

// GuardianMemoryFile is <home>\guardian\state\memory.json.
func GuardianMemoryFile(home string) string {
	return winpath.Join(GuardianStateDir(home), "memory.json")
}

// GuardianRecoveryFile is <home>\guardian\state\recovery.json.
func GuardianRecoveryFile(home string) string {
	return winpath.Join(GuardianStateDir(home), "recovery.json")
}

// GuardianEventsFile is <home>\guardian\state\events.jsonl.
func GuardianEventsFile(home string) string {
	return winpath.Join(GuardianStateDir(home), "events.jsonl")
}

// ActionsJournalFile is <home>\guardian\state\actions.jsonl (actions.ts actionsJournalFile).
func ActionsJournalFile(home string) string {
	return winpath.Join(GuardianStateDir(home), "actions.jsonl")
}

// PackagePaths is packagePaths(prefix): the runtime's npm install folder, its backup, its CLI
// and its command shims.
type PackagePaths struct {
	PkgDir   string
	CLIPath  string
	Previous string
	Shims    []string
}

// Packages is packagePaths(prefix).
func Packages(prefix string) PackagePaths {
	pkg := winpath.Join(prefix, "node_modules", "@mrcodium", "pocket-agent")
	return PackagePaths{
		PkgDir:   pkg,
		CLIPath:  winpath.Join(pkg, "dist", "cli.js"),
		Previous: pkg + ".previous",
		Shims: []string{
			winpath.Join(prefix, "pocket-agent"),
			winpath.Join(prefix, "pocket-agent.cmd"),
			winpath.Join(prefix, "pocket-agent.ps1"),
		},
	}
}

// TaskCheck is checkTaskAction's answer: {ok:true} or {ok:false, reason}.
type TaskCheck struct {
	OK     bool
	Reason string
}

// JSValue is the answer as trust.ts returns it.
func (c TaskCheck) JSValue() any {
	o := js.NewObject().Set("ok", c.OK)
	if !c.OK {
		o.Set("reason", c.Reason)
	}
	return o
}

func refuse(reason string) TaskCheck { return TaskCheck{Reason: reason} }

// norm is path.resolve(p).replace(/[\\/]+$/, ”).toLowerCase().
func norm(p string) string {
	return js.ToLower(strings.TrimRight(winpath.Resolve(p), `\/`))
}

// TaskTrust is TaskTrust (trust.ts): what CheckTaskAction trusts. RuntimeNodePath is the node of
// the verified current runtime (runtime.json), "" when there is none.
type TaskTrust struct {
	NodePath        string
	Home            string
	RuntimeNodePath string
}

// nativeSlots are the native Guardian's slots (<home>\guardian\slot-a|slot-b\guardian.exe).
var nativeSlots = []string{"slot-a", "slot-b"}

// CheckTaskAction is checkTaskAction(action, {nodePath, home, runtimeNodePath}, systemRoot): a
// Task Scheduler action the Guardian (or the supervisor) may register from guardian.json is
// exactly one of two shapes: a windowless console host under %SystemRoot%\System32 running this
// PC's node (under <home>\runtime only the verified current runtime) on a script inside the
// Guardian's own slots or the supervisor's folder; or the native Guardian,
// <home>\guardian\slot-a|slot-b\guardian.exe with exactly --home <home>. action is a JavaScript
// value (guardian.json's {command, args}, or Undefined).
func CheckTaskAction(action any, trust TaskTrust, systemRoot string) TaskCheck {
	if !js.Truthy(action) {
		return refuse("no task action")
	}
	a, _ := action.(*js.Object)
	command, ok := a.Value("command").(string)
	args, isArray := a.Value("args").([]any)
	if a == nil || !ok || !isArray {
		return refuse("no task action")
	}
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return js.Undefined
	}
	h := norm(trust.Home)
	cmd := norm(command)
	for _, slot := range nativeSlots {
		if cmd == norm(winpath.Join(GuardianDir(trust.Home), slot, "guardian.exe")) {
			flag, _ := arg(0).(string)
			home, isStr := arg(1).(string)
			if flag != "--home" || !isStr || norm(home) != h || len(args) > 2 {
				return refuse("the native Guardian's task must be exactly --home <home>")
			}
			return TaskCheck{OK: true}
		}
	}
	conhost := norm(winpath.Join(systemRoot, "System32", "conhost.exe"))
	if cmd != conhost {
		return refuse("the task command is not " + conhost)
	}
	if f, ok := arg(0).(string); !ok || f != "--headless" {
		return refuse("the task does not run a headless console host")
	}
	node, ok := arg(1).(string)
	if !ok || norm(node) != norm(trust.NodePath) {
		return refuse("the task does not run this PC's node")
	}
	if strings.HasPrefix(norm(node), norm(winpath.Join(trust.Home, "runtime"))+winpath.Sep) &&
		(trust.RuntimeNodePath == "" || norm(node) != norm(trust.RuntimeNodePath)) {
		return refuse("the task's node is not a verified runtime")
	}
	script, ok := arg(2).(string)
	if !ok || script == "" {
		return refuse("the task has no script")
	}
	s := norm(script)
	inside := func(dir string) bool {
		return strings.HasPrefix(s, dir+winpath.Sep) && !strings.Contains(s[len(dir):], "..")
	}
	gd := norm(GuardianDir(trust.Home))
	slots := strings.HasPrefix(s, gd+winpath.Sep+"slot-") && inside(gd)
	supervisor := inside(norm(winpath.Join(h, "supervisor")))
	if !slots && !supervisor {
		return refuse("the task's script is outside the Guardian's and the supervisor's folders")
	}
	for i := 3; i < len(args); i++ {
		v, ok := args[i].(string)
		if !ok || strings.ContainsAny(v, "\r\n") {
			return refuse("bad task arguments")
		}
	}
	return TaskCheck{OK: true}
}
