# internal/platform: the Go Guardian's OS edges (Windows, Linux, macOS)

Each package reproduces one Node module's on-disk and on-wire behaviour, so a Go Guardian and the
Node runtime, supervisor and CLI interoperate. Build tags `windows` and `unix` (`linux`/`darwin`
where they differ); `GOOS=linux|darwin go build ./...` passes and `go test ./...` passes on
Windows and Linux. macOS is built and unit-tested with command fakes only (no Mac here).

| Package    | Node reference                                   | Mechanism                                              |
| ---------- | ------------------------------------------------ | ------------------------------------------------------ |
| `dpapi`    | `secret-store.ts`, `guardian/identity.ts` keys   | `CryptProtectData`/`CryptUnprotectData` (x/sys)        |
| `pipelock` | `instance-lock.ts`, `pipeHeld`                   | named pipe (Windows); unix socket (POSIX)             |
| `schtasks` | `scheduled-task.ts`, `guardian/install.ts`       | `schtasks.exe` + task XML (as Node)                    |
| `proc`     | `proc.ts`                                        | Toolhelp + `NtQueryInformationProcess`, `taskkill.exe`; `/proc` (Linux); `ps` (macOS) |
| `keeper`   | `keepers/*.ts` (xplat-supervision), `scheduled-task.ts` | `systemctl --user`, `crontab`, `launchctl`; `schtasks` adapter |
| `keystore` | `secret-store.ts`, `identity.ts` protect pair, design §3 | `/usr/bin/security`, `secret-tool`, 0600 file; DPAPI |
| `httpcap`  | `identity.ts` `readBodyCapped`/`readJsonCapped`  | `net/http`                                             |
| `disk`     | `statfsSync(home)` in `main.ts`/`diagnostics.ts` | `GetDiskFreeSpaceW` (as libuv); `statfs` (POSIX)       |

Naming rules (`lockAddress`, `taskName`, `guardianTaskName`, `windowsSupervisorAction`,
`guardianAction`) are not here: they belong to the pure packages and are passed in
(`pipelock.AddressFunc`, a task name string).

## Interop tests

`interop/interop.test.ts` drives `interop/probe` (a test-only command) against the real TS modules:

```
pnpm install --frozen-lockfile && pnpm build:packages
apps/local-agent/node_modules/.bin/tsx apps/guardian-go/internal/platform/interop/interop.test.ts [--only=dpapi,lock,task,proc,disk,http]
```

Temp homes only; one task named `PA Go interop test <hex>`, deleted at the end. Result on this PC
(27 Dec 2026): 142 checks, all pass. Plus `go test ./internal/platform/...`. After the POSIX work the
dpapi, lock, proc, disk and http sections were re-run (Node 24 type stripping, staged sources):
121 checks, all pass.

`interop/posix.test.ts` is the Linux counterpart, run inside WSL Ubuntu 26.04 (Go 1.27.5 and
Node 24 in the user's home, no root):

```
apps/guardian-go/internal/platform/interop/posix-run.sh [--only=lock,proc,disk,http,store,keeper]
```

It stages main's `instance-lock.ts`, `proc.ts`, `secret-store.ts`, `guardian/identity.ts` and
xplat-supervision's `instance-lock.ts` and `keepers/*`, and runs them with
`node --experimental-transform-types`. One unit `pocket-agent-guardian-<hash>.service` and one
crontab line with a unique marker are made and removed; the crontab is checked to be as before;
`loginctl` is faked (linger is never asked for). Result (27 Dec 2026): 462 checks, all pass:

- **Locks.** All 4 roles × {main, xplat names} × {short home, long home (temp-folder fallback)}:
  each side sees the other; 8 concurrent queries and a silent client; a SIGKILLed holder (Go or
  Node, in its own process) leaves its socket, which both call free (ECONNREFUSED) and both take
  over; release removes the socket. Ten malformed holders are classified alike. A regular file at
  the address is replaced by both; a folder is taken and removed by neither.
  `PrivateRuntimeDir` = `lockRuntimeDir`, `OnDrvFs` = `onDrvFs`.
- **proc.** Same rows, parents and command lines as `processTable()` (including spaces, quotes
  and non-ASCII). `isAlive` matches.
- **disk, http.** As on Windows.
- **store.** `<home>/credentials` both ways, 0600, blank = none. The Guardian key with the file
  backend: `identity.ts` with a pass-through protect pair, and Go, load and sign each other's
  keys, and the signatures are identical.
- **keeper.** `keeperName` for 3 backends × 2 roles, through a symlinked home too. Unit, crontab
  line and plist are byte-identical for two specs (spaces, `%`, `$`, quotes, non-ASCII, ICU env
  order). systemd for real: Go install → Node status/isCurrent; end → Restart=always gives a new
  pid; stop/runNow; a user `disable` and `mask` are reported as disabled by both; Go refuses the
  mask unless explicit; install/remove across sides. cron for real: the same, a commented-out line
  being the user's off. launchd through a fake `launchctl` on PATH: the same calls, plist and
  state after each verb, and a user disable refused unless explicit.

The Secret Service backend is tested for real by `TestRealSecretService`
(`PA_REAL_SECRET_SERVICE=1`), under `dbus-run-session` with `gnome-keyring-daemon --unlock` and
`secret-tool` from `apt-get download` + `dpkg -x` (no root). The Keychain backend has command
fakes only.

## Formats the porter must know

- **DPAPI text.** Every `*.dpapi` file is `base64(blob)`: standard alphabet, padded, no newline.
  The scope is CurrentUser. The blob has no description. The flag is `CRYPTPROTECT_UI_FORBIDDEN`.
  The entropy is the UTF-8 bytes of a fixed string:
  - `pocket-agent-guardian-key-v1` for `guardian\state\key.dpapi`;
  - `Pocket Agent-device-secret-v1` for `<home>\credentials.dpapi`;
  - the integrations use their own.

  Node's unprotect trims PowerShell's output, so `UnprotectText` trims too. Plain text through
  PowerShell's stdin is only exact for ASCII; every caller passes ASCII.

- **key.dpapi is double base64.** The protected plain text is the base64 _text_ of the 48-byte
  PKCS#8 DER (`302e020100300506032b657004220420` + seed), not the DER bytes.
- **key.pub** is base64 SPKI DER (44 bytes), with no newline.
- **Atomic writes.** Both key files are written as `<file>.tmp` (0600), then renamed.
- **key.registered.** Making a pair removes it. The runtime writes it as
  `<ISO>\n<pub>\n`.
- **credentials.dpapi** is written in place, not atomically. An empty or missing file reads as no
  secret. The Node Guardian never decrypts it: it only checks that the file exists (`paired`). It
  deletes it on a proven device revocation.
- **Lock line.** The holder writes `JSON.stringify({role,pid,version,since})+"\n"`. `since` is
  `Date.now()` in ms. The server then closes its end.
  - Close the handle; do not call `DisconnectNamedPipe`, which drops unread bytes.
  - A query is `held` only if the first line is an object whose `pid` passes `Number.isInteger`.
    The other fields are not checked. Anything else, or the end of the stream before `\n`, or the
    timeout (default 2 s), is `unresponsive`.
  - No such pipe is `free`. The client maps `ERROR_FILE_NOT_FOUND`, `ERROR_PATH_NOT_FOUND`,
    `ERROR_INVALID_NAME` and `ERROR_BAD_PATHNAME` to free (libuv's ENOENT), and
    `ERROR_CONNECTION_REFUSED` to free too. A busy pipe is waited for. Everything else is
    unresponsive.
  - On acquire, `ERROR_ACCESS_DENIED` (or `ERROR_PIPE_BUSY`) with `FILE_FLAG_FIRST_PIPE_INSTANCE`
    is libuv's EADDRINUSE. The holder is then queried and reported, never taken over.
  - The Go server always creates the next instance before handing a connected one off. The name
    therefore never has zero instances that another process could grab.
- **Task XML.** It must be byte-identical to `taskXml`, including the StartBoundary quirk: the
  local `2026-01-01T00:00:00` is written as its UTC time with no zone.
  - The file on disk is UTF-16LE with a BOM, in a fresh temp folder.
  - The commands are `schtasks /Create /TN n /XML f /F`, `/Run`, `/End` and `/Delete /F`.
  - `status` makes two calls: `/Query /XML`, read with a regex for Command and Arguments; then
    `/Query /FO CSV /NH`, whose third column is the status. That column is **localised**, and
    "Disabled" is matched with `/disabled/i`, as in `actions.ts`.
  - Exit code 1 when the tool can't run or times out (30 s).
- **Process table.** Rows are `{pid, ppid, cmd}`, with `cmd` "" when unreadable.
  - Same pids and parents as WMI.
  - The command lines match WMI exactly for ASCII.
  - WMI-through-PowerShell turns every non-ASCII character into `?` or U+FFFD. Go returns the real
    text, so a consumer's regexes see more correct input.
  - It takes about 15–60 ms; PowerShell takes 0.9–2.6 s.
- **isAlive.** It uses libuv's `OpenProcess(TERMINATE|QUERY_INFORMATION|SYNCHRONIZE)`.
  `ACCESS_DENIED` counts as alive (EPERM). Otherwise it is alive iff the exit code is
  `STILL_ACTIVE`.
- **Capped body.**
  - A Content-Length above the cap is refused before anything is read; exactly the cap is
    allowed.
  - The stream is cut at cap+1.
  - JSON parsing is strict: a BOM, trailing data or invalid JSON gives `ok=false`.
  - One known difference: Go's transport removes Content-Length when it decompresses gzip itself.
    Only the stream cap applies then; Node's fetch checks the compressed length.

## Node and PowerShell dependencies that remain (listed, not ported)

- **`rollback.ts` `versionRuns` and `install-core.ts` `installedVersion`.** Both run
  `<nodePath> <prefix>\node_modules\@mrcodium\pocket-agent\dist\cli.js --version` (timeouts
  20 s / 60 s, output trimmed and compared). Every rollback verification and update check needs
  Node.
- **`install-core.ts`.**
  - `findNpmCli(nodePath)` looks for `<dir(node)>\node_modules\npm\bin\npm-cli.js` or
    `<dir>\..\lib\node_modules\npm\bin\npm-cli.js`.
  - `npmCliInstall` runs `node npm-cli.js install -g <spec> --prefix <prefix> --no-fund
--no-audit --loglevel=error --ignore-scripts [--registry=]` with
    `npm_config_update_notifier=false` and a 15-minute limit.
  - `safeInstallPackage` is used by `repairs.ts` (reinstall, update) and by the rollback.
- **The supervisor is `node supervisor.js`.** Its task action is
  `conhost.exe --headless <node> <supervisor.js> [--home]`. The Guardian starts it only through
  `schtasks /Run`. It restores `supervisor.js` by copying it.
- **The Guardian's own task action today is
  `conhost.exe --headless <node> <home>\guardian\slot-a\guardian.js --home <home>`.**
  `trust.ts` `checkTaskAction` also accepts the native shape
  `<home>\guardian\slot-a|slot-b\guardian.exe --home <home>` (fixture `check-task-action`), so the
  supervisor's `ensureGuardianTask` restores a Go Guardian's task too.
- **`taskkill.exe /PID n /T /F`.** Used by `killTree` (install/remove on the CLI side). Ported as an
  exec of the same tool.
- **`actions.ts` `callLocalAgent`.** HTTP to `127.0.0.1:<ingest.json port>` with the
  `x-pocket-agent-token` header (`POST /shutdown`). Plain `net/http`, not ported here.
- **`session-host/protocol.ts` `liveHosts`.** It uses `process.kill(pid,0)` (`proc.Alive`) plus a
  bare pipe connect (`pipelock.HeldAt`) on each `hosts\*.json` pipe.
- **`diagnostics.ts`.** It also uses `dns.lookup` (`net.DefaultResolver.LookupHost`, which uses
  the OS resolver on Windows), `os.platform()/release()/arch()`, and `os.userInfo().username` in
  `redact.ts`.
- **PowerShell is no longer needed by the Guardian itself** once these packages are used. The
  runtime and CLI keep it for their own DPAPI and process tables.

## POSIX formats and decisions

- **Lock.** `<home>/.<role>.sock` (the address is the caller's, as on Windows). Connect errors:
  ENOENT or ECONNREFUSED are free, anything else is unresponsive.
  - Acquire on EADDRINUSE queries first. Held or unresponsive is reported. Free means a socket file
    nobody answers on: it is `unlink`ed (never a folder: `rmSync` without `recursive`) and listened
    on again, two attempts in all.
  - The holder writes the line, then half-closes (`end()`). It keeps the connection until the
    client closes, at most 10 s.
  - A socket outside the home is touched hourly (xplat `keepFresh`). Release closes, then unlinks.
  - `PrivateRuntimeDir` and `OnDrvFs` are xplat's helpers for the naming rule. That rule stays in
    `names`.
- **keeper.** keepers/*.ts verb for verb, byte for byte. `Install(spec, explicit)` refuses the
  user's own off (mask, launchctl disable, commented crontab line) unless explicit.
  `Status.Disabled` covers every backend's user off: `UnitFileState` disabled/masked, a mask link,
  `print-disabled`, `#`, and the task's `/disabled/i`.
  - Env keys are sorted by ICU root collation, as `localeCompare` sorts them (`_` < digits <
    letters, lowercase first), not by bytes. A test checks this against Node.
  - `SystemdService.Linger` (default true, as Node) can be turned off. The probe turns it off.
  - `Name` is `keeperName`, with realpath through `filepath.EvalSymlinks`.
  - `Task` puts `schtasks.Task` behind the same interface. Env is not carried: the task XML has none.
- **keystore** (§3). Items: `com.mrcodium.pocket-agent`/`device`, and
  `com.mrcodium.pocket-agent.guardian`/`key` (labels "Pocket Agent device credential" and
  "Pocket Agent Guardian key").
  - The Guardian key keeps identity.ts' files. `key.dpapi` holds what the backend's protect
    returned:
    - DPAPI: as today;
    - file: the base64 PKCS#8 text, 0600;
    - keychain / secret-service: a reference, `<backend>:<service>/<account>`. The key is the
      item.
  - `LoadGuardianKey` reads any of them. `ResetGuardianKey` also clears the item.
  - The device store is `<home>/credentials` (file, as secret-store.ts) or the item. `Exists`
    never reads the secret: `find-generic-password` without `-w`, or `secret-tool search`, whose
    attributes come on stderr.
  - `Select` round-trips a probe item within 5 s per call, else picks `file` and gives the reason.
  - Keychain writes go through `security -i` on stdin: the doc's `-w "$(cat)"` would put the
    secret on security's argv. Values are limited to printable ASCII with no quotes or spaces.
  - Secret Service: `secret-tool store --label=… service … account …`, with the secret on stdin.
    `lookup`, and `clear`. secret-tool over D-Bus, not a Go D-Bus client (§6 mentions
    `go-keyring`): no new dependency, and the same mechanism the TS backend will use.

## Open questions

- The format of `key.dpapi` for the keychain and secret-service backends (the reference above),
  and whether `file` should rename it (it holds no DPAPI). The doc only says "a POSIX pair".
- The Linux Guardian item's attributes (§3 names only the Keychain one; the same service/account
  is used).
- `security -i` versus `-w` on argv: needs a Mac run, including no prompt under a fresh keychain
  (M2).
- `Exists` on a locked Secret Service collection: is `search` enough before unlock, with no
  prompt? Not tested (only an unlocked keyring).

## Gaps

- **macOS.** Nothing has run on a Mac.
  - `proc` uses `ps`, as Node does, not sysctl. Its parser is tested against Linux `ps`.
  - launchd and Keychain have fakes only.
  - `CanonicalHome` uses `EvalSymlinks`. That does not fold case on APFS, which
    `realpathSync.native` may do (not verified).
- **proc.** Invalid UTF-8 in `/proc/<pid>/cmdline` becomes one U+FFFD per byte. Node's decoder
  folds a truncated sequence into one.
- **Merge with guardian-go.** `internal/contract` passes on Linux when merged with branch
  guardian-go at 3281a57e. `internal/guardian` fails there: its tests assume Windows (task,
  `supervisor.json`, npm). That package is not owned here.
- `schtasks` keeps Node's localisation weakness and decodes stdout as UTF-8 like Node, so a
  non-ASCII path in a task action comes back mangled on both sides. The COM Task Scheduler API
  would fix both, but would stop being "the same mechanism".
- `pipelock` creates the pipe with the default security descriptor, as libuv does.
  `PIPE_REJECT_REMOTE_CLIENTS` is added. The client asks for SECURITY_IDENTIFICATION only.
- `httpcap` does not reproduce Node's lenient `Number()` parsing of a malformed Content-Length:
  Go's transport rejects such responses outright.
- `x/sys` is pinned at v0.30.0, the newest release that keeps `go 1.22` in go.mod. Bump it when
  the module's Go version moves.
