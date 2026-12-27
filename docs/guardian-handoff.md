# Guardian handoff (27 Dec 2026)

Self-contained state for the next session. Everything below was checked on 27 Dec 2026 around 11:30 IST against git, npm, the production API (`/health`, Render env names), the production database and the live PC's logs. Times are UTC unless marked IST (UTC+5:30).

No secrets are in this file. Private keys exist only in the API's Render environment.

---

## 1. Production and release state

### Live PC (owner's "SRM PC", device `01a1fc23-34a2-74aa-89f1-fc8ef48f6084`)
| Part | Version | Notes |
|---|---|---|
| PC agent (runtime) | **3.18.2** | `%APPDATA%\npm\node_modules\@mrcodium\pocket-agent`; previous install kept as `…\pocket-agent.previous` |
| Supervisor | 3.18.2 | runs from its own copy in `%APPDATA%\PocketAgent\supervisor\`; task "Pocket Agent" |
| Guardian | **1.2.1** | `%APPDATA%\PocketAgent\guardian\slot-a\guardian.js`; task "Pocket Agent Guardian" |
| Last known good | 3.18.2 | recorded 03:18:26 on 27 Dec, in `guardian/state/memory.json` → `lkg` |
| `intent.json` | supervision on, guardian on, **guardianActions on** | |
| `desired-state.json` | running | |

- Home: `%APPDATA%\PocketAgent`.
- Logs:
  - `agent.log`, `supervisor.log`, `deploy.log`;
  - `guardian\guardian.log`, `guardian\state\events.jsonl`;
  - `hosts\*.log`.
- Deploy packages are staged in `%APPDATA%\PocketAgent\deploy-3.18.1\` and `deploy-3.18.2\` (tgz + deploy-live.ps1 + recover-live.ps1).

### npm `@mrcodium/pocket-agent`
| Tag | Version |
|---|---|
| `latest` | **3.15.9** (25 Dec), which ordinary `pocket-agent update` users get |
| `beta` | **3.18.2** (03:10:20 on 27 Dec) |
| also published | 3.18.1 (beta, superseded) |

- 3.18.2's npm integrity was verified byte-for-byte equal to the tested tarball (sha256 `712464d873f4…`).
- Frozen copy: `%TEMP%\pa-318.2-final\`.

### API (Render service `pocket-agent-api`, `srv-dbvvgqm7bikc7390am30`)
- Deployed commit **04ba617** (merge of PR #21). `/health` is ok, with database and Redis up.
- Env, names only (values are secret where marked):
  - `GUARDIAN_ACTIONS_ENABLED=true`
  - **`GUARDIAN_ACTIONS_DEVICES=01a1fc23-34a2-74aa-89f1-fc8ef48f6084`** (owner's PC only; any other PC gets the flag-off 404)
  - `GUARDIAN_ACTION_KEY_ID=ga-2026-12`, `GUARDIAN_ACTION_SIGNING_KEY` (secret)
  - `GUARDIAN_RELEASE_KEY_ID=gr-2026-12`, `GUARDIAN_RELEASE_SIGNING_KEY` (secret)
- The signed release list (`GET /releases/manifest`) holds 3.18.2 and 3.18.1. Both were inserted directly into `release_manifest_entries`, because there is no admin session on the PC (`addedBy: ops:deploy-…`). The signature verifies with the pinned release key.
- The public keys served at `GET /guardian/keys` equal the ones pinned in the PC build.
- **Kill switch:** set `GUARDIAN_ACTIONS_ENABLED=false` on Render and redeploy. Every G2/G3 route then answers 404, and G1b heartbeats keep working.

### Repositories and branches
Remote: `github.com/abhijeetSinghRajput/pocket-agent`. All worktrees share one repo.

| Worktree | Branch @ commit | What | State |
|---|---|---|---|
| `C:\Users\user\Desktop\hobby\pocket_agent-p0` | `reliability-p0-main` @ `23941a1` (+ this doc) | **Release branch**: PC agent 3.18.2 = G1–G3 + fixes | **69 commits not on origin/main; the branch was last pushed at `7ed6f70` (old)**. Push it to back it up (not a deploy). Tags: `pc-agent-3.17.1`, `pc-agent-3.18.1-rc1..rc3`, `pc-agent-3.18.2-rc1` (= `23941a1`, the deployed 3.18.2). |
| `C:\Users\user\Desktop\hobby\pocket_agent-api` | `api-guardian-actions` @ `e76eb2d` | API G2 + G3 + allow-list | **merged** as PR #21 → main `04ba617` |
| `C:\Users\user\Desktop\hobby\pa-g4-guardian` | `g4-guardian` @ `da7de5f` | G4: Guardian self-update (slot B), endorsed key rotation, diagnostics summary | not merged; unit tests only |
| `C:\Users\user\Desktop\hobby\pa-xplat-supervision` | `xplat-supervision` @ `2c8f4ae` | Linux systemd/cron and macOS launchd supervision | not merged; 59/59 WSL checks |
| `C:\Users\user\Desktop\hobby\pa-guardian-native-spike` | `guardian-native-spike` @ `877c2cc` | native Guardian feasibility + **operator runbook** + C prototype | not merged |
| `C:\Users\user\Desktop\hobby\pa-recovery-ui-web` | `recovery-ui-web` @ `598dbde` | web dashboard Guardian panel | not merged |
| `C:\Users\user\Desktop\hobby\pa-native-fix` | `native-chat-fixes` @ `9893cfd` | native app fixes (see §3) on a snapshot of native-af's WIP | not merged; patch in `%TEMP%\native-chat-fixes.patch` |
| `pa-fix-stop`, `pa-shells-follow`, `pa-rc-fix-eperm` | fix branches | already merged into `reliability-p0-main` | can be removed |
| `C:\Users\user\Desktop\hobby\pocket_agent` | `native-mobile-ui` @ `8ab6a48` | main checkout, **owned by the native-af session** | ~142 uncommitted files (native-af's WIP). **Do not touch.** |

Open PRs:
- **#22** `feat/guardian-actions-in-apps`: Expo G2 buttons.
- **#23** `feat/running-shells-dot`.
- **#17** `api-command-id`: test only.

The native test APK on the GitHub prerelease `native-preview` (`pocket-agent-native.apk`, MD5 `96df2dd2…`) is built from `native-chat-fixes`.

---

## 2. Architecture

### Processes (Windows, per user, no admin)
- **Runtime** (`dist/cli.js start`): connects to the API over WebSocket, runs chats and owns no turn directly.
- **Session hosts** (`session-host.js`, one per chat):
  - They run *outside* the runtime's process tree and are launched via WMI. Each owns its Claude Code / Codex child and a numbered event buffer, kept in memory (2000 lines) and spilled to disk (`hosts/<name>.spool`, 256 MB max).
  - Info lives in `hosts/<name>.json` (pipe, token, pid, version).
  - When a runtime connects, the host replays unacknowledged lines and open requests (pending approvals). Events are deduped by acks (`session-host/acks.ts`).
  - A host keeps **the code it was started with** across updates.
- **Supervisor**: started by the per-user Task Scheduler task "Pocket Agent" (logon trigger + 1-minute repetition, IgnoreNew).
  - It (re)starts the runtime according to `desired-state.json`.
  - It runs from a copy outside the npm package (`<home>\supervisor\`), so an update can replace the package.
  - It also re-registers the Guardian task if it disappears (`ensureGuardianTask`).
- **Guardian**: a single bundled `guardian.js` using Node built-ins only, run by the task "Pocket Agent Guardian" (logon + 1-minute repetition) via `conhost.exe --headless node.exe guardian.js --home <home>`.
  - It re-registers or starts the supervisor task when it's missing or dead.
  - It rolls back a broken runtime to the verified last known good version.
  - It reports health, and runs remote actions and repairs.
  - It is passive under a runtime older than 3.17.0.
- **OS locks**: named pipes `\\.\pipe\pocket-agent-<role>-<hash(home)>`. The roles are agent, supervisor, guardian and **update**; update is held by `pocket-agent update` and by Guardian install or rollback, so only one changes the install at a time. See `instance-lock.ts`; `queryLock` reports holder pid and version.
- **Mutual recovery**: Task Scheduler repetition restarts a killed supervisor or Guardian within about 60 s. The supervisor restores the Guardian task and the Guardian restores the supervisor task, and neither touches the other's code.

### State files (home)
- **`desired-state.json`** (`desired-state.ts`)
  - `state` is one of: `running`, `stopped`, **`stopped-keep-chats`** (new in 3.18.2), `paused` (an internal update pause with a `pauseUntil`).
  - `reason` is one of: start, restart, user_stop, revoked, uninstall, disconnect, and similar.
  - **`stopped-keep-chats`** is the Guardian "Stop": the runtime stops, chats keep running. `readDesiredState` maps it to `{state:'stopped', reason:'user_stop', keepChats:true}`, so every reader treats it as stopped.
  - Hosts older than 3.18.0 test only `state === 'stopped'`, so they keep their chats.
  - Every other stop (Stop All, `pocket-agent stop`, disconnect, uninstall, revoked) writes plain `stopped`, which ends hosts.
  - **Downgrade safety:** older runtimes read unknown states as running. So `forOlderRuntime()` rewrites the state to the old form before any install or rollback, in `install-core.ts`, `guardian/rollback.ts` (skipped if the target bundle knows the new value) and `deploy-live.ps1`.
- **`intent.json`** (`intent.ts`): `supervision`, `guardian`, `guardianActions` (on/off). It records explicit user choices that recovery must never override.
- **Guardian files:**
  - `guardian/guardian.json`: slot, nodePath, prefix, endpoints, task names, allowed task action.
  - `guardian/state/memory.json`: starts, bad versions, lkg, agentPid.
  - `guardian/state/key.dpapi|key.pub|key.registered`: the Guardian's Ed25519 key; the private half is protected with DPAPI.
  - `guardian/state/actions.jsonl`: the action journal.
  - `guardian/state/recovery.json`: rollback in progress.
  - `events.jsonl`, `health.json`.

### G1b heartbeats (read-only channel)
- The Guardian has its own Ed25519 key. It registers the key with device credentials (`POST /agent/guardian/key`), then sends signed `POST /guardian/heartbeat` `{payload, signature}` with a nonce kept in Redis and a monotonic `guardianLastTs` written with a conditional `updateMany`. This survives Redis loss and multiple API instances.
- Presence is reported separately from the runtime: reachable, stale, never-seen, off, revoked, device-revoked.
- **Revocation:**
  - The owner can revoke or allow the Guardian (`/devices/:id/guardian/revoke|allow`).
  - The device can be revoked.
  - `RevocationLatch` needs 2 consecutive revocation answers at least 60 s apart.
  - **Since 3.18.1, a revocation counts only if signed** (M1): `revocation: {statement:{kind:'revocation', deviceId, reason, nonce:<request nonce>, ts}, signature, keyId}`, signed with the pinned action key. Unsigned or forged 401s are ignored.

### G2 signed remote actions
- Types: `status`, `restart`, `start`, `stop` (keep chats), `stop-all` (needs `confirmStopAll:true`), `repair-supervision`, `diagnostics`.
- The API signs each action envelope with the **action key**. The Guardian pins public keys in `PINNED_ACTION_KEYS` (`guardian/action-keys.ts`, currently `ga-2026-12`).
- Delivery is a long-poll `POST /guardian/actions/poll`: held 25 s, woken through Redis, with a database fallback every 5 s. Each action is claimed once by a conditional write.
- Results and diagnostics are signed by the Guardian key. Diagnostics are a raw body plus `x-pocket-device` and `x-pocket-signature`, and the signature is checked before parsing.
- The PC must opt in once: `pocket-agent guardian actions on`. There is no per-action approval on the PC.
- **Exactly once:** the journal records started → outcome. An action that was started but has no outcome after a crash is reported "uncertain, not run again" and is never replayed.
- **Expiry:** an action expires after 2 min, re-checked just before it runs. One delivered with no result for 10 min is marked failed.
- **Rate limits:** 10 per hour per PC; 1 restart, stop or stop-all per minute.
- **Diagnostics:** redacted (user name → `<user>`, secrets, chat fragments), at most 1 MB, kept 24 h.

### G3 repairs (fresh sign-in)
- Types: `rollback`, `reinstall`, `update`, `reset-state-file` (allow-list: desired-state.json, features.json, inflight-commands.json, supervisor-state.json), `fix-api-url` (to the pinned API host).
- **Step-up:** `POST /auth/step-up` with a password or a linked Google account (auth_time ≤ 5 min). It gives a token valid 5 min for any number of repairs. Without it: 401 `fresh_sign_in_required`; a missing field gives 400.
- **Release manifest:** signed with a **separate release key** (`PINNED_RELEASE_KEYS`, `gr-2026-12`). The signed text starts with `{"kind":"release-manifest"`, so the two keys never cross. Entries carry `withdrawn`.
- **Reinstall or update:** fetch the manifest (256 KB cap), get npm metadata, download the tarball (200 MB cap), check the sha512 against the manifest, then install through `install-core.ts` (`safeInstallPackage`):
  1. update lock;
  2. pause starts;
  3. stop the runtime, keeping chats;
  4. move the package and shims aside (`renameRetrying` covers Defender EPERM);
  5. `npm install -g <tgz> --ignore-scripts`;
  6. check `--version`;
  7. restore on any failure.
- No downgrade, except rollback to the verified last known good version.
- Test overrides (test keys and timing) are honoured only when the API is loopback (M2).

### G4 (branch `g4-guardian`, not merged, all off by default)
- Guardian self-update into slot B: verified against the manifest's `guardians` list, a `--self-test` run, a trial of 3 good ticks, switch back on failure, and the supervisor as watchdog.
- Key rotation by statements endorsed by a same-kind key (`PocketAgent-Guardian-KeyStatement-v1\n` prefix).
- `GET …/diagnostics/summary`.
- Decisions D1–D7 are in `docs/guardian-g4-design.md` on that branch.

### Key source files (`apps/local-agent/src`, line counts)
- **guardian/**
  - `main.ts` 626: loop and wiring
  - `brain.ts` 334: pure decision rules
  - `actions.ts` 1030: G2 actions and journal
  - `repairs.ts` 508: G3
  - `rollback.ts` 199
  - `identity.ts` 337: DPAPI key, heartbeat, revocation
  - `install.ts` 184: tasks, `checkTaskAction`
  - `diagnostics.ts` 290
  - `redact.ts` 104
  - `trust.ts` 112: loopback and pinned hosts
  - `action-keys.ts`, `release-keys.ts`, `fingerprint.ts`, `paths.ts`, `config.ts`
- **Install and state:** `install-core.ts` 323, `desired-state.ts` 175, `intent.ts`, `instance-lock.ts`
- **Supervision:** `supervisor-main.ts`, `supervision.ts`, `scheduled-task.ts`
- **Session hosts:** `session-host/{host,host-main,client,protocol,acks}.ts`
- **Protocol:** `packages/protocol/src/guardian-actions.ts`, `guardian-repairs.ts`
- **API:**
  - `apps/api/src/routes/guardian.ts`, `guardian-actions.ts`, `guardian-repairs.ts`
  - `apps/api/src/guardian/{signed,action-key,release-key}.ts`
  - `apps/api/src/auth/step-up.ts`
  - `apps/api/src/env.ts`
- **Node built-ins used by the Guardian** (no npm dependencies): node:fs, path, crypto (Ed25519, sha512), os, child_process (schtasks, powershell for DPAPI, node/npm for install), fs/promises, dns/promises. It also uses global `fetch`.

### Design decisions (approved by the owner)
- PC opt-in for remote actions is one-time; Stop and Stop All are separate; restart and stop need only a confirmation dialog.
- Fresh sign-in for rollback, reinstall, update and sensitive configuration.
- Reinstall comes from npm, verified against the signed manifest. A step-up covers any number of repairs within 5 min.
- Recovery never overrides explicit intent: a stop, Guardian off, autostart off, revocation or uninstall.
- Never auto-replay an action whose outcome is uncertain.
- Never leave the PC without a runnable version.
- Tailscale and SSH are development-only tools.

---

## 3. Testing and live validation

### Automated, on the deployed 3.18.2 package (`node scripts/e2e.mjs`, apps/local-agent)
| Suite | Fast | **Real timing** |
|---|---|---|
| reliability-e2e | 20/20 | 20/20 |
| session-host-e2e | 13/13 | 13/13 |
| session-host-stop-e2e (new; 5-min Stop → Start, mixed 3.17.1 hosts) | 5/5 | 5/5 |
| guardian-e2e | 14/14 | 14/14 |
| guardian-api-e2e (real API) | 9/9 | 9/9 |
| guardian-actions-e2e (real API) | 8/8 | 8/8 |
| guardian-repairs-e2e (real API) | 21/21 | 21/21 |
| delivery-e2e (real API) | 5/5 | 5/5 |
| deploy-rehearsal-supervised (from live 3.18.1) | 3/3 | 3/3 |

Notes on the fast run:
- It initially had 3 npm E404 registry flakes, which passed on rerun.
- On 3.18.1-rc3, the rehearsal's broken-package case once timed out after 15 min (3.17.1's update code); it passed 3/3 alone. The cause wasn't found.

Other suites:
- **PC unit:** 1008 passed, 1 skipped, 3 failed. The 3 failures are the known `templates-registry` baseline.
- **API integration on PR #21:** 337 passed, 2 failed. Both are flaky (`approvals` passes alone; `notifications` was flaky before this work).
- **API unit:** 180/182. The 2 known `mcp-directory` Firebase failures.

### Manual production tests (confirmed in logs, all times UTC on 27 Dec unless noted)
| Test | Evidence | Result |
|---|---|---|
| Deploy 3.18.1 → 3.18.2 via `deploy-live.ps1 -ViaUpdate` | deploy.log 03:07:00–03:08:05; installed files == tgz | **Confirmed**: 21 s, supervised, hosts kept |
| Guardian Stop → Start with a running Codex turn | guardian.log 03:21:11 stop, 03:22:35 start (PID 46028); host logs show disconnect/reconnect with the **same host PIDs 38056/21800/29908**; Codex host replayed 2000 in-memory lines plus spooled ones, none dropped; command `01a2b583…` delivered once and Completed 03:23:32; 1 turn, 1 user and 1 assistant message | **Confirmed**: continued, no duplicate |
| Same test on 3.18.1 (26 Dec 19:00) | hosts started under 3.16/3.17 logged "ending: stopped on purpose"; command `01a2b3b9…` `interrupted_by_restart` | Bug → **fixed in 3.18.2** |
| Remote Restart (26 Dec 18:56) | agent 13884 → 52232, "1 Codex turn in progress" picked up | **Confirmed** |
| Agent force-kill | supervisor.log 03:41:29 and 04:56:46 "started the agent (not running)"; runtime picked up all hosts with turns in progress | **Confirmed recovered** (the kill moment isn't logged, so time-to-recover is ≤ the 1-min supervisor tick, unmeasured) |
| Supervisor force-kill | Guardian status at 03:46:23 reported `supervisor-down`; a new supervisor (PID 44584) started at 03:47:02 | **Confirmed**, about 40 s after detection (Task Scheduler repetition) |
| Guardian force-kill | Guardian PID 27580 → 42716 at 03:57:02 | **Confirmed restarted** (the kill moment isn't logged) |
| Pending permission across an agent kill | Bash approval `01a2b5da-b0df…` created 04:55:37; agent restarted 04:56:46; host replayed "1 open request"; approved 04:57:40; command Completed 04:57:44; single approval | **Confirmed** |
| Status, Diagnostics from the app | actions done; diagnostics 81 KB: no Windows user path, email, token or private key (regex check); contains `<user>` | **Confirmed** |
| CLI `pocket-agent stop` → remote Start (05:00:52 / 05:01:35) | agent.log "Stopping…"; **all 4 hosts "ending: stopped by the runtime"**; after Start no chats picked up; 1 workflow run marked failed | **As designed (CLI stop = full stop that ends chats). Product question:** should CLI stop keep chats like the Guardian Stop? |
| Live heartbeat and poll | `devices.guardianLastTs` and `guardianPollLastTs` fresh; `sessionHosts` now counts live hosts only | **Confirmed** |

### Known issues and gaps
- **UI, native (fixed on `native-chat-fixes`, not yet in native-af's tree):**
  - the sent bubble went missing or doubled while a POST was in flight (`ChatOutgoing.kt`);
  - a stale offline warning stayed after the PC came online;
  - the Guardian sheet was full height with no scroll.
- **UI, not fixed:** while a message is queued, the typing indicator times from the previous message.
- **Native app:** 2 shared tests fail in native-af's WIP (`RegistryParityTest`, `BackendToWebEventsTest`) and 1 app test fails (`HighlightTest`).
- **Expo app:** no G2 UI (PR #22 unmerged, no OTA).
- **Not e2e-tested yet:**
  - Google step-up;
  - interrupted *reinstall* (an interrupted update is tested);
  - the 10-per-hour limit itself;
  - G4 against real processes;
  - macOS on a real Mac; Linux on a real desktop.
- **Platform:**
  - The Guardian is Windows-only; Linux and macOS have supervision only, on a branch.
  - **If system Node is missing or broken, the Guardian can't run at all.**
- **Risks:**
  - **Withdraw:** withdrawing a release blocks only Guardian repairs. `pocket-agent update` follows npm `latest`.
  - **Pinned keys:** while keys are pinned, the API must keep signing revocations (keep the flag on, or the Guardian ignores revocations while the runtime is down).
  - **Guardian code updates:** new Guardian code reaches a PC only through `guardian on` (G4 not live).
  - **Step-up tokens** live only in Redis.
  - **Manifest entries** were inserted directly into the DB, so they have no audit log.

---

## 4. Checklist: promote 3.18.2 from `beta` to `latest` (approval needed for every step)
1. **Upgrade path from 3.15.9** (current `latest`; pre-session-host and pre-Guardian) → 3.18.2. **Not tested yet.** Run:
   - `node scripts/e2e.mjs --timing real --suites deploy-rehearsal-supervised,reliability-e2e --pkg %TEMP%\pa-318.2-final\mrcodium-pocket-agent-3.18.2.tgz --old-pkg <3.15.9 tgz>` (`npm pack @mrcodium/pocket-agent@3.15.9`);
   - plus a manual check that `pocket-agent update` from 3.15.9 picks up the new supervisor copy and the scheduled task, and that chats running under 3.15.9 behave sensibly (pre-host chats end on update).
2. Confirm the Guardian stays **off** after the upgrade (opt-in: `guardian on`) and remote actions stay off (`guardian actions on`), and that the API allow-list keeps other PCs at 404.
3. Re-run the full real-timing regression on the exact tarball. Re-check the npm integrity equals the tested sha.
4. Decide on CLI `pocket-agent stop` semantics (§3).
5. Merge `reliability-p0-main` → main through a PR (API code is already on main; the PC agent code isn't).
6. `npm dist-tag add @mrcodium/pocket-agent@3.18.2 latest`: an approval link through `publish-npm.mjs`-style web auth, or `npm dist-tag` with web OTP.
7. Watch Guardian heartbeats and errors; keep `GUARDIAN_ACTIONS_DEVICES` restricted until rollout is approved.

---

## 5. Next objective: Go Guardian (owner decision 27 Dec, replaces "defer native")
**Scope:** a compatible port of the Guardian only. The Node Guardian is the behavioural reference. **Don't port the supervisor or runtime.**

**Read first:**
- `pa-guardian-native-spike`: `docs/native-guardian-feasibility.md` and `docs/guardian-runbook.md`;
- `spikes/native-guardian/` (C prototype: Ed25519, DPAPI interop, pipe lock).

The study said a native Guardian still needs Node for repairs; that's why the Node-recovery work below is part of the goal.

**Node dependencies to replace or keep:**
1. Runtime language: Node itself.
2. `node cli.js --version` and the start checks.
3. npm for reinstall and update (`npm-cli.js install -g --ignore-scripts`).
4. PowerShell DPAPI calls.
5. `schtasks` / Task Scheduler XML.
6. Global `fetch`.
7. Bundling with esbuild.

The supervisor and runtime still need Node by design.

**Requirements:**
- Same state files.
- Same API contracts and signatures.
- Same pipe lock names (role guardian; it also honours the update lock).
- Same task name and `checkTaskAction` rules: the task command changes to the Go binary, so the supervisor's `ensureGuardianTask` validation must accept it.
- Same journal semantics.
- Same redaction rules.
- Same intent and desired-state rules (including `stopped-keep-chats`).
- It runs **without any Node**.
- **Node recovery without Node:** download a Node zip named in the signed release manifest (a new `runtimes` entry with sha256 and the release-key signature). Put it under `<home>\runtime\`, point the supervisor task at it, and keep the old copy for rollback.
- Windows first, then Linux/WSL, then macOS.

---

## 6. Plan for the next session (in order)
1. **Orient (read only):**
   - this file;
   - `docs/reliability-testing.md`, `docs/cross-platform-recovery.md`;
   - the runbook and feasibility doc (`pa-guardian-native-spike`).

   Then push `reliability-p0-main` as a backup branch: ask first, because it is outward-facing.
2. **Fixtures (contract tests), in a new branch `guardian-go` from `reliability-p0-main`:** export JSON vectors from the TS code into `packages/guardian-contract/fixtures/`, each with a TS test proving the current Guardian passes:
   - `brain.ts` decision tables;
   - lock-name hashing;
   - package fingerprint;
   - envelope verify (G2/G3, expiry, stepUpAt, key separation);
   - manifest verify;
   - revocation statement;
   - heartbeat signing;
   - redaction cases;
   - `checkTaskAction`;
   - desired-state read and write, including the forOlderRuntime cases;
   - journal replay.

   **Accept when** the TS suite passes against the fixtures and they contain no secrets (use test keys).
3. **Go Guardian:** `apps/guardian-go/` (Go 1.22+, stdlib plus `golang.org/x/sys/windows` for DPAPI, pipes and Task Scheduler via COM, or `schtasks`). Same CLI flags as `guardian.js` (`--home`, `--self-test`).
   - **Accept when** it passes all fixtures (`go test ./...`).
4. **Real-process parity on Windows:** add a `GUARDIAN_IMPL=go` switch to the e2e harness and run, fast then real:
   - `guardian-e2e`
   - `guardian-api-e2e`
   - `guardian-actions-e2e`
   - `guardian-repairs-e2e`
   - `deploy-rehearsal-supervised`

   Set `DATABASE_URL="mongodb://127.0.0.1:57019/pocket_agent?replicaSet=rs0&directConnection=true"`, `REDIS_URL=redis://127.0.0.1:56380`, `WEB_ORIGINS=http://localhost:3000` and `NODE_ENV=test`. **Accept when** results are identical to the Node Guardian.
5. **No-Node scenarios:** system Node renamed or removed or corrupted; the Go Guardian reports it, then repairs it via the signed `runtimes` manifest entry and brings the supervisor and runtime back. Add a new e2e. **Accept when** recovery works with zero Node on PATH.
6. **Packaging and migration design** (doc, then build):
   - per-platform npm optional deps (esbuild style) or a separate download;
   - Authenticode signing (cost decision for the owner);
   - G4 slot self-update for the binary;
   - key rotation;
   - `guardian on --impl node|go`, with a safe switch back to the Node Guardian.
7. **Linux/WSL, then macOS** (use the `xplat-supervision` branch).
8. **Before any live use:** the full real-timing regression, a report to the owner, and explicit approval.

### Commands
- **Unit:** `cd apps/local-agent && npx vitest run --maxWorkers=4`
- **Typecheck:** `npx tsc --noEmit -p .`
- **e2e (from `apps/local-agent`):**
  ```
  NODE_ENV=test DATABASE_URL=… REDIS_URL=… WEB_ORIGINS=http://localhost:3000 \
    node scripts/e2e.mjs --timing fast|real [--suites a,b] [--pkg <tgz>] [--old-pkg <tgz>] [--concurrency 3]
  ```
  Logs go to `%TEMP%\pa-e2e-logs`. `--list` shows the suites.
- **API integration:** `cd apps/api && npx vitest run -c vitest.integration.config.ts`. It **wipes the local test DB**, so never run it alongside e2e.
- **Live checks (read only):** `pocket-agent guardian status`, `pocket-agent --version`, the logs in `%APPDATA%\PocketAgent`.

### Rules that stay in force
- **Approvals:** get the owner's approval before any deploy, publish, merge, or change to the Render env or the production DB.
- **Live PC:** deploy only with `deploy-live.ps1 -ViaUpdate -Expect <ver>` launched via WMI, with Guardian off before and on after.
- **Isolation:** never touch `C:\Users\user\Desktop\hobby\pocket_agent`, which is native-af's WIP.
- **Secrets:** never write secrets to files.
- **Rollout:** keep remote actions limited to the owner's PC.
