package guardian

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"time"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/state"
)

// AnotherUpdateRunning is ANOTHER_UPDATE_RUNNING (install-core.ts).
const AnotherUpdateRunning = "Another update or a recovery is changing Pocket Agent right now; nothing was changed. Try again in a few minutes."

// SafeInstallOptions is SafeInstallOptions (install-core.ts), as far as the Guardian uses it.
type SafeInstallOptions struct {
	Home     string
	Prefix   string
	PkgDir   string // default <prefix>/node_modules/@mrcodium/pocket-agent
	NodePath string
	// NpmCli is npm's own entry point (found next to node when "").
	NpmCli string
	// Spec is what to install: here, the path of a tarball already verified.
	Spec string
	// ExpectVersion is what the installed cli.js must answer `--version` with ("" accepts any).
	ExpectVersion string
	NpmRegistry   string
	Log           func(msg string)
	LockHeld      bool
	LockVersion   *string
	// StopAgent stops the running agent; an error when it won't stop (then nothing is changed).
	StopAgent func(keepChats bool) error
	// NpmInstall runs npm; nil: node npm-cli.js install (NpmCliInstall).
	NpmInstall func(spec string) int
	// StartAgent starts the agent again (nil version: the one put back); nil: the supervisor does.
	StartAgent func(version *string, restart bool) error
	// WaitOnline: true once the new version is online; false puts the previous one back.
	WaitOnline       func(version string) bool
	VersionTimeoutMs int64
	NotOnlineHint    string
	Platform         Platform
	// Sleep (default time.Sleep) for renameRetrying; Now (default the clock) for backup names.
	Sleep func(ms int64)
	Now   func() int64
}

// SafeInstallResult is SafeInstallResult.
type SafeInstallResult struct {
	OK      bool
	Version string
	Message string
}

// RenameRetrying is renameRetrying(from, to): a rename retried on Windows while something holds
// a file for a moment (EPERM, EACCES, EBUSY), 50 ms doubling to 1 s, for at most budgetMs (15 s);
// never when the target exists.
func RenameRetrying(p Platform, from, to string, budgetMs int64, sleep func(ms int64)) error {
	if budgetMs == 0 {
		budgetMs = 15_000
	}
	var waited int64
	for delay := int64(50); ; delay = min64(delay*2, 1_000) {
		err := os.Rename(from, to)
		if err == nil {
			return nil
		}
		if !p.TransientRenameError(err) || waited >= budgetMs || exists(to) {
			return err
		}
		sleep(delay)
		waited += delay
	}
}

// RemoveAllRetrying is fs.rm(path, {recursive, force}), retried like RenameRetrying while
// something holds a file for a moment (EPERM/EACCES/EBUSY: a scanner, a process just exiting),
// 50 ms doubling to 1 s, for at most budgetMs (15 s); read-only files are made writable first
// as a precaution. Nil when path is gone (or never existed); otherwise the last error. Added
// after a put-back failed on a real install (27 Dec 2026): the failed install could not be
// removed, the error was ignored, and the rename back then refused at once (target exists).
func RemoveAllRetrying(p Platform, path string, budgetMs int64, sleep func(ms int64)) error {
	if budgetMs == 0 {
		budgetMs = 15_000
	}
	var waited int64
	for delay := int64(50); ; delay = min64(delay*2, 1_000) {
		err := os.RemoveAll(path)
		if err == nil {
			return nil
		}
		clearReadOnly(path)
		if err = os.RemoveAll(path); err == nil {
			return nil
		}
		if !p.TransientRenameError(err) || waited >= budgetMs {
			return err
		}
		sleep(delay)
		waited += delay
	}
}

// clearReadOnly makes every file under path writable (Windows: clears FILE_ATTRIBUTE_READONLY).
func clearReadOnly(path string) {
	_ = filepath.WalkDir(path, func(f string, d os.DirEntry, err error) error {
		if err == nil {
			if info, e := d.Info(); e == nil && info.Mode().Perm()&0o200 == 0 {
				_ = os.Chmod(f, info.Mode().Perm()|0o200)
			}
		}
		return nil
	})
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

// FindNpmCli is findNpmCli(nodePath): npm's entry point next to node (Windows and POSIX layouts),
// "" when there is none.
func FindNpmCli(nodePath string) string {
	dir := filepath.Dir(nodePath)
	for _, c := range []string{
		filepath.Join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
		filepath.Join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
	} {
		if exists(c) {
			return c
		}
	}
	return ""
}

// InstalledVersion is installedVersion(nodePath, cliPath, timeoutMs): `node cli.js --version`,
// or "" when it does not answer (60 s by default).
func InstalledVersion(p Platform, nodePath, cliPath string, timeoutMs int64) string {
	if !exists(cliPath) {
		return ""
	}
	if timeoutMs == 0 {
		timeoutMs = 60_000
	}
	r := p.ExecFile(nodePath, []string{cliPath, "--version"}, ExecOptions{Timeout: time.Duration(timeoutMs) * time.Millisecond})
	if r.Err != nil {
		return ""
	}
	return js.Trim(r.Stdout)
}

// NpmInstallArgs is the argument list of npmCliInstall: `node npm-cli.js install -g <spec>
// --prefix <prefix>` with no install scripts (a verified tarball brings code, never a script).
func NpmInstallArgs(npmCli, spec, prefix, registry string) []string {
	args := []string{npmCli, "install", "-g", spec, "--prefix", prefix, "--no-fund", "--no-audit",
		"--loglevel=error", "--ignore-scripts"}
	if registry != "" {
		args = append(args, "--registry="+registry)
	}
	return args
}

// NpmCliInstall is npmCliInstall(opts): runs npm (no shell, 15 min, 4 MB of output) and
// returns its exit code; a failure is logged with npm's stderr.
func NpmCliInstall(p Platform, nodePath, npmCli, spec, prefix, registry string, log func(string)) int {
	r := p.ExecFile(nodePath, NpmInstallArgs(npmCli, spec, prefix, registry), ExecOptions{
		Timeout: 15 * time.Minute, MaxBuffer: 4 * 1024 * 1024, Env: []string{"npm_config_update_notifier=false"},
	})
	code := 0
	if r.Err != nil {
		code = r.Code
		if code == 0 {
			code = 1
		}
	}
	if code != 0 && log != nil {
		log("npm exited with " + strconv.Itoa(code) + ": " + js.Slice16(js.Trim(r.Stderr), 0, 500))
	}
	return code
}

// SafeInstallPackage is safeInstallPackage(o): replaces the installed version with o.Spec, never
// leaving the PC without one that runs (one change at a time under the `update` lock, starts
// paused, the agent stopped first, the current install moved aside, the new one must answer
// `--version`, and come online if asked, else the previous one is put back).
func SafeInstallPackage(o SafeInstallOptions) (SafeInstallResult, error) {
	if o.LockHeld {
		return safeInstallLocked(o)
	}
	holder := o.ExpectVersion
	if o.LockVersion != nil {
		holder = *o.LockVersion
	}
	lock, _, err := o.Platform.AcquireLock(o.Home, RoleUpdate, holder)
	if err != nil || lock == nil {
		return SafeInstallResult{Message: AnotherUpdateRunning}, nil
	}
	defer lock.Release()
	return safeInstallLocked(o)
}

func safeInstallLocked(o SafeInstallOptions) (SafeInstallResult, error) {
	pkgDir := o.PkgDir
	if pkgDir == "" {
		pkgDir = names.Packages(o.Prefix).PkgDir
	}
	cliPath := filepath.Join(pkgDir, "dist", "cli.js")
	var shims []string
	if runtime.GOOS == "windows" {
		for _, n := range []string{"pocket-agent", "pocket-agent.cmd", "pocket-agent.ps1"} {
			shims = append(shims, filepath.Join(o.Prefix, n))
		}
	}
	sleep := o.Sleep
	if sleep == nil {
		sleep = func(ms int64) { time.Sleep(time.Duration(ms) * time.Millisecond) }
	}
	now := o.Now
	if now == nil {
		now = func() int64 { return time.Now().UnixMilli() }
	}
	log := o.Log
	if log == nil {
		log = func(string) {}
	}
	rename := func(a, b string) error { return RenameRetrying(o.Platform, a, b, 0, sleep) }
	backup := pkgDir + ".previous"
	version := func() string { return InstalledVersion(o.Platform, o.NodePath, cliPath, o.VersionTimeoutMs) }
	start := func(v *string, restart bool) {
		if o.StartAgent != nil {
			_ = o.StartAgent(v, restart)
		}
	}
	shimsAside := func() error {
		for _, f := range shims {
			if exists(f) {
				if err := rename(f, f+".previous"); err != nil {
					return err
				}
			}
		}
		return nil
	}
	shimsBack := func() {
		for _, f := range shims {
			if !exists(f + ".previous") {
				continue
			}
			_ = RemoveAllRetrying(o.Platform, f, 0, sleep)
			_ = rename(f+".previous", f)
		}
	}
	restore := func() (string, error) {
		// Never remove the install without the backup to put back.
		if !exists(backup) {
			return version(), nil
		}
		// A held file is retried; if it still can't go, say why (the rename below then fails).
		if err := RemoveAllRetrying(o.Platform, pkgDir, 0, sleep); err != nil {
			log("could not remove the failed install before putting the previous one back: " + err.Error())
		}
		if err := rename(backup, pkgDir); err != nil {
			return "", err
		}
		shimsBack()
		return version(), nil
	}
	install := o.NpmInstall
	if install == nil {
		install = func(spec string) int {
			npmCli := o.NpmCli
			if npmCli == "" {
				npmCli = FindNpmCli(o.NodePath)
			}
			if npmCli == "" {
				log("npm not found next to node")
				return 127
			}
			return NpmCliInstall(o.Platform, o.NodePath, npmCli, spec, o.Prefix, o.NpmRegistry, log)
		}
	}
	resume := func() { _ = state.ResumeStarts(o.Home) }

	// A "stop" that keeps chats, recorded so that whatever version ends up installed reads it.
	if changed, _ := state.ForOlderRuntime(o.Home); changed {
		log("the stop (chats kept) is recorded so that any version reads it")
	}
	_ = state.PauseStarts(o.Home, 15*60_000)
	installed := ""
	fail, ferr := func() (*SafeInstallResult, error) {
		defer resume()
		if o.StopAgent != nil {
			// Chats in session hosts keep running through the update.
			if err := o.StopAgent(true); err != nil {
				resume()
				start(nil, false)
				return &SafeInstallResult{Version: version(), Message: "Could not stop the running agent, so nothing was changed: " + err.Error()}, nil
			}
		}
		// One still in use is not waited for (minimal budget): the timestamped name below.
		_ = RemoveAllRetrying(o.Platform, backup, 1, sleep)
		// An older backup still in use (Claude Code of a chat in a session host runs from it).
		if exists(backup) {
			backup = pkgDir + ".previous-" + strconv.FormatInt(now(), 10)
		}
		for _, f := range shims {
			_ = os.Remove(f + ".previous")
		}
		err := rename(pkgDir, backup)
		if err == nil {
			if e := shimsAside(); e != nil {
				_ = rename(backup, pkgDir)
				err = e
			}
		}
		if err != nil {
			resume()
			start(nil, false)
			return &SafeInstallResult{Version: version(), Message: "Could not set the current version aside (" + err.Error() + "); nothing was changed."}, nil
		}
		log("installing " + o.Spec + " into " + o.Prefix)
		// Twice at most: a virus scanner holding a fresh file can fail the first attempt.
		code := 1
		for attempt := 0; attempt < 2 && (code != 0 || installed == ""); attempt++ {
			code = install(o.Spec)
			installed = ""
			if code == 0 {
				installed = version()
			}
		}
		if code != 0 || installed == "" || (o.ExpectVersion != "" && installed != o.ExpectVersion) {
			back, err := restore()
			if err != nil {
				return nil, err
			}
			resume()
			start(nil, false)
			why := "npm exited with code " + strconv.Itoa(code)
			if code == 0 {
				ans := installed
				if ans == "" {
					ans = "no answer"
				}
				why = "the new version did not run: " + ans
			}
			put := "the previous version"
			if back != "" {
				put = "version " + back
			}
			return &SafeInstallResult{Version: back, Message: "The update failed (" + why + "); " + put + " was put back."}, nil
		}
		return nil, nil
	}()
	if ferr != nil {
		return SafeInstallResult{}, ferr
	}
	if fail != nil {
		return *fail, nil
	}
	start(&installed, true)
	if o.WaitOnline == nil {
		return SafeInstallResult{OK: true, Version: installed, Message: "Installed " + installed + ". (The previous version is kept in " + backup + ".)"}, nil
	}
	if o.WaitOnline(installed) {
		return SafeInstallResult{OK: true, Version: installed, Message: "Updated to " + installed + " and reconnected. (The previous version is kept in " + backup + ".)"}, nil
	}
	// The new version runs but never came online: put the previous one back.
	if o.StopAgent != nil {
		_ = o.StopAgent(false)
	}
	back, _ := restore()
	start(nil, true)
	put := "the previous version"
	if back != "" {
		put = "version " + back
	}
	msg := "Version " + installed + " did not come online within two minutes; " + put + " was put back."
	if o.NotOnlineHint != "" {
		msg += " " + o.NotOnlineHint
	}
	return SafeInstallResult{Version: back, Message: msg}, nil
}
