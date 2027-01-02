package keeper

import (
	"strings"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/platform/schtasks"
)

// Task is the Windows Task Scheduler task behind the Keeper interface, so a caller treats every OS
// alike: Install = schtasks /Create (the explicit flag plays no part: Task Scheduler has no "off"
// that /Create would have to respect, and a disabled task is reported by Status), Remove =
// /Delete, RunNow = /Run, End = /End, Status = /Query (Disabled by actions.ts' /disabled/i rule).
// Spec.Env and Spec.LogFile are not used: the task XML carries neither.
type Task struct {
	T *schtasks.Task
	// UserID is DOMAIN\user, the task's principal.
	UserID string
}

// NewTask wraps the task called name (nil run: schtasks.DefaultRunner).
func NewTask(name, userID string, run schtasks.Runner) *Task {
	t := schtasks.New(name)
	t.Run = run
	return &Task{T: t, UserID: userID}
}

func (t *Task) spec(s Spec) schtasks.Spec {
	return schtasks.Spec{UserID: t.UserID, Command: s.Command, Args: s.Args, Description: s.Description, WorkingDirectory: s.WorkingDirectory}
}

func (t *Task) Backend() Backend { return Schtasks }
func (t *Task) Name() string     { return t.T.Name }
func (t *Task) File() string     { return "" }

// Render is the task XML (schtasks.XML with the default start).
func (t *Task) Render(s Spec) (string, error) {
	return schtasks.XML(t.spec(s), schtasks.DefaultStart()), nil
}

// IsCurrent: registered, not disabled, and its action is this command line (what Node's
// installSupervision compares: status().command with the quoted command and arguments).
func (t *Task) IsCurrent(s Spec) bool {
	st := t.T.Status()
	quoted := make([]string, len(s.Args))
	for i, a := range s.Args {
		quoted[i] = schtasks.QuoteArg(a)
	}
	want := jsTrim(s.Command + " " + strings.Join(quoted, " "))
	return st.Installed && !st.Disabled() && st.Command == want
}

func (t *Task) Install(s Spec, explicit bool) ([]string, error) {
	return []string{}, t.T.Install(t.spec(s))
}

func (t *Task) Remove() (bool, error) { return t.T.Remove() }
func (t *Task) RunNow() bool          { return t.T.RunNow() }
func (t *Task) End()                  { t.T.End() }

func (t *Task) Status() Status {
	st := t.T.Status()
	return Status{Installed: st.Installed, Status: st.Status, Disabled: st.Disabled(), Command: st.Command}
}
