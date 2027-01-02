# Pinned Node runtime for recovery (`runtimes` + `provision-runtime`)

Status: contract and API built on `guardian-runtimes-manifest` (27 Dec 2026), off by default
(behind `GUARDIAN_ACTIONS_ENABLED` and `GUARDIAN_ACTIONS_DEVICES`). The Go Guardian carries out
the repair; the TypeScript Guardian accepts and checks the envelope and then refuses to run it
(it runs on the very Node it would replace).

Background: handoff §5 ("Node recovery without Node"), feasibility R1/R2 (failures F1 Node
uninstalled, F2 Node changed, F3 `nodePath` moved). A native Guardian survives F1–F3 itself but
can't restart anything: the supervisor and runtime are Node. This repair brings Node back.

## 1. What the manifest says

The signed release manifest (`GET /releases/manifest`, release key `gr-*`) gets an optional
top-level `runtimes` list, after `releases`:

```jsonc
{"kind":"release-manifest","v":1,"package":"@mrcodium/pocket-agent","issuedAt":"…",
 "releases":[…],
 "runtimes":[{
   "node":"24.12.0",                 // official release only: ^\d{1,3}\.\d{1,3}\.\d{1,3}$
   "platform":"win32",               // win32 | linux | darwin
   "arch":"x64",                     // x64 | arm64
   "url":"https://nodejs.org/dist/v24.12.0/node-v24.12.0-win-x64.zip",
   "sha256":"<64 lowercase hex>",    // of the archive, as SHASUMS256.txt lists it
   "size":31234567,                  // exact bytes, 1 … 200 MiB
   "publishedAt":"2026-12-27T00:00:00.000Z",
   "withdrawn":false
 }]}
```

Rules (protocol `RuntimeEntry`, Guardian `verifyRuntimeEntry`, fixture `select-runtime`):

- **One URL per build.** `url` must equal `nodeRuntimeUrl(node, platform, arch)`:
  `https://nodejs.org/dist/v<node>/node-v<node>-<win|linux|darwin>-<arch>.<zip|tar.gz>`. No other
  host, scheme, mirror or file. Zip on Windows; `.tar.gz` elsewhere (not `.tar.xz`: Go's standard
  library has no xz). The URL is redundant on purpose: the Guardian recomputes it and refuses a
  mismatch, so the API can't be talked into another host, and it's still in the signed text the
  owner can read.
- **Trust comes from the signature and the sha256, not the host.** The pinned host is defence in
  depth (and keeps downloads off attacker-chosen servers). TLS is normal system TLS.
- **Unique** per (node, platform, arch). At most 48 entries (newest `publishedAt` first), so with
  200 releases the signed text stays far below 64 KB.
- **Empty means absent.** The API leaves `runtimes` out while there are none, so the signed text is
  byte-for-byte the shape every released Guardian was built against (an integration test checks the
  key list).
- **Checked on use, entry by entry.** `verifyManifest` doesn't look at `runtimes` (unchanged code).
  `manifestRuntimes` refuses the whole field only if it isn't a list or is longer than 48. A bad
  entry, or a (node, platform, arch) listed twice, is skipped and logged, never trusted. A broken
  runtime entry can never block a reinstall or update.

### Backward compatibility (evidence)

- Today's TS Guardians (3.18.x) `JSON.parse` the verified text and validate only `v`, `kind`,
  `package` and `releases`. Unknown top-level fields are kept and ignored: the existing fixture case
  `verify-manifest / ok: unknown fields kept`.
- The new cases in `verify-manifest` (all `ok: true`, produced by the **unchanged**
  `verifyManifest`): `ok: with runtimes`, `ok: the API order (runtimes after releases)`,
  `ok: empty runtimes`, `ok: runtimes not a list is not checked here`,
  `ok: a bad runtime entry is not checked here`.
- The signed text still starts with `{"kind":"release-manifest",`, the release signer's domain
  check.
- Old Guardians receive `provision-runtime` only if someone queues it. They answer
  `unknown action "provision-runtime"` (a trusted refusal, reported as refused). Nothing runs.

## 2. How entries are added (admin, append only, audited)

Same pattern as releases (`routes/guardian-repairs.ts`), `isAdmin` + trusted origin, 10/min:

- `POST /admin/runtimes` `{node, platform, arch, sha256, size, publishedAt, url?}`.
  - `url` is optional. If given, it must be the canonical one (else 400 `invalid_url`). The stored
    URL is always computed.
  - `withdrawn` and unknown fields are refused (400).
  - The same entry again: 200. Same (node, platform, arch) with other details: 409
    `runtime_exists`. A listed runtime never changes.
  - Audited `runtime.added`, target `runtime`: node, platform, arch, url, sha256, size,
    publishedAt.
- `POST /admin/runtimes/:node/:platform/:arch/withdraw`: marks it withdrawn (kept in the manifest,
  never deleted), audited `runtime.withdrawn` once. Re-adding doesn't revive it. Unknown: 404.
- Either clears this instance's manifest cache. Other instances rebuild within 60 s.

The API never downloads Node. The operator takes `sha256` and `size` from nodejs.org's
`SHASUMS256.txt` (and its GPG signature, checked by hand) and the file itself.

**Existing gap (not fixed here):** the releases already in production were inserted directly into
the database, so `release.added` audit rows don't exist for them. Runtime entries must be added only
through the route. Suggested follow-up: a one-off script that writes a backfill audit row
(`release.added`, `metadata.backfilled: true`) per existing release, or a note in the runbook that
the audit history starts at a given date.

## 3. The repair: `provision-runtime`

Envelope: an ordinary G3 repair (action key, `stepUpAt`, 2-minute life):

```json
{"type":"provision-runtime","params":{"node":"24.12.0"}, "stepUpAt":"…", …}
```

- `params.node` is required and must match `^\d{1,3}\.\d{1,3}\.\d{1,3}$`. Otherwise the Guardian
  answers `bad params: a Node version like 24.12.0 is required`. Other params are signed only if
  the API puts them there (it doesn't), and are never read.
- There is no `url`, `sha256`, platform or arch in the envelope. The Guardian takes them from the
  signed manifest for **its own** platform and arch, so a stolen action key alone can't point it at
  a file.
- API (`POST /devices/:id/guardian/repairs`): fresh sign-in (401 `fresh_sign_in_required`). `node`
  is required (400 `node_required`). It must be listed for the device's platform
  (windows→win32, linux, macos→darwin; any arch), else 409 `unknown_runtime`. If every arch is
  withdrawn: 409 `withdrawn_runtime`. Only `{node}` is kept and signed. It is restart-class (the
  one-a-minute gap with restart, stop and the other repairs) and audited
  `guardian.repair_requested` with its params. The PC must be on `GUARDIAN_ACTIONS_DEVICES` when
  that is set. All of it is 404 while `GUARDIAN_ACTIONS_ENABLED` is off.
- TS Guardian: `checkRepairFields` checks `node` as above. `perform` answers `refused`:
  `this Guardian runs on Node and cannot provision a Node runtime; the native Guardian does`.

## 4. What the Guardian does (Go, Windows first)

Pure parts are in `repairs.ts` and the fixtures. Paths are relative to `<home>`, `/`-separated in
the fixtures.

1. **Preconditions.** Take the `update` lock (as reinstall does; fail `an update was running`) and
   record `started` in the journal first (exactly once; an interrupted run is never repeated).
   Respect intent: provisioning never starts an agent that is stopped on purpose (`desired-state`
   `stopped`/`stopped-keep-chats`). It only re-points; the supervisor decides.
2. **Manifest.** `fetchManifest` (256 KB cap, pinned release keys, loopback test overrides only)
   → `selectRuntime(manifest, {platform: GOOS→win32|linux|darwin, arch: GOARCH amd64→x64|arm64,
   node})`. A withdrawn or missing entry is refused before any download.
3. **Download** `entry.url`. Refuse a redirect to any host other than `nodejs.org`. Stream to
   `<home>/runtime/.download/<dir>-<now>.part` with a hard cap of `entry.size` bytes (and
   200 MiB). Abort on more. Then require exactly `size` bytes and `sha256 == entry.sha256`, else
   `refused` with `the downloaded runtime does not match the signed manifest; nothing was changed`.
   A 20-minute total timeout. Network errors → `failed` (retryable).
4. **Unpack** into `<home>/runtime/.staging-<now>/`. Every member must sit under
   `layout.archiveRoot/`. Strip that prefix. Refuse absolute paths, `..`, drive letters, and
   symlinks or hardlinks pointing outside (tar). No files outside the staging folder, ever. Cap the
   total unpacked size (400 MiB) and the entry count (20 000).
5. **Verify the unpacked Node:**
   - `<staging>/node.exe --version` (or `bin/node`) prints exactly `v<node>` within 15 s, run with
     a minimal environment (`SystemRoot`, a `PATH` of System32 only, no `NODE_OPTIONS`), and the
     staging dir as cwd.
   - **Windows:** `WinVerifyTrust` on `node.exe` (Authenticode, the `WINTRUST_ACTION_GENERIC_VERIFY_V2`
     policy, no UI, revocation check from cache only). Require that the leaf certificate's subject
     organisation is the OpenJS Foundation (nodejs.org's signer). Pin the subject, not the
     thumbprint: it rotates. This is defence in depth on top of the sha256. If WinVerifyTrust is
     unavailable (no catalog or network), log it and rely on the sha256. Don't fail: the hash is
     the trust anchor.
   - The runtime's npm exists (`layout.npmCli`).
6. **Place it:** rename `<staging>` → `<home>/runtime/node-<node>-<platform>-<arch>` (`layout.dir`).
   If that folder already exists and passes step 5, reuse it (idempotent). If it fails, move it
   aside (`.broken-<now>`) and place the new one.
7. **Switch, atomically, in this order** (each file written `tmp` + rename):
   1. `guardian/state/runtime.json` (new, Guardian-owned):
      `{current:{node,platform,arch,dir,sha256,at}, previous:{…}|null, systemNodePath}`.
      `systemNodePath` is the `nodePath` before the first switch.
   2. `guardian.json`: `nodePath` = `<home>/<layout.nodePath>`, the supervisor action's node
      argument (`supervisorAction.args[1]`) to the same path, and, for a Node Guardian slot only,
      `guardianAction.args[1]`.
   3. `supervisor.json` `nodePath`, so the runtime and the session hosts the supervisor starts run
      on it too.
   4. Re-register the supervisor task from `guardian.json`, through `checkTaskAction` (below), then
      run it (the G2 `repair-supervision` path).
8. **Confirm:** the supervisor lock is held within 2 minutes, and when the desired state is
   `running`, the agent lock is held by the installed version. `done`:
   `Node <node> provisioned (<dir>); supervisor running on it`.
9. **Keep the previous copy.** Never delete the runtime that was current before. Keep at most two
   provisioned runtimes (current + previous). Older ones are deleted only after a successful
   switch, and never the folder `nodePath` points at.

**Rollback rule.** If step 7 or 8 fails, put back the three files from the copies taken before
step 7 (previous `nodePath`: the previous runtime, or the system Node if that still runs `--version`)
and re-register the task again. Result: `failed`, with what was restored. Before step 7 the Guardian
writes `runtime.json` `switching: {from, to, at}`. If a tick finds it set (a crash mid-switch), it
confirms (step 8) or reverts, and never leaves a task pointing at a missing binary.

### `checkTaskAction` stays a security boundary

`checkTaskAction` accepts only `conhost --headless <cfg.nodePath> <script in a slot or
supervisor folder>`. It trusts `cfg.nodePath`, so the rule moves to **who may change
`nodePath`**:

- The Guardian writes `nodePath` in exactly two cases:
  - `guardian on` (the running `process.execPath`, an explicit user act);
  - this repair, and then only to `<home>/runtime/node-<v>-<p>-<a>/node.exe` (`bin/node`) for an
    entry it verified itself in steps 3–5 of this run (or an earlier verified copy recorded in
    `runtime.json` with the same sha256).
- Before registering a task, the Go Guardian also checks: if `nodePath` is under `<home>/runtime`,
  it must be exactly `layout.nodePath` of `runtime.json`'s `current` (resolved, case-insensitive on
  Windows, no `..`, no symlink or junction in the path: `GetFinalPathNameByHandle` must equal the
  path), else refuse `the task's node is not a verified runtime`. A `nodePath` elsewhere is what
  `guardian on` wrote, accepted as before.
- The supervisor's `ensureGuardianTask` keeps its own check unchanged. The task command for a Go
  Guardian is the Go port's concern.
- `<home>/runtime` inherits the user-only ACL of `<home>`. Nothing outside `<home>` is written. No
  PATH, registry or system changes.

## 5. When it runs

- **From the app (G3, fresh sign-in):** "Repair Node" on a PC whose Guardian reports a
  `node-missing` / `node-broken` condition, or on purpose. The app reads the public manifest and
  offers the newest entry for the PC's platform. The owner's step-up covers it like any repair.
  This is also the only way to *change* versions while system Node works.
- **Automatically (Go Guardian, no envelope, no API call needed beyond the public manifest):**
  only when all of these hold:
  - intent: the Guardian is on, supervision is on (autostart not turned off), the desired state is
    not a stop or a gone-for-good reason;
  - **node-missing**: `cfg.nodePath` doesn't exist, or `nodePath --version` fails or times out
    (15 s) on 3 consecutive ticks at least 2 minutes apart (F1/F2/F3, AV quarantine);
  - the supervisor lock is free (the supervisor really isn't running);
  - no provisioning attempt in the last 6 hours, and at most 3 attempts per 7 days (in
    `runtime.json`). After that, only the app can trigger it.

  It then runs steps 2–9 with `node` absent: `selectRuntime` picks the newest non-withdrawn entry
  for its platform and arch. It is journaled as a Guardian event (`runtime-provisioned` /
  `runtime-not-provisioned` with the reason), reported in the next signed heartbeat
  (`condition: node-missing`, `note`), and never touches chats (none can run without Node anyway).
- **Not automatic:** when system Node works but is a different major, the agent's
  `engines` check fails (F2 with Node present). The Guardian reports it; the owner decides from
  the app.

## 6. Tests and fixtures

- `packages/guardian-contract/fixtures/verify-action.json`: 8 cases added (`provision-runtime`
  ok, extra params, no node, `v` prefix, pre-release, number, 4 digits, no `stepUpAt`).
- `verify-manifest.json`: 5 cases added (above).
- `select-runtime.json` (new, needs a Go implementation of `verifyRuntimeEntry` /
  `manifestRuntimes` / `selectRuntime` / `runtimeLayout`): 44 cases covering named and automatic selection, withdrawn entries,
  other arch or OS, unsupported systems, the list cap (48/49), numeric version order, every
  per-entry rejection (host, http, wrong arch/version in the URL, `.tar.xz`, sha256 forms, size
  bounds and types, node forms, platform names, publishedAt forms, withdrawn type, null),
  duplicates, and unknown fields dropped.
- API integration (`apps/api/test/guardian-repairs.int.test.ts`): admin add/withdraw, audit, the
  manifest shape with and without runtimes, the repair route, restart-class, the allow-list, and
  404 while off.

## 6b. The Go Guardian's implementation (guardian-go, 27 Dec 2026)

`apps/guardian-go/internal/guardian/provision.go`, `internal/runtimes` (selectRuntime),
`internal/platform/authenticode`. Decisions where this doc left a choice:

- **Owner defaults applied.** The private runtime is switched to only when guardian.json's node does
  not run (or is already a private runtime: a version change). With a working system Node the
  repair places and verifies the runtime, records it as `runtime.json` `ready`, and answers `done`
  with "not switched". An `update`/`reinstall` repair switches back to `systemNodePath` when it
  runs again (`PreferSystemNode`); `pocket-agent update` / `guardian on` do the same by writing
  their own node.
- **Authenticode fails closed** (question 6 answered by the owner): no verified embedded signature,
  or a signer organisation other than `OpenJS Foundation`, is `refused`. Revocation is not checked
  (`WTD_REVOKE_NONE`), so an offline PC can't be blocked by a stale CRL cache; the sha256 stays the
  anchor. The signature is checked before node.exe is ever run.
- **Unpack:** zip only (Windows); `.tar.gz` is refused as not supported yet. Refused members:
  outside the root folder, absolute, `\`, `:` (drive letters, alternate streams), `.`/`..`/empty
  segments, control characters, symlinks or any non-regular file, duplicates (`O_EXCL`), more than
  20 000 entries or 400 MiB. A zip CRC error is refused too.
- **runtime.json** also keeps `ready` (verified, not in use) and `attempts` (automatic tries, the
  last 7 days); unknown fields are kept. The node path is always recomputed from
  node/platform/arch, never read from the file.
- **checkTaskAction** (TS and Go, fixture `check-task-action`): a node under `<home>\runtime` is
  accepted only as `currentRuntimeNodePath(home)`; the Go Guardian also requires the final path
  (junctions and symlinks resolved) to be the path itself.
- **Automatic trigger:** guardian.json's node probed at most every 2 minutes (`nodeProbeMs` in
  test-timing); the health condition is `node-missing` (with a note) from the first failed probe,
  except while stopped on purpose, updating, recovering or not paired. After 3 failed probes it
  provisions in the background if supervision is on, the desired state is not a stop, the
  supervisor lock is free, and runtime.json shows no try in 6 h and fewer than 3 in 7 days.
- **Test download base (e2e only):** `<home>\guardian\test-runtime-base.json`
  `{"base":"http://127.0.0.1:<port>"}` is honoured only when `TestOverridesAllowed` (a loopback API,
  as `test-release-keys.json`), and only for a bare loopback http(s) origin. The canonical URL's path
  is then fetched from it (logged); the signed entry's size cap and sha256 decide as before, and
  redirects are still refused. Suite: `guardian-node-missing-e2e` (GUARDIAN_IMPL=go).
- **A switch cut short** (`switching` set at start) is confirmed if the supervisor runs on the new
  node, else put back, when the Go Guardian starts.

## 7. Open questions for the owner

1. Which Node line to pin first (the package needs `>=24.7`), and who adds entries: by hand per
   Node release, or a script reading `SHASUMS256.txt`?
2. Windows on Arm: provision `win32-arm64` only (exact match, today's rule), or fall back to x64
   under emulation?
3. Should the provisioned runtime become the default for the supervisor and agent even when system
   Node works (immune to the user's Node changes, but no free upgrades)? Today it is used only
   after a repair.
4. The `pocket-agent` shims call `node` from PATH. With system Node gone, the CLI doesn't work even
   after this repair (the supervisor and agent do). Add `<home>\runtime\…` to the user PATH, ship a
   `pocket-agent.cmd` in `<home>`, or leave it?
5. `pocket-agent update` and `guardian on` rewrite `supervisor.json` / `guardian.json` with
   `process.execPath`, which reverts to system Node. That's fine when it works. Should they prefer a
   provisioned runtime when one is current?
6. Authenticode: fail closed or open when `WinVerifyTrust` can't decide (proposed: open, hash is
   the anchor)?
7. Backfill audit rows for the releases inserted directly into the DB?
