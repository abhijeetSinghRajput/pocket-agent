# Reliability testing (real-process e2e)

The suites in `apps/local-agent/test/e2e/` run the **packaged** PC agent (an npm `.tgz`) as real
processes on Windows: its supervisor under Task Scheduler, session hosts, the Guardian under its
own task, faults injected by killing processes, deleting tasks, unplugging the backend. They are
not part of `pnpm test`. They are slow, Windows-only and register real scheduled tasks, so they
have their own runner.

## Two timing tiers

Every suite reads `E2E_TIMING` (`fast` by default). The waits for each tier are in
`test/e2e/timing.ts` (`TABLE`), so no suite hardcodes them. **The assertions are the same in both
tiers.** Only how long a deliberate wait lasts changes (how long an outage is kept up, how long
something has to stay stopped, the Guardian's `test-timing.json`).

| Tier | When | What it is |
| --- | --- | --- |
| `fast` | routine regression, after any change to the agent, supervisor, Guardian or delivery | shorter waits. guardian-actions ~6 min, delivery ~4 min, guardian ~25 min |
| `real` | the last integration run before a release or deploy | the waits the suites used before the tiers existed (the design's waits, or as close as a test can get) |

`GUARDIAN_E2E_PRODUCTION=1` (guardian-e2e only) means `real`, and keeps its own meaning: no
`test-timing.json`, so the Guardian runs with its production waits. Only the timing scenarios run,
and the suite's timeouts are ×6.

The deliberate waits:

| Suite | Wait | fast | real |
| --- | --- | --- | --- |
| reliability | stays stopped after `stop` | 8 s | 15 s |
| reliability | still stopped after a supervisor restart | 5 s | 8 s |
| reliability | 401s from the backend / checked alive after | 20 s / 15 s | 40 s / 35 s |
| reliability | backend down | 10 s | 20 s |
| reliability | nothing restarts after revocation | 8 s | 15 s |
| guardian | Guardian test ticks (`tickMs`) | 5 s | 5 s |
| guardian | `stableMs` (last known good) | 30 s | 60 s |
| guardian | `supervisorGraceMs` | 10 s | 20 s |
| guardian | `taskRunEveryMs` / `taskRegisterEveryMs` | 15 s / 10 s | 30 s / 20 s |
| guardian | `agentDownMs` | 15 s | 45 s |
| guardian | `crashWindowMs` (`crashLivedMs` stays the default 60 s) | 90 s | 5 min |
| guardian | `interruptedMs` (update cut short) | 15 s | 30 s |
| guardian | `rollbackEveryMs` | 0 | 0 |
| guardian | network outage, then 401s, then wait | 20 s + 20 s, 25 s | 70 s + 70 s, 75 s |
| guardian | stays stopped / autostart off stays off | 30 s / 30 s | 90 s / 90 s |
| guardian | Guardian off stays off (the supervisor checks every 60 s) | 65 s | 100 s |
| guardian | nothing restarts after revocation | 20 s | 60 s |
| guardian | idle CPU sample, test ticks / design ticks | 20 s / 60 s | 60 s / 180 s |
| guardian-api | Guardian ticks / grace / task run / task register | 5 / 10 / 15 / 10 s | 5 / 20 / 30 / 20 s |
| guardian-api | heartbeats refused (unknown key) | 45 s | 150 s |
| guardian-api | settle before reading the revoked view | 10 s | 20 s |
| guardian-api | nothing starts after the device was revoked | 25 s | 70 s |
| guardian-actions | Guardian ticks / grace | 5 / 10 s | 5 / 20 s |
| guardian-actions | stays stopped after a remote stop | 10 s | 30 s |
| guardian-actions | the API's "one restart or stop a minute" | aged in the test DB (0 s) | 61 s sleep (×3) |
| guardian-repairs | Guardian ticks / grace / `stableMs` / `interruptedMs` | 5 / 10 / 60 / 15 s | 5 / 20 / 240 / 30 s |
| guardian-repairs | the API's "one restart-class action a minute" | aged in the test DB (0 s) | 61 s sleep (several) |
| guardian-repairs | the API's "ten actions an hour" | aged in the test DB | aged in the test DB |
| guardian-repairs | an expired step-up | its Redis key expired (0 s) | the 5-minute TTL waited out (305 s) |
| guardian-repairs | the agent stays running after forged actions | 15 s | 45 s |
| guardian-repairs | unsigned / forged 401 revocations answered | 150 s | 300 s |
| deploy-rehearsal | Guardian stays off after a rollback | 25 s | 70 s |
| session-host-stop | a "Stop" (chats kept) with turns running | 60 s | 5 min |
| session-host-stop | the hosts' idle-orphan rule (`POCKET_AGENT_HOST_IDLE_MS`; 30 min in production) | 20 s | 60 s |
| session-host, delivery, real-claude | (no deliberate long waits) | same | same |

In `fast`, guardian-actions does not wait out the API's one-minute restart/stop gap. It moves its
own earlier actions' `issuedAt` back a minute in its own test database, so the API's rule runs
unchanged on what it sees.

Timeouts (the longest a suite waits for something that must happen) are the same in both tiers.
A `fast` failure that passes in `real` is a timing bug in the product or the test. It is not noise.

## The suites

| Suite | Needs | Covers |
| --- | --- | --- |
| `reliability-e2e` | base, newer, broken | P0: supervision without admin rights, crash / tree kill / Job Object → back online, the 24 Dec "stop; start" from inside the agent, restart from inside, three concurrent starts, stale PID, intentional stop respected (also across a supervisor restart), supervisor killed, auth failures retried, backend restart, update refused in a chat, update, broken update rolled back, revocation final, disconnect |
| `session-host-e2e` | base, newer | Session hosts with Claude Code and Codex stand-ins: a turn survives 5 crashes, a tree kill, a Job Object, an approval across a crash, an outage plus a crash, and an update mid-turn. It completes once, its reply arrives once, and the approval is answered once |
| `session-host-stop-e2e` | base, legacy (`--legacy-pkg`, default the 3.17.1 package in `%APPDATA%\PocketAgent\deploy-3.17.1`, only read) | `session-host-e2e.ts --stop-cycle`: a prolonged Stop (chats kept) and Start with turns running in both stand-ins. Mixed versions: the turns run in 3.17.1 hosts kept through the update to the base, and are released while stopped (their events replayed after Start). New hosts: the stop outlasts the hosts' idle rule (an idle host ends by it, busy ones don't), turns released after Start (chats listed as Running). Each turn completes once, never interrupted or re-run, one reply. Stop All ends every host and nothing re-runs |
| `guardian-e2e` | base, newer | Guardian G1 (fake backend): own task and code, replaced on update, puts back the supervisor task and the supervisor puts back the Guardian's, all three killed at once, outage + 401s with no rollback, damaged runtime rolled back to the last known good with the chat kept, update cut short, Guardian killed mid-rollback, stop / autostart off / Guardian off respected, revocation |
| `guardian-api-e2e` | base, **real API** | Guardian G1b: own key and signed heartbeats, keeps reporting with the runtime stopped or its credentials broken, recovery with the API unreachable, key registered later, refused heartbeats don't shut anything down, turned off from the app, device revoked with no runtime |
| `guardian-actions-e2e` | base, **real API** | Guardian G2 remote actions: off until enabled on the PC, status, stop/start, restart when hung, repair-supervision, redacted diagnostics, Stop All (confirmed), off again |
| `guardian-repairs-e2e` | base, **real API** (own database) | Guardian G3 repairs: step-up refusals (no token, unearned, expired, another session or user) and one step-up for two repairs; rollback refused with no last known good, then to it; update verified and installed; a tarball not matching the signed manifest refused before install; a corrupted package whose hash the manifest lists (`cli.js` exits 1, or truncated) and a version that never starts put back; withdrawn (409) and downgrade refused; a repair while `pocket-agent update` holds the lock runs once; the same repair delivered three times and its result posted twice runs once; the Guardian killed mid-install: not run again, the install ends runnable; rollback with a damaged last known good backup refused, the current install untouched; reset-state-file (credentials refused at the API); fix-api-url; key separation (action signed by the release key, manifest signed by the action key); unsigned/forged revocations ignored, a signed one honoured; raw signed diagnostics upload |
| `delivery-e2e` | base, **real API** | Messages: queued while a turn runs (in order), across a restart, across a tree kill, a retried send with the same key, held on the phone while the PC is offline. Each runs once and completes |
| `deploy-rehearsal-supervised` | old (default base), newer, broken | `scripts/deploy-live.ps1 -ViaUpdate` + `recover-live.ps1` on an isolated copy: deploy, broken package rolled back, deploy killed half-way (`REHEARSE_GUARDIAN=1` adds Guardian + rollback) |
| `real-claude-turn-end` | **real Claude Code**, opt-in | ManagedSessions with the real CLI (the PC's sign-in, haiku): a message landing as a background-task turn starts is completed only after its own answer |

Not in the runner: `deploy-rehearsal.ts` (rehearses from a published 3.15.x, kept for history),
`workflow-pc.ts` (a stand-in PC driven by the web e2e), and `live-locks.ts` / `live-fingerprint.ts`
(read-only helpers).

## Running

From `apps/local-agent`:

```bash
# Everything except real-claude, fast, 4 at a time; builds the package and its variants
node scripts/e2e.mjs

# A chosen set, against an existing package
node scripts/e2e.mjs --suites guardian-actions-e2e,delivery-e2e --pkg %TEMP%\pa-318-pkgs\mrcodium-pocket-agent-3.18.0.tgz

# Release validation
node scripts/e2e.mjs --timing real --concurrency 3

node scripts/e2e.mjs --list       # suites and what they cover
node scripts/e2e.mjs --dry-run    # the commands it would run (makes the packages, runs nothing)
```

Options: `--timing fast|real`, `--suites a,b,c` (default all but `real-claude-turn-end`), `--pkg
<tgz>`, `--old-pkg <tgz>` (the version the deploy rehearsal deploys over), `--concurrency N`
(default 4), `--timeout-min N` (default 240: a suite still running is ended and swept), `--project
<dir>` (real-claude).

**Packages.** Without `--pkg` the runner builds the agent (`node scripts/pack-npm.mjs`, then `npm
pack`) into `%TEMP%\pa-e2e-pkgs\`. It makes the variants next to it in
`%TEMP%\pa-e2e-pkgs\<base>\{newer,broken}\`:

- `newer`: patch +1 with `-p0test` (3.18.0 → 3.18.1-p0test), the same code.
- `broken`: patch +2 with `-broken`, and a `dist/cli.js` that only exits 1.

Variants are reused while they are newer than the base.

**The real API.** `guardian-api-e2e`, `guardian-actions-e2e`, `guardian-repairs-e2e` and
`delivery-e2e` start this repo's API in process (`apps/api/test/helpers.ts`) on local Mongo and Redis. They take the environment
from the runner. `DATABASE_URL` and `REDIS_URL` are required. `NODE_ENV` (default `test`) and
`WEB_ORIGINS` (default `http://localhost:3000`) get defaults when unset:

```bash
NODE_ENV=test DATABASE_URL="mongodb://127.0.0.1:57019/pocket_agent?replicaSet=rs0&directConnection=true" \
  REDIS_URL="redis://127.0.0.1:56380" WEB_ORIGINS=http://localhost:3000 node scripts/e2e.mjs
```

The PC agent itself never gets `NODE_ENV`: the suites drop it from the agent's environment.

`guardian-repairs-e2e` also makes its own database on that Mongo (`pa_grep_e2e_<hex>`, schema
pushed with `prisma db push`, dropped at the end), because the release manifest is global, not per
user. It never uses the real npm registry: it packs the package under test at several versions
(the Claude Agent SDK replaced by a bundled stub, so npm needs no registry), serves them from a fake registry on 127.0.0.1,
points npm's registry and cache into its root (environment and `<prefix>\etc\npmrc`), and names
the fake registry in `guardian.json` before restarting the Guardian. A loopback proxy in front of
the API lets it add forged actions to a poll, swap the signed manifest, and answer forged 401s.

**Output.** Each suite's full log is in `%TEMP%\pa-e2e-logs\<suite>.log`. The summary table (suite,
passed/total, duration, failures) is printed and saved as `%TEMP%\pa-e2e-logs\summary.txt`. The
exit code is 1 when any suite failed, crashed or was ended.

**One suite alone** (to rerun a flaky one, or to debug):

```bash
E2E_TIMING=fast npx tsx test/e2e/guardian-e2e.ts <base.tgz> <newer.tgz>
node scripts/e2e.mjs --suites guardian-e2e --pkg <base.tgz>      # same, with log + sweep
```

## Isolation

Each run of a suite is fully isolated, so suites (and several runs of one suite) can run in
parallel on one PC:

- **Its own root** under `%TEMP%`: `pa-e2e-*` (reliability), `pa-hoste2e-*`, `pa-guardian-e2e-*`,
  `pa-gapi-*`, `pa-gact-*`, `pa-grep-*`, `pa-delivery-*`, `pa-rehearse-sup-*`. Inside it: its own
  state folder (`POCKET_AGENT_HOME`), user profile (`USERPROFILE`, `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`) and
  npm prefix. Each suite logs `root <path>` at the start.
- **Its own tasks**, named from a hash of its state folder: `Pocket Agent <8 hex>`, `Pocket Agent
  Guardian <8 hex>`, and for the rehearsal `Pocket Agent rehearsal recovery <8 hex>`. The live
  names (`Pocket Agent`, `Pocket Agent Guardian`, `Pocket Agent recovery`) can only come from the
  real state folder, which the suites refuse to use.
- **Its own backend**: a fake one on a random port, or the real API on a random port with a fresh
  user and device and a per-run Redis key prefix.

**Cleanup** (`test/e2e/cleanup.ts`, at the end of every suite, also after failures) removes only
what that run created:

1. its own task names, computed from its own home;
2. as a safety net, among task names of the per-run form only, those whose XML names its own root;
3. processes whose command line contains its own root (never the suite process or its parent);
4. then its root folder.

The runner repeats steps 2–4 for each root a suite announced. This catches a suite that crashed or
was ended before its own cleanup. It never sweeps a root it was not told about. Other runs' folders
and tasks are left alone, even stale ones. Remove those by hand once you are sure nothing is using
them.

## Known flaky areas

- **Load.** With 4+ suites in parallel plus a build, Task Scheduler's one-minute repetition and npm
  installs are slower. Recoveries near their timeouts can fail: the `all three killed at once`
  scenario (guardian), `restart when hung` (guardian-actions), and the delivery restart scenario.
  Rerun the file alone. If it passes alone, lower `--concurrency`.
- **delivery-e2e**: the PC's project list reaches the API just after it connects. The suite waits
  for it, but a very slow Mongo can still time the first chat out.
- **guardian-e2e, "Guardian off stays off"**: the supervisor checks the Guardian task every 60 s,
  so this wait can't go below about 65 s even in `fast`.
- **reliability-e2e, update scenarios**: `npm install` from a tgz is the slowest step. An antivirus
  scan can make it time out.
- **real-claude-turn-end**: depends on the real model's timing (a 12 s background task). It is a
  check, not a gate.
- A `fast` pass is not a release. The rollback, outage and "stays stopped" proofs are only as long
  as their wait, so run `real` before a deploy.

Rerun one file alone (see above) before you treat a failure as real. Its log is in
`%TEMP%\pa-e2e-logs\<suite>.log`.

## Never against the live install

The live Pocket Agent on this PC runs from `%APPDATA%\PocketAgent` and `%APPDATA%\npm`, under the
tasks `Pocket Agent`, `Pocket Agent Guardian` and `Pocket Agent recovery`. Nothing here may touch
them:

- Never point `POCKET_AGENT_HOME`, `--home` or a suite at `%APPDATA%\PocketAgent`, and never install
  a test package into `%APPDATA%\npm`.
- Never run the installed `pocket-agent` (`stop`, `restart`, `update`, `disconnect`,
  `autostart`, `guardian`) as part of a test. A chat shell is a child of the live agent.
- Never delete, end or re-register the three live tasks. Never kill processes that are not under
  your run's root.
- Never run `scripts/deploy-live.ps1` or `recover-live.ps1` with their defaults (they target the
  live install). The rehearsal passes an isolated `-AgentHome`, `-Prefix`, `-RunName` and `-NetTask`.
- `deploy-rehearsal-supervised` reads the live npm shims (`%APPDATA%\npm\pocket-agent*`) to copy
  their format. It only reads them.
