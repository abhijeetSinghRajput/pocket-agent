# Go Guardian (port in progress)

A compatible port of the Node Guardian (`apps/local-agent/src/guardian/`). The TypeScript code is the
behavioural reference; `packages/guardian-contract/fixtures/` is the shared contract (`go test ./...`
must pass every fixture). The supervisor and runtime stay Node.

Layout (package ownership, so parallel work does not collide):

- `internal/js`: JavaScript-compatible semantics (toLowerCase, UTF-16 length/slice/sort, JSON.stringify,
  Date.parse ISO subset, Number(), lenient base64).
- `internal/brain`, `internal/sig`, `internal/redact`, `internal/winpath`, `internal/names`,
  `internal/fingerprint`, `internal/state`, `internal/journal`: pure rules, each checked by
  `internal/contract` against the fixtures.
- `internal/platform/...`: OS edges (Windows first: DPAPI, named-pipe locks, Task Scheduler, process
  table, capped HTTP). Interop-tested against the Node modules.
- `internal/guardian`: the runtime (main.ts loop, identity.ts heartbeats and revocation, trust.ts,
  actions.ts, repairs.ts with install-core.ts, rollback.ts, diagnostics.ts, config.ts). Every OS effect
  goes through `guardian.Platform` (locks, Task Scheduler, process table, DPAPI, execFile, disk), which
  the `internal/platform` packages satisfy with thin adapters; tests use fakes and httptest APIs.
- `cmd/guardian`: the binary (`--home`, `--self-test [--home]`, `--version`). On Windows
  `platform_windows.go` adapts `internal/platform` to `guardian.Platform`; other OSes refuse to run
  (exit 2, "not supported yet"). `--self-test` takes and frees a lock on a scratch name, queries a
  task that does not exist, checks DPAPI refuses a malformed blob, reads the process table and
  disk, runs itself through ExecFile; with `--home`, it also reads that home's lock states, task
  statuses and key (nothing changes). `TestRealRun` (skipped with `-short`) runs the built binary
  on a temp home against a local fake API: real lock, tick, heartbeat and a signed status action.

Node recovery (provision-runtime, docs/guardian-node-runtime.md §6b): `internal/guardian/provision.go`
(download capped to the pinned size, sha256, zip unpack under the archive root only, Authenticode
fail closed, `node --version`, the ordered switch with confirm/put back, the automatic node-missing
trigger) and `internal/platform/authenticode`. `TestRealProvisionFromALocalZip` (cmd/guardian)
provisions this PC's real node.exe from a locally built zip, with no network.
