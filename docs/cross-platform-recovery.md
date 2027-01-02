# Cross-platform recovery: the reliability stack on macOS, Linux and WSL (design)

Status: design only, nothing implemented. 26 Dec 2026. Baseline: PC agent 3.18.0 on this branch
(supervisor task, session hosts, safe update, Guardian 1.1.0 with G1 local recovery, G1b signed
health, G2 signed actions; the G3 protocol contract exists). Windows is the only supported OS for
supervision and the Guardian today; WSL has supervision (a Windows task that runs the supervisor
inside the distro) but no Guardian; macOS and Linux run the agent only when started by hand.

What the stack is on Windows, in one paragraph, so the equivalents below have something to map to.
The **supervisor** (`supervisor.ts`, `supervisor-main.ts`) is a reconciliation loop (3 s tick) kept
alive by a per-user Task Scheduler task (`scheduled-task.ts`: logon trigger + a 1-minute repetition
with `IgnoreNew`, `RestartOnFailure` PT1M x999, no time limit, `conhost --headless node
supervisor.js`). It compares `desired-state.json` (running/stopped, a restart id, `pauseUntil`,
`keepChats`) with the agent's **OS lock** (`instance-lock.ts`: a named pipe per role, a unix socket
elsewhere; roles `agent`, `supervisor`, `guardian`, `update`; the holder answers `{role, pid,
version, since}`), and starts, restarts or kills the agent. `intent.json` records what the user
chose (`supervision`, `guardian`, `guardianActions` on/off); recovery repairs accidents and never
undoes a choice. The **Guardian** (`guardian/*`) is a second process with its own task, its own
copy of its code in `<home>/guardian/slot-a/`, its own lock, a 30 s tick, pure rules (`brain.ts`),
a journaled rollback to the verified last known good install (`rollback.ts`, under the `update`
lock), an Ed25519 identity whose private key is DPAPI-protected (`identity.ts`), signed heartbeats
and a signed long-poll for a fixed list of actions (`actions.ts`). The supervisor puts the Guardian's
*task* back if it goes missing and the Guardian the supervisor's (the mutual watch), neither ever
touching the other's code or process. **Session hosts** (`session-host/*`) own a chat's agent
process and are started outside the runtime's process tree (WMI on Windows) so a runtime restart
or update never ends a chat. The **safe update** (`cli.ts` `safeUpdate`) pauses starts, moves the
package aside as `.previous`, lets npm install, verifies `--version`, waits for the new agent to
come online, and otherwise puts `.previous` back.

Everything below keeps those contracts and changes only the OS-facing edge. The platform matrix:

| Concern | Windows (today) | macOS | Linux | WSL |
|---|---|---|---|---|
| Keeps the supervisor alive | Task Scheduler task | launchd user agent, `KeepAlive` | `systemd --user` unit, `Restart=always`, linger | Windows task running `wsl.exe --exec` (today) |
| Process isolation that bites | job objects (kill on close) | `launchd` kills the job's process group | cgroup per unit, `KillMode` | both: Windows job around `wsl.exe`, and (if `systemd=true`) cgroups inside |
| Start outside the caller's tree | WMI `Win32_Process.Create` | `setsid` (detached spawn) | `systemd-run --user`, else `setsid` | `setsid` inside; the Windows task from outside |
| OS lock | named pipe | unix socket | unix socket | unix socket (not on DrvFs) |
| Secret at rest | DPAPI | Keychain via `security`, else 0600 file | secret-service via `secret-tool`, else 0600 file | 0600 file |
| "User disabled it" signal | task `Disabled` | `launchctl print-disabled` | `UnitFileState=disabled|masked` | task `Disabled` |

## 1. The supervisor's keeper: start at login, restart on death, the 1-minute semantics

The Windows task gives three things: a start at sign-in, a restart within a minute of the
supervisor dying (the repetition trigger, ignored while it runs), and a restart on failure. Both
launchd and systemd give the same with a *stronger* restart (seconds, not a minute), so the
Guardian's `supervisorGraceMs` (90 s) stays valid everywhere. The supervisor's own behaviour is
unchanged: same tick, same lock, same `desired-state.json`, same exit code 75 when its code on disk
changed (the keeper restarts it; see the notes on `KeepAlive` and `Restart=always` below).

### macOS: a launchd user agent

One plist per state directory in `~/Library/LaunchAgents/`. The label follows `taskName()`:
`com.mrcodium.pocket-agent.supervisor` for the default home, `…supervisor.<8 hex of the home hash>`
otherwise.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.mrcodium.pocket-agent.supervisor</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/Users/me/Library/Application Support/PocketAgent/supervisor/supervisor.js</string>
  </array>
  <key>RunAtLoad</key><true/>                 <!-- at login (the gui domain) and at bootstrap -->
  <key>KeepAlive</key><true/>                 <!-- restarted after any exit, including 75 -->
  <key>ThrottleInterval</key><integer>10</integer>  <!-- launchd's minimum between restarts -->
  <key>ExitTimeOut</key><integer>30</integer> <!-- SIGTERM → SIGKILL on bootout; the supervisor releases its lock on SIGTERM -->
  <key>ProcessType</key><string>Background</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>POCKET_AGENT_HOME</key><string>/Users/me/Library/Application Support/PocketAgent</string>
  </dict>
  <key>StandardOutPath</key><string>/Users/me/Library/Application Support/PocketAgent/supervisor.launchd.log</string>
  <key>StandardErrorPath</key><string>/Users/me/Library/Application Support/PocketAgent/supervisor.launchd.log</string>
</dict></plist>
```

Operations (the `ScheduledTask` verbs, see §2):

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.mrcodium.pocket-agent.supervisor.plist   # install (+ starts it: RunAtLoad)
launchctl kickstart -k gui/$(id -u)/com.mrcodium.pocket-agent.supervisor                            # runNow (-k: restart if running)
launchctl kill SIGTERM gui/$(id -u)/com.mrcodium.pocket-agent.supervisor                            # end (KeepAlive brings it back: use bootout to stop for good)
launchctl bootout gui/$(id -u)/com.mrcodium.pocket-agent.supervisor && rm …/LaunchAgents/….plist   # remove
launchctl print gui/$(id -u)/com.mrcodium.pocket-agent.supervisor                                   # status (state = running / waiting; pid; last exit code)
launchctl print-disabled gui/$(id -u) | grep '"com.mrcodium.pocket-agent.supervisor" => disabled'   # the user disabled it: a choice
```

Notes. `KeepAlive=true` restarts on every exit (not the `SuccessfulExit` dictionary form, which
would leave a clean exit 0 dead). `launchctl load/unload` are the legacy spellings and still work;
the design uses the domain forms. launchd's PATH is `/usr/bin:/bin:/usr/sbin:/sbin`, so the plist
carries the user's PATH (as the WSL task carries `WSL_ENV` today) and `nodePath` must be the
stable symlink (`/opt/homebrew/bin/node`, `~/.nvm/…/bin/node` through `nvm`'s `default` alias), not
the Cellar path that changes on every `brew upgrade node`. User agents run only in a logged-in
session (the `gui` domain): before login nothing runs, the same limit as per-user tasks on
Windows. A LaunchDaemon (root) is excluded, as a Windows service was.

### Linux: a `systemd --user` unit

`~/.config/systemd/user/pocket-agent-supervisor.service` (suffix `-<8 hex>` for a non-default home):

```ini
[Unit]
Description=Pocket Agent supervisor: keeps Pocket Agent running
# Task Scheduler retries 999 times; systemd's default gives up after 5 starts in 10 s. Never give up.
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=/usr/bin/node %h/.config/pocket-agent/supervisor/supervisor.js
Restart=always
RestartSec=5
# Stopping or restarting this unit ends only the supervisor, never the agent or chats it started.
KillMode=process
KillSignal=SIGTERM
TimeoutStopSec=30
Environment=POCKET_AGENT_HOME=%h/.config/pocket-agent
Environment=PATH=/home/me/.nvm/versions/node/v24.7.0/bin:/usr/local/bin:/usr/bin:/bin
# Never let the OOM killer pick the supervisor before the chats.
OOMScoreAdjust=-500

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload && systemctl --user enable --now pocket-agent-supervisor.service   # install + runNow
loginctl enable-linger "$USER"        # user manager runs from boot to shutdown, not only while logged in
systemctl --user start pocket-agent-supervisor.service                                             # runNow
systemctl --user kill --signal=SIGTERM --kill-whom=main pocket-agent-supervisor.service            # end (Restart=always brings it back)
systemctl --user disable --now pocket-agent-supervisor.service && rm ~/.config/systemd/user/pocket-agent-supervisor.service && systemctl --user daemon-reload   # remove
systemctl --user show -p LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecStart pocket-agent-supervisor.service   # status
```

Notes. `enable-linger` for one's own user is allowed from an active session by the default polkit
policy (`set-self-linger`); on a headless box without an active session it may ask for admin, so
`autostart enable` reports "linger not enabled: Pocket Agent stops when you log out" instead of
failing. With linger the agent runs *before* graphical login, which Windows never did; the secret
store must cope (§3). `KillUserProcesses=yes` in `logind.conf` (some distros) kills everything at
logout except what runs in units; linger plus units are the answer. Distros without systemd
(Alpine, Devuan, some containers) get `supervisionKind() === null` as today: the agent runs when
started, nothing keeps it, `doctor` says so.

### WSL

Unchanged: `wslSupervisorAction()` already makes the Windows task run `conhost --headless wsl.exe
-d <distro> --exec node supervisor.js`, which also keeps the distro from being stopped as idle.
systemd inside the distro (`systemd=true` in `/etc/wsl.conf`) would not keep the VM up by itself,
so the Windows task stays the keeper even where systemd exists; units inside are not used for the
supervisor. Two WSL-only fixes: `lockAddress()` must use `$XDG_RUNTIME_DIR` or `/tmp` when the home
is on DrvFs (`/mnt/c/...`: unix sockets do not work on 9p mounts; detect with `stat -f`/`statfs`
type or a path prefix check), and `processTable()`'s `/proc` reader is fine but `insideWsl()`
should also recognise `WSL_INTEROP` being unset (interop disabled in `wsl.conf`), in which case
`schtasks.exe` is unreachable and supervision must report "not possible from inside this distro".

### How intent maps

| User action | Windows | macOS | Linux |
|---|---|---|---|
| `autostart enable` (`supervision: on`) | `schtasks /Create` | write plist, `bootstrap`, `kickstart` | write unit, `daemon-reload`, `enable --now`, `enable-linger` |
| `autostart disable` (`supervision: off`) | `schtasks /Delete` | `bootout`, delete plist | `disable --now`, delete unit, `daemon-reload` (linger left alone: it is shared) |
| Turned off by the user outside Pocket Agent | task `Disabled` | label in `print-disabled` | `UnitFileState=disabled` or `masked` |
| Missing (accident) | `/Query` fails | plist absent and label not loaded | `LoadState=not-found` |

"Disabled" is reported as `supervisor-task-disabled` and never undone; "missing" is repaired only
when `intent.supervision === 'on'`. Pocket Agent's own off always *removes* (never `launchctl
disable` / `systemctl mask`), so a disabled state is always the user's doing, as on Windows.

## 2. The Guardian's keeper, the mutual watch, and the lock

The Guardian gets the same keeper shape with its own name: label
`com.mrcodium.pocket-agent.guardian[.<hash>]`, unit `pocket-agent-guardian[-<hash>].service`,
command `node <home>/guardian/slot-a/guardian.js --home <home>`, the same `KeepAlive` /
`Restart=always` / `StartLimitIntervalSec=0` / `KillMode=process`. On WSL it is a second Windows
task, `Pocket Agent Guardian WSL <distro>[ <hash>]`, with the action `conhost --headless wsl.exe -d
<distro> --exec node <home>/guardian/slot-a/guardian.js --home <home>`; `ScheduledTask` already
takes the interop path of `schtasks.exe` and a `wslpath -w` converter, and `windowsUser()` already
answers through `whoami.exe`.

The code change that makes this possible is one abstraction. Today `ScheduledTask` has five verbs:
`install(spec)`, `remove()`, `runNow()`, `end()`, `status() → {installed, status?, command?}`. That
becomes a `ServiceManager` interface with four backends, `schtasks`, `schtasks-wsl`, `launchd`,
`systemd`, chosen by a `backend` field, and the Guardian's config stops hard-coding Windows:

```jsonc
// guardian.json, schema 2 (schema 1 still read; it implies backend "schtasks")
{
  "schema": 2,
  "slot": "a", "version": "3.19.0", "home": "/Users/me/Library/Application Support/PocketAgent",
  "nodePath": "/opt/homebrew/bin/node",
  "layout": { "pkgDir": "/opt/homebrew/lib/node_modules/@mrcodium/pocket-agent",
              "binDir": "/opt/homebrew/bin", "cliPath": ".../dist/cli.js" },   // replaces "prefix" (§5)
  "services": {
    "backend": "launchd",                        // schtasks | schtasks-wsl | launchd | systemd
    "userId": "me",                              // DOMAIN\user on Windows; the unix user elsewhere
    "supervisor": { "name": "com.mrcodium.pocket-agent.supervisor", "file": "/Users/me/Library/LaunchAgents/….plist",
                    "exec": { "command": "/opt/homebrew/bin/node", "args": ["…/supervisor/supervisor.js"], "env": { "PATH": "…" } } },
    "guardian":   { "name": "com.mrcodium.pocket-agent.guardian",   "file": "…", "exec": { … } }
  },
  "keyStore": "keychain",                         // dpapi | keychain | secret-service | file (§3)
  "endpoints": ["https://api.pocketagent.app"]
}
```

`install(spec)` renders the plist or unit from `exec` (one template per backend; the XML in
`taskXml()` is the Windows template), and `status().command` is replaced by comparing the rendered
file with the file on disk, which is what `installSupervision()`'s "unchanged" check needs. The
`ensureGuardianTask()` in `supervisor-main.ts` and `register-supervisor-task` / `run-supervisor-task`
in `guardian/main.ts` and `actions.ts` call the interface and need no other change; the brain's
`supervisorTask: {installed, status}` keeps its meaning with `status` set to `disabled` when the
backend reports a user disable.

The mutual watch is unchanged in substance: the supervisor checks the Guardian's *service* once a
minute and puts it back only when `intent.guardian === 'on'`; the Guardian waits 30 s of
`supervisorDownSince` before re-registering a missing supervisor service (at most every 2 min) and
90 s before `runNow` on an existing one (at most every 5 min). One wrinkle: with `KeepAlive` /
`Restart=always` a supervisor that keeps crashing is restarted by the OS every 5–10 s, so the
Guardian sees `supervisor.state` flip between `free` and `held`; `supervisorDownSince` resets each
time and the Guardian correctly stays out of it (the supervisor's own crash is the keeper's job).
One substantive change: `installGuardian()` and `removeGuardian()` today `killTree()` a running
Guardian so the task starts the new code; with a keeper that restarts on death this becomes
`ServiceManager.end()` (`kickstart -k` / `systemctl restart`), which is also what the design
always meant ("never a kill when a restart will do").

The OS lock does the same job on every platform and already works on POSIX: `<home>/.<role>.sock`,
or `os.tmpdir()` when the path would exceed the 104-byte limit; a socket file left by a dead holder
answers `ECONNREFUSED`, is treated as free and removed before listening. Two fixes: normalise the
home with `fs.realpathSync.native` before hashing on every platform (macOS APFS is
case-insensitive by default, and the Windows-only `toLowerCase()` would otherwise let
`~/library/…` and `~/Library/…` hold two agents; `realpath` also makes `/var/folders` and
`/private/var/folders` agree), and prefer `$XDG_RUNTIME_DIR` (0700, tmpfs, per user) over `/tmp`
for the long-path and DrvFs fallbacks. The lock's role for the keepers is exactly as on Windows:
the keeper decides *that* a process runs, the lock decides that only *one* does, and the two never
disagree because the second instance exits at once when the lock is held
(`InstanceLock.acquire` → `held`).

## 3. Secrets: the device credential and the Guardian key

Today: Windows protects both with DPAPI (`secret-store.ts` for the credential, `dpapiProtect` with
the Guardian's own entropy for `key.dpapi`); elsewhere the credential is a 0600 file and the
Guardian key has no implementation at all (`loadGuardianKey` would call PowerShell and return
`null`). `identity.ts` already takes `protect`/`unprotect` as parameters, so the Guardian key only
needs a POSIX pair.

The store becomes a small interface used by both, with a `keyStore` name recorded in
`guardian.json` and a `secretStore` name in `config.json`, so `paired()` (which today checks the
file name `credentials.dpapi` vs `credentials` in three places) becomes
`SecretStore.exists()`:

| Backend | Save | Load | Needs | Fails when |
|---|---|---|---|---|
| `dpapi` (Windows) | as today | as today | nothing | never in practice |
| `keychain` (macOS) | `security add-generic-password -U -s com.mrcodium.pocket-agent -a device -w "$(cat)"` (value via stdin, never argv) | `security find-generic-password -s com.mrcodium.pocket-agent -a device -w` | login keychain unlocked (it is, in a login session, when the keychain password equals the login password) | keychain locked (pre-login, or passwords differ); the ACL dialog if the *caller* changed |
| `secret-service` (Linux) | `secret-tool store --label='Pocket Agent device credential' service com.mrcodium.pocket-agent account device` (value via stdin) | `secret-tool lookup service com.mrcodium.pocket-agent account device` | a session bus and an unlocked keyring (gnome-keyring, KWallet via the portal) | headless, SSH, linger-before-login, no keyring daemon |
| `file` (all POSIX, and WSL) | `<home>/credentials`, mode 0600, home dir 0700 | read | nothing | nothing; see risk |

The Keychain ACL point matters for an unattended agent: an item created by `/usr/bin/security` has
`security` in its trusted-applications list, so later `find-generic-password -w` from the same
user does not prompt, whatever `node` binary calls it. Reading the item from `node` directly
(through a native module) would bind the ACL to that binary and prompt, invisibly, after every
Node upgrade. The same reasoning is why the `security` CLI is the accessor for the Guardian key:
service `com.mrcodium.pocket-agent.guardian`, account `key`, a separate item so the Guardian never
reads the device secret. Items made this way are local to the login keychain (not iCloud
Keychain).

Selection and fallback: setup tries the OS store once (`save` then `load` must round-trip within 5
s, no prompt); on failure it records `file` and says so in `doctor`, `status` and the health note
(`secret-store: file`). A later `pocket-agent secrets use keychain|secret-service|file` migrates.
Linux with linger: the user manager starts before the keyring is unlocked, so `load()` fails at
boot; the runtime treats a failed `load()` as "not paired yet" and retries every 30 s for 10 min
before reporting `not-paired`, and the supervisor's `paired()` must not flap: it reads
`SecretStore.exists()` (the item or file is there), not `load()`.

The fallback's risk, stated plainly: a 0600 file is readable by any process running as the user
and by root, exactly like DPAPI (any same-user process can call `Unprotect`) and like the
Keychain once unlocked. What the file lacks is protection of an *offline copy of the disk*, which
FileVault or LUKS restores. An optional passphrase (`credentials.enc`, scrypt-derived key,
AES-256-GCM) is not offered for the unattended case: nobody is there to type it at boot, and a
"locked until `pocket-agent unlock`" state would make every recovery path wait on a human, which is
the thing this stack exists to avoid. It stays a documented non-goal unless a user asks. On WSL
the file on ext4 is readable from Windows at `\\wsl$\<distro>\…` by the same Windows user, so DPAPI
through interop would add nothing; `file` is the WSL backend.

## 4. Session hosts outside the runtime's tree (no WMI)

What WMI buys on Windows is a parent that is not the runtime, so a job object closing around the
runtime, or `taskkill /T`, cannot reach the host. On POSIX the threats are different: `kill(-pgid)`
(what `killTree` does), SIGHUP from a dying session leader, logind killing a session's processes,
and on Linux systemd killing a unit's cgroup. `outsideLauncher()` already does `spawn(…,
{detached: true, stdio: 'ignore'}).unref()` on POSIX, which is `setsid()` in the child: a new
session, a new process group, no controlling terminal. That already defeats `kill(-pgid)`, SIGHUP
and launchd's kill of the job's process group when a job exits. It does not defeat a cgroup kill,
and the host's parent is still the runtime until the runtime dies (the host is reparented to PID 1
or a subreaper), which is harmless and in fact keeps `insidePocketAgent()`'s ancestry check honest.
A classic double fork is therefore not needed anywhere; `detached: true` is the double fork.

Linux under systemd: the agent is spawned by the supervisor, so it and every host live in the
supervisor unit's cgroup; `systemctl --user restart pocket-agent-supervisor` with the default
`KillMode=control-group` would end every chat. `KillMode=process` on the unit (§1) is the first
line of defence; the second is to start each host as a transient unit, which is the exact
analogue of WMI (the parent is the user manager, the host has its own cgroup, and it shows up in
`systemctl --user` and `journalctl --user`):

```sh
systemd-run --user --unit "pocket-agent-host-$(sha256 "$home:$name" | cut -c1-16)" --collect --quiet \
  --property KillMode=process --property OOMScoreAdjust=-100 \
  --setenv POCKET_AGENT_HOME="$home" -- \
  /usr/bin/node "$pkgDir/dist/session-host.js" --home "$home" --name "$name" --launch --version 3.19.0
```

`outsideLauncher()` uses this when `systemd-run` exists and `$XDG_RUNTIME_DIR/bus` answers (a
`systemctl --user is-system-running` probe cached per process), else the detached spawn. The host's
`spec`, token and environment still travel through `<name>.launch` and `<name>.env.json`, never on
the command line, so the transient unit's `ExecStart` in `systemctl show` leaks nothing. A host
started this way outlives a logout only with linger, which `autostart enable` turns on.

macOS: no cgroups, so the detached spawn is sufficient. `launchctl submit -l <label> -- node …`
would make launchd the parent and is still present through macOS 15 but deprecated; it is kept
as an optional hardening behind a flag, not the default. Two macOS-only behaviours to document for
users rather than code around: a host started from a launchd agent inherits its TCC
"responsible process", so Claude Code in a chat touching `~/Desktop` or `~/Documents` triggers a
Files-and-Folders prompt attributed to `node`, which a headless process cannot answer (the fix is
granting `node` Full Disk Access once in System Settings, and `doctor` should check with a probe
read of `~/Library/Mail` and report); and App Nap does not apply to non-GUI processes, so
`ProcessType=Background` is enough.

Surviving the runtime's death is then the host's existing logic: the orphan rules
(`IDLE_MS` 30 min when idle, `ORPHAN_MAX_MS` 7 days when busy, immediate end when
`desired-state.json` says stopped without `keepChats`), the spool for unacknowledged lines, and
the token handshake when the next runtime reattaches. Nothing in `host-main.ts` or `client.ts`
changes except `hostPipe()` taking the same DrvFs/runtime-dir fallback as the lock, and the
host handling `SIGTERM` (sent by `systemctl --user stop` or `launchctl bootout`) as `host.end`
with the spool flushed, instead of Node's default immediate exit.

## 5. Safe update and rollback on POSIX

Layout. `npm install -g` puts the package at `<prefix>/node_modules/@mrcodium/pocket-agent` on
Windows and `<prefix>/lib/node_modules/@mrcodium/pocket-agent` on POSIX; the command is three shim
files in `<prefix>` on Windows and one relative symlink `<prefix>/bin/pocket-agent →
../lib/node_modules/@mrcodium/pocket-agent/dist/cli.js` on POSIX. Three functions assume the
Windows shape today and must be replaced by one `packageLayout(cliPath)` → `{pkgDir, modulesDir,
binDir, shims[]}`: `prefixOf()` (four `..` from `dist/`; POSIX needs five), `packagePaths(prefix)`
(both the `lib/` and the shim names), and the `shims` list in `safeUpdateLocked` (correctly empty on
POSIX, but the symlink should be set aside and restored the same way so a failed `npm install`
that removed it is undone). `installThenConnect()` already has the `lib/` branch. The Guardian's
config stores `layout` (schema 2, §2) so a native Guardian never derives paths. Prefixes to expect:
Homebrew `/opt/homebrew` (user-writable), nvm `~/.nvm/versions/node/vX.Y.Z` (changes with every
Node version: `doctor` warns when `nodePath` or `cliPath` is under a version directory that is no
longer `nvm`'s default, and `supervisor.json` must be refreshed by `autostart enable` after a Node
upgrade), `/usr` or `/usr/local` (root-owned: `npm install -g` fails with `EACCES`, so `setup`
proposes `npm config set prefix ~/.npm-global` and a `PATH` line), Volta (`~/.volta`, its own image
and shim layout: detected and reported as "updates not managed here", no safe update).

File locking. POSIX renames and unlinks succeed while files are open and binaries run (the process
keeps its inode), so the two Windows hazards vanish: `rename(pkgDir, backup)` cannot fail with
`EBUSY`/`EPERM` because the agent still holds `dist/`, and a `.previous` folder whose Claude Code
binary a session host still runs can be deleted (it stays alive unlinked). The update keeps the
stop-first order anyway (one agent at a time is a lock rule, not a file rule), the two-attempt
retry (harmless), and the "older backup still in use: keep it, write `.previous-<time>`" branch (a
reinstall into the same inode tree is not a problem, but the Guardian's `backups` scan expects the
folder to exist). `ETXTBSY` cannot occur: npm writes into a fresh directory, never over a running
binary. The Guardian's rollback journal (`start → paused → moved → restored → verified`) is renames
and a `--version` run, and needs only `packageLayout`; `statfsSync` and the `/proc`/`ps` process
table already exist for POSIX.

Case and normalisation. Linux paths are case-sensitive and macOS APFS is case-insensitive but
case-preserving by default (and can be formatted case-sensitive), so the rule is: never fold case
on POSIX, always `realpath` before hashing or comparing (lock addresses, service names, `taskName`,
`guardianTaskName`, the `pkgDir` comparison in `rollback.ts`), and compare `nodePath` by `realpath`
too (`/opt/homebrew/bin/node` is a symlink into the Cellar). Permissions: every file the stack
writes already uses `0o600`; `<home>` itself must be created `0o700` (today `mkdirSync(home,
{recursive: true})` takes the umask), and `chmod 700` applied once by `setup` and `doctor` on
existing homes.

## 6. A native Guardian binary (future)

Why: the one failure the Node-based Guardian cannot survive is Node itself going missing or
breaking (uninstalled, `nvm` switched, Homebrew upgrade half done). A single static binary with no
runtime dependency closes that, and can report a new condition, `node-missing`, that no present
component can.

Already portable, by design, and implementable from the files alone (a native Guardian reads and
writes the same files, in the same formats, and the TypeScript tests become shared fixtures):

- `guardian/brain.ts`: pure `observe(mem, snapshot) → mem`, `decide(mem, snapshot) → {actions,
  condition, note}`, `TIMING`, `olderThan`, `crashLoop`, `verifiedBackup`. The 22 brain tests
  are exported as `brain-fixtures.json` (snapshot + memory in, decision out) and both
  implementations run them.
- `guardian/config.ts` (`guardian.json` schema 1 → 2), `guardian/paths.ts` (every file under
  `<home>/guardian/`), `desired-state.ts`, `intent.ts`, `supervisor-config.ts`: JSON files, atomic
  write by `rename`.
- `instance-lock.ts`: connect to the pipe or socket, read one JSON line `{role, pid, version,
  since}`; `ENOENT`/`ECONNREFUSED` means free; a timeout means unresponsive; a stale socket file is
  removed only after nobody answered.
- `guardian/fingerprint.ts`: sha256 over `package.json`, every regular file of `dist/` in sorted
  order, and `node_modules/.package-lock.json` if present, each as `rel\0bytes\0`; `versionRuns` =
  `node cli.js --version` prints exactly the version.
- `guardian/rollback.ts`: the journal file and its five steps, under the `update` lock.
- `guardian/identity.ts` and `packages/protocol/src/guardian*.ts`: Ed25519, signature over the
  exact JSON text, `ts` strictly increasing per process, 24-char base64url nonce, the
  `RevocationLatch` (two revocation answers at least 60 s apart, anything else resets), heartbeat
  every 60 s or on condition change, `/guardian/heartbeat`, `/agent/guardian/key`.
- `guardian/actions.ts`: `verifyAction` rules (pinned `keyId` → key, `v: 1`, UUIDs, this
  `deviceId` case-insensitively, lifetime ≤ 2 min + 5 s, future skew ≤ 5 min, the action list), the
  fsynced `actions.jsonl` journal with `started` on disk before any action runs, result
  retry/ack/drop semantics (`409` acked, `404/410` dropped, one day then given up), the long-poll
  (`/guardian/actions/poll`, 25 s hold, backoff 5 → 60 s), the health schema in
  `GuardianHealth` (schema 1).
- `guardian/redact.ts` and `diagnostics.ts`: the redaction corpus becomes a shared fixture too.

What must change first, in the TypeScript, so the native build has a stable target: the
`ServiceManager` interface and `guardian.json` schema 2 (§2), `packageLayout` (§5),
`SecretStore` with `keyStore` (§3), and `paired()` through `SecretStore.exists()`. Those are
also the changes the TS Guardian needs for macOS and Linux, so nothing is done twice.

Native specifics. Process table: `/proc` on Linux, `sysctl KERN_PROC` or `ps` on macOS,
`CreateToolhelp32Snapshot` plus `QueryFullProcessImageName` on Windows (command lines through
`NtQueryInformationProcess`, or keep the PowerShell CIM call as a subprocess; the Guardian only
uses the table to spot a running update). Secrets: DPAPI through `CryptProtectData` (Rust `windows`
crate, Go `golang.org/x/sys/windows`); Keychain through the `security` CLI as a subprocess (keeps
the ACL argument of §3 true) or `Security.framework` once the binary is Developer ID signed with a
stable designated requirement; libsecret over D-Bus (pure Rust `secret-service`, pure Go
`go-keyring`; no C). Services: `schtasks.exe`, `launchctl`, `systemctl` as subprocesses, as today.
Disk free: `statvfs` / `GetDiskFreeSpaceEx`. TLS with the system trust store (`rustls-platform-verifier`
or Go's default). Language: Rust gives a 2–4 MB binary, no GC and the nicest FFI; Go gives
8–12 MB, `CGO_ENABLED=0` static builds for all six targets from one Linux CI job, and pure-Go
libraries for everything above. The recommendation is Go for the first native Guardian (one
maintainer, cross-compilation without a Mac or a Windows box for the build step), with the brain
and the protocol in a package that a Rust port could later share fixtures with.

Signing and notarization. The release manifest (G3: `{version, sha512}` signed with the release
key, pinned in the Guardian) is the integrity check on every platform, and the two-slot
self-update (G4) switches slots only after the hash matches and the new binary answers `status`.
OS-level signing is for the OS gatekeepers, not for us. macOS: Developer ID Application
certificate, hardened runtime, notarization; `rcodesign sign --p12-file dev-id.p12
--code-signature-flags runtime guardian && rcodesign notary-submit --api-key-file key.json
--staple guardian` works from Linux CI (no Mac needed; `codesign`/`notarytool` on a Mac are the
Apple-native equivalent). A file written by our own updater carries no quarantine attribute, so
Gatekeeper would not block an unsigned binary, but an unsigned (or ad-hoc, per-build) signature
makes the Keychain ACL identity change every release, which is the §3 prompt problem; signing
with a stable identity is what makes a native Keychain accessor viable. Apple Developer Program:
USD 99/year. Windows: Authenticode (an OV certificate, or Azure Trusted Signing at about USD
10/month); the binary is never downloaded by a browser so SmartScreen does not see it, but
Defender's heuristics flag unsigned Go/Rust binaries often enough that signing is required
before shipping. Linux: no OS signing; the manifest suffices. Code copied into
`<home>/guardian/slot-b/` must keep `0o755` and, on macOS, keep its signature (plain `copyFile`
preserves it; stripping xattrs does not matter for a signature embedded in the Mach-O).

## 7. Phased plan, tests, risks

Sizes: small ≤ 1 day, medium 2–4 days, large 1–3 weeks, each including its tests.

| Phase | Scope | Size | Where it is tested |
|---|---|---|---|
| **P0 Groundwork** (no behaviour change on Windows) | `realpath` normalisation; `packageLayout`; `ServiceManager` interface with the `schtasks` backend extracted from `ScheduledTask`; `SecretStore.exists()` and the `keyStore`/`secretStore` fields; `guardian.json` schema 2 with schema 1 read; `mkdir 0700`; brain and redaction fixtures exported as JSON | medium | vitest on a `windows / ubuntu / macos` matrix (the suite is platform-neutral already; 889 tests); the P0 e2e (20) and Guardian e2e (13) on the Windows PC as the regression gate |
| **L1 Linux supervision + hosts** | `systemd` backend; `autostart enable/disable` writes the unit, linger; hosts as transient units with the detached fallback; DrvFs/runtime-dir socket fallback; `doctor` checks | medium | `ubuntu-latest` runner (`systemctl --user` works for the `runner` user with `XDG_RUNTIME_DIR=/run/user/1001`; if a runner image regresses, the same job runs in a `--privileged` systemd container, e.g. `jrei/systemd-ubuntu`); scenarios: supervisor killed, unit deleted, unit disabled by hand (must stay off), `systemctl --user restart` with a chat running (chat survives), logout simulation (`loginctl terminate-user` with and without linger) |
| **L2 Linux secrets** | `secret-service` backend, `file` default, migration command, pre-unlock retry | small | the runner has no keyring daemon: start `gnome-keyring-daemon --unlock` with an empty password under `dbus-run-session` for the round-trip test; `file` paths in unit tests |
| **L3 Linux Guardian** | Guardian unit, mutual watch through `systemctl --user`, rollback with the `lib/` layout, Guardian key in the chosen store | medium | the 13 G1 scenarios re-run under systemd (fake backend as today), plus the G2 security tests |
| **M1 macOS supervision + hosts** | `launchd` backend, plist rendering, `print-disabled`, PATH carried, TCC probe in `doctor` | medium | `macos-14` runner (arm64): `launchctl bootstrap gui/$(id -u)` is available because the runner itself is a logged-in user's process; the same scenario list as L1 minus linger; also a `brew upgrade node`-style test that swaps the Cellar symlink target and checks nothing breaks |
| **M2 macOS Keychain** | `keychain` backend through `security`, fallback, ACL round-trip under a fresh keychain | small–medium | on the runner: `security create-keychain -p '' test.keychain && security unlock-keychain -p '' && security list-keychains -s test.keychain login.keychain`; assert no prompt (a prompt makes the command hang: 5 s timeout = fail) |
| **M3 macOS Guardian** | as L3 on launchd | medium | the 13 + G2 on `macos-14` |
| **W1 WSL Guardian** | `schtasks-wsl` service descriptors for the Guardian, interop checks, DrvFs fallback | small–medium | the Windows PC with an Ubuntu distro only: GitHub's Windows runners cannot run WSL 2 (no nested virtualisation); the e2e is a documented manual run with the same fake backend |
| **N1 Native Guardian** | Go binary passing the brain and redaction fixtures, the lock, health, heartbeat, poll and actions against the real API in CI; `node-missing`; signing pipeline (`rcodesign`, Authenticode) | large | all three runners run the fixtures and a two-process test (TS supervisor + native Guardian) ; the Windows PC runs the full e2e |
| **N2 Native self-update** | two-slot switch driven by the signed manifest, `status` self-test, slot rollback | medium | fixture manifests signed with a test key (`test-action-keys.json`-style file for the release key) |

Order: P0 → L1 → L2 → L3 (Linux first: the cheapest CI, and the most users who run agents on a
box they are not sitting at), then M1 → M2 → M3, W1 whenever a WSL user needs the Guardian, N1/N2
after at least one POSIX Guardian has been live for a while, so the contract it must match has
stopped moving.

Risks and what the plan does about them:

- **Node path drift** (`nvm use`, `brew upgrade node`, Volta): the keeper runs a `nodePath` that no
  longer exists and the supervisor never starts; the Guardian (TS) is dead for the same reason.
  Mitigations: stable symlink paths, `doctor` warnings, `autostart enable` re-run by `update`, and
  ultimately N1.
- **systemd start limits**: forgetting `StartLimitIntervalSec=0` turns a crash loop into a
  permanently `failed` unit that `Restart=always` will not touch. It is in the template and in a
  unit test that parses the rendered file.
- **Linger policy**: polkit may refuse `enable-linger` on headless systems; reported, never fatal.
  **`KillUserProcesses=yes`**: covered by units; the detached-spawn fallback is not covered, and
  `doctor` says so when it sees that setting.
- **Secret store availability pre-login**: the §3 retry and `exists()`-based `paired()`; a health
  note when the runtime is waiting on the store.
- **Keychain prompts**: only the `security` CLI touches items; a timeout treats a hidden prompt
  as failure and falls back to `file` with a visible warning rather than hanging the agent.
- **macOS TCC**: a headless `node` is silently denied access to protected folders; documented,
  probed by `doctor`, never worked around.
- **GitHub runner limits**: no WSL on Windows runners, `systemd --user` and `launchctl gui/`
  availability depend on the image; each has a stated fallback (container, `user/$UID` domain, the
  Windows PC).
- **WSL clock skew after Windows sleep**: signed heartbeats and actions are refused beyond 5 min of
  skew until the distro's clock catches up; the Guardian logs `issued in the future` and the
  health shows it; a `hwclock -s` needs root, so this is reported, not fixed.
- **Case-insensitive volumes**: handled by `realpath`; a test creates the home through two
  spellings on macOS and asserts one lock address.
- **Native parity drift**: the fixtures are the contract; a CI job fails when the TS and Go
  implementations disagree on any fixture, and the protocol package's Zod schemas are the
  single source for health and action shapes.
