# Guardian contract fixtures

Language-independent test vectors for the Pocket Agent Guardian. The TypeScript Guardian
(`apps/local-agent/src/guardian/`) is the reference: it computes every `expect` here. A port
(the Go Guardian, `apps/guardian-go/`) must reproduce each one exactly.

There is deliberately no `package.json` here: this folder holds data only, and isn't a pnpm workspace
package.

## Files

Each `fixtures/<name>.json` has:

- `fixture`, `format` (1), `describe`: what to call, and how to read the inputs.
- `windowsOnly`: the rule depends on Windows path semantics (only checked on Windows).
- `notes`: traps for porters (JS string, regex and JSON semantics that differ from Go).
- `context`: data shared by every case (test public keys, timing).
- `cases`: one per line: `{ name, input, expect }`.

| Fixture             | Rule (TypeScript source)                                                            |
| ------------------- | ----------------------------------------------------------------------------------- |
| `brain`             | `observe` / `decide` traces (`guardian/brain.ts`)                                   |
| `version-order`     | `olderThan` (`guardian/brain.ts`)                                                   |
| `signing`           | `signPayload`: exact JSON text and Ed25519 signature (`guardian/identity.ts`)       |
| `signing-time`      | `signingTime` monotonic ISO times (`guardian/identity.ts`)                          |
| `verify-action`     | G2 actions and G3 repairs: `verifyAction` + `checkRepairFields`                     |
| `verify-manifest`   | the signed release manifest: `verifyManifest` (`guardian/repairs.ts`)               |
| `select-runtime`    | pinned Node runtimes: `verifyManifest` + `selectRuntime` (`guardian/repairs.ts`)    |
| `revocation`        | signed revocation statements: `verifyRevocation`                                    |
| `lock-name`         | named-pipe lock addresses: `lockAddress` (`instance-lock.ts`)                       |
| `task-name`         | `guardianTaskName` (`guardian/paths.ts`)                                            |
| `fingerprint`       | `packageFingerprint` / `packageVersion` (`guardian/fingerprint.ts`)                 |
| `check-task-action` | which Task Scheduler actions may be registered (`guardian/trust.ts`)                |
| `desired-state`     | `readDesiredState`, `keepsChats`, `startsPaused`, `forOlderRuntime`, `resumeStarts` |
| `intent`            | `readIntent` (`intent.ts`)                                                          |
| `knows-keep-chats`  | `packageKnowsKeepChatsState` (`desired-state.ts`)                                   |
| `journal`           | `ActionJournal` replay: pending, recent, interrupted actions, lines appended        |
| `redact`            | `redact` (`guardian/redact.ts`)                                                     |

## Keys

All keys are test keys derived from public labels (`sha256("guardian-contract-test-key:<id>")`
is the Ed25519 seed). They are not trusted anywhere: production pins `ga-*` / `gr-*` keys whose
private halves exist only in the API's environment. A test checks that no fixture contains a pinned
production key or Ed25519 private key material.

## Regenerating

```
cd apps/local-agent
npx vitest run test/guardian-contract.test.ts                             # check
GUARDIAN_CONTRACT_WRITE=1 npx vitest run test/guardian-contract.test.ts   # regenerate
```

The generator is `apps/local-agent/test/contract/`. The check fails when the TypeScript code no
longer produces a file's outputs, or when a file is missing or stray. Regenerate only after a
deliberate rule change, and review the diff: it is the contract change the port has to follow.
Generate on Windows: the `windowsOnly` fixtures are skipped elsewhere.

## Not covered (yet)

- Journal compaction (files over 256 KiB).
- Health and envelope shapes: the protocol's Zod schemas (`packages/protocol`) stay the source.
- Anything with real processes, pipes, DPAPI or Task Scheduler: that is the real-process parity
  step (`GUARDIAN_IMPL=go` in the e2e harness).
