# Pocket Agent — Milestone 5: Integrations in the app (app 2.7.0) — implementation plan

Status (2026-12-06): **approved with the owner's decisions (§0); phases 1–4 implemented and verified on the owner's
phone (§11); committed. Not released** — the APK release (phase 5's second step) needs separate approval; `latest.json`
stays at 2.6.0. Builds on the approved plan
[`mcp-integrations-ui-plan.md`](mcp-integrations-ui-plan.md) (revision 2: screens §3, API §4, security §9,
encryption §10, mobile tests §12) and on Milestone 4, released and verified on production (§18 there).

## 0. Owner decisions on review (2026-12-06)

1. Pure logic lives in `packages/core` and is tested with its existing Vitest; **no test framework is added to the
   mobile app**.
2. The `expo-crypto` wrapper is verified on a real Android device.
3. Rollback: point `latest.json` back to 2.6.0 and fix 2.7.0 forward with OTAs (§9, incl. the uninstall limitation).
4. **SecureStore failures fail closed**: a pin that can't be saved or read keeps sealing disabled; no fallback.
5. An in-place upgrade 2.6.0 → 2.7.0 is tested on a real phone: app data and the login session must survive.
6. The fixed vectors and real sealing run on the real phone.

Also: crypto proven on Hermes first; no APK or OTA published without separate approval; Milestone 4 server and PC
agent unchanged unless a genuine bug is found (separate approval).

## 1. Scope

In: the Integrations screens in the Android app, per PC; secrets sealed on the phone with `expo-crypto` randomness;
Google sign-in from the phone; key verification; in-app notices; release as **app 2.7.0, a new APK**.

Out (unchanged decisions): web dashboard UI, integration activity log, Codex end-to-end (stays "Pending
verification"), iOS, any OTA-only randomness workaround, any server or PC-agent change unless review finds a bug
(then a separate, approved fix).

## 2. Why a new APK

Shown by the spike (§16.1 of the plan): the installed 2.6.0 has no secure random source. `expo-crypto` is a native
module, so it needs a new build; OTA updates only work within one app version (`runtimeVersion` = app version), so
2.6.0 phones keep receiving 2.6.0 OTAs and are offered the 2.7.0 APK by the in-app updater.

| Item | Value |
|---|---|
| `app.config.ts` / `package.json` version | 2.6.0 → **2.7.0** |
| `android.versionCode` | 13 → **14** |
| New native module | `expo-crypto` (SDK 58 line, exact version pinned at install) |
| New JS dependencies | `@noble/curves`, `@noble/hashes`, `@noble/ciphers` **2.4.0** (same as `packages/core`) |
| Build / publish | `npm run apk -- --clean` → `npm run release:apk -- "<notes>"` (GitHub release `mobile-preview` + `latest.json`; in-app updater checks size + MD5) |

## 3. Cryptography on the phone (security requirements §9.1, §9.5, §10)

- **One sealing implementation:** the app imports `@pocket-agent/core/sealed-secret` (the module the PC uses).
  Metro and `tsconfig` get an explicit mapping for that subpath (today only the package roots are mapped); nothing
  is copied or re-implemented.
- **Randomness:** the module already takes a `RandomBytes` function; the app passes `expo-crypto`
  `getRandomBytes` (Android `SecureRandom`). No `Math.random`, no UUID-derived bytes, no global polyfill
  required. A wrapper refuses if the result is not a `Uint8Array` of exactly the requested length.
- **Self-test before first use:** on opening any screen that seals, the app runs the fixed v1 test vectors
  (`packages/core/test-vectors/sealed-secret-v1.json`, bundled) on Hermes — seal with the vector's fixed
  randomness must reproduce the vector byte for byte — plus a random-source sanity check (two 32-byte draws differ,
  not all zero). If anything fails, sealing is disabled with "This phone can't encrypt secrets safely" and nothing
  is sent. Result cached for the app session.
- **Key pinning (§9.1):** after the user taps "They match" on Verify this PC, the app stores
  `{deviceId, keyId, publicKey, fingerprint}` in `expo-secure-store` (Android Keystore). Before sealing it requires:
  server says `verified: true` **and** the server's key equals the pinned key. A mismatch blocks sealing and shows
  "This PC's key changed — verify again", even if the server says verified. Signing out of the app clears pins.
- **Envelope context:** AAD fields `deviceId, integrationId, secretName, requestId, keyId` come from the request
  being made; `requestId` = the request's `idempotencyKey`, a fresh UUID per attempt (a sealed envelope is never
  reused, a retry after a refusal seals again under a new id — §17.1 of the plan).
- **Secret hygiene:** token inputs are `secureTextEntry`, no autofill/autocorrect, never stored, never logged, never
  put in React Query cache, navigation params, toasts or crash reports; the field is cleared after send or cancel.
  The plaintext lives only in the input's state until sealing.

## 4. Screens (as in plan §3; existing UI kit only)

Routes (expo-router; thin route files, screens in `src/features/integrations/`):

```text
src/app/(app)/integrations/index.tsx            → PC picker (one PC → straight to it); deep-link target
src/app/(app)/devices/[id]/integrations/index.tsx  → Integrations list for a PC
src/app/(app)/devices/[id]/integrations/add.tsx    → Catalog + add forms
src/app/(app)/devices/[id]/integrations/[iid].tsx  → Integration detail
src/app/(app)/devices/[id]/verify-key.tsx          → Verify this PC
```

`pocketagent://integrations` (the Google callback page's "Back to Pocket Agent" link) opens the picker route.

1. **Entry points:** an "Integrations ›" row on each PC card on Devices; a shortcut in Profile.
2. **List:** cards with status dot, tool count, agents, "Untrusted" and "Tools changed" chips; "+ Add
   integration"; empty state. Banners: PC offline (last mirror, "updated 5 min ago", controls disabled); PC below
   3.1.0 ("Update Pocket Agent on this PC"); key not verified ("Verify this PC"); changes turned off on the PC
   (`phoneChanges: false` → shows `pocket-agent mcp phone-changes enable`).
3. **Add:** Gmail, GitHub, Custom Remote from the phone; Filesystem shows the CLI command (not addable). Custom
   Remote: `https://` URL (port 443, no credentials — validated with the protocol schema before sending), name,
   optional token; then a **full-screen untrusted warning** with the domain in large type; the request carries
   `acknowledgedUntrusted: true` only from that screen's confirm button.
4. **Detail:** status, Test connection, last error, Enable switch; Google: account email, Sign in / Sign out;
   GitHub / remote: Set / Replace token (sealed); Agents: six switches, Codex "Pending verification" (disabled);
   Tools in **Allowed / Ask first / Off** groups; sensitive tools: Allow disabled with "Always asks you"; changed
   tools "Changed — reset to Ask"; Remove. CLI-added integrations: "Managed on the PC", connection settings
   read-only.
5. **Confirmation sheets** (RevokeSheet pattern): Remove, Sign out, Replace token, giving an agent access to an
   integration with sensitive tools, adding a remote server, verifying / re-verifying a key.
6. **Verify this PC:** the fingerprint in 8 groups of 4, "Run `pocket-agent mcp key` on this PC and check the codes
   match", buttons "They match" / "They don't match" (the latter keeps it unverified and says what to do).

No "Always allow" anywhere for integration approvals (Milestone 3 approval sheet unchanged: Allow once / Deny).

## 5. Data flow in the app

- `src/lib/integrations.ts`: typed calls for every endpoint of plan §4, parsed with the protocol schemas
  (`IntegrationsResponse`, `IntegrationChangeResponse`, …) through the existing `apiRequest`.
- Hooks in `src/lib/data.ts` style: `useIntegrations(deviceId)` (query key `['integrations', deviceId]`), mutations
  that write the **revision returned by each change** into the cache (the mirror trails the PC by about a second —
  note in plan §16.3), and send `ifRevision` from that cache for remove / token / sign-out.
- Live refresh: `useLiveRefresh` on `integrations.changed` (already in `BackendToWeb`) and
  `device.status.changed`; refresh on reconnect (existing behaviour).
- Errors mapped to sentences per code: `device_offline`, `agent_outdated`, `pc_timeout`, `cli_only`,
  `key_unverified`, `key_changed`, `policy_refused`, `stale` (refresh + "Changed on the PC, check again"),
  `replayed`, `phone_changes_off`, `blocked_address`, `seal_failed`, validation. Nothing is queued while offline.
- Google sign-in: `POST …/google/start` → open `authUrl` with `expo-web-browser` (`openBrowserAsync`) → the
  callback page returns via `pocketagent://integrations` → the screen refreshes (live event) and shows the account
  email. The app never sees the code or tokens.
- In-app notices: category `integration_changed` shows in Alerts (already in-app only, never pushed); tapping opens
  the PC's Integrations screen.

## 6. Files (all in `apps/mobile` unless noted)

| File | Change |
|---|---|
| `package.json`, `package-lock.json` | `expo-crypto`, `@noble/*` 2.4.0; version 2.7.0 (npm only, never pnpm) |
| `app.config.ts` | version 2.7.0, versionCode 14 |
| `metro.config.js`, `tsconfig.json` | map `@pocket-agent/core/sealed-secret` → `packages/core/src/sealed-secret.ts` |
| `src/lib/crypto.ts` | `expo-crypto` random source, self-test, seal helper |
| `src/lib/key-pins.ts` | SecureStore pins per PC; cleared on sign-out |
| `src/lib/integrations.ts`, `src/lib/data.ts` | API calls, hooks, error sentences |
| `src/features/integrations/*` | list, add, untrusted warning, detail, tool groups, agents, token sheet, verify, sheets |
| `src/app/(app)/…` | routes above + Stack entries |
| `src/features/devices/devices-screen.tsx`, `src/features/profile/profile-screen.tsx` | entry rows |
| `src/lib/links.ts` | `/devices/:id/integrations` and `pocketagent://integrations` |
| `src/features/notifications/*` | label + navigation for `integration_changed` |

Pure logic (tool grouping, which policies are allowed, pin check, error mapping, envelope building) goes in plain
TypeScript modules without React Native imports, so it can be unit-tested (§7).

## 7. Tests and checks

Decided (§0.1): the pure modules are in `packages/core` (`seal-guard.ts`, `integrations-view.ts`) and tested there;
the app only wires them to React Native.

| Test | What it proves |
|---|---|
| Sealing through the app's wrapper with fixed randomness = v1 vectors | same bytes as the PC expects |
| Wrapper refuses short / wrong-type random output | no silent weak randomness |
| Pin check: no pin / different key / different keyId / server unverified → no sealing | §9.1 |
| Tool groups: sensitive tool never offered Allow; changed tool shown as Ask | §9.4, owner rule |
| Each request uses a new idempotency key + matching AAD `requestId`; retry re-seals | §9.6 |
| Remote URL validation (https, 443, no credentials) | §9.2 front line (PC still decides) |
| Error-code → sentence mapping covers every code | no raw errors |
| Secret never in cache / logs (spy on logger and query cache) | secret hygiene |

Plus: `npm run typecheck`, `npm run lint`, repo-wide tests unchanged (no server/PC change expected).

**On the real phone (APK 2.7.0 on the owner's phone, against production, with the test PC "MCP test
(temporary)"):** the on-device self-test passes on Hermes; verify the key (codes match the PC screen); GitHub or
remote token set (opened on the PC only, absent from logs); remote server: warning, all tools Ask, SSRF refusal
message; tool groups and agent switches change the PC; Gmail sign-in from the phone shows the account email, then
sign-out; offline PC → disabled controls; stale revision → refresh message; key rotation on the PC
(`pocket-agent mcp key rotate`) → app blocks sealing until re-verified; in-app notice appears, no push; worst-case
data (long names, 30+ tools). Screenshots shared in a secret gist.

## 8. Phases (one approval at the end, as before)

1. Dependencies, version 2.7.0, Metro/TS mapping, crypto wrapper + self-test (tested in core) — prove sealing on Hermes
   in a dev build first (gate: vectors pass on the phone).
2. API layer, hooks, error sentences, pins.
3. Screens: list, verify, detail (tools, agents, enable, test), add (catalog, remote + warning), token sheet,
   Google sign-in/out, entry points, deep link, notices.
4. Tests, typecheck, lint, worst-case data, live run on the phone (from a local build, before release).
5. Report with screenshots → owner approval → APK build + `release:apk` (separate release approval).

## 9. Release and rollback

- Release (after approval): `npm run apk -- --clean`, install-test the exact APK, `npm run release:apk`; verify
  `latest.json` (version 2.7.0, versionCode 14, size, MD5) and that a 2.6.0 phone is offered the update. The 2.6.0
  OTA channel stays as is. Server and PC agent unchanged.
- Rollback (approved): re-point `latest.json` to the 2.6.0 APK, so no further phone is offered 2.7.0. A phone that
  already installed 2.7.0 **cannot downgrade in place**: Android refuses a lower versionCode over a higher one, so going
  back to 2.6.0 means uninstalling the app first, which deletes its data (sign-in, settings, key pins, queued
  messages). Therefore a broken 2.7.0 is fixed forward with a 2.7.0 OTA (OTAs work within 2.7.0: same native parts,
  `npm run ota`), and `npm run ota:rollback` undoes a bad 2.7.0 OTA. The server needs nothing: the endpoints exist
  since Milestone 4.

## 10. Risks and open questions for review

1. **Users must install an APK** (not automatic like an OTA); the app's updater prompts them.
2. **Hermes + `@noble/*` performance:** X25519 + XChaCha in pure JS is milliseconds on a modern phone; measured in
   phase 1. If slow, sealing runs off the press handler with a spinner.
3. ~~Adding vitest to the mobile app~~ — decided: pure modules in `packages/core`, tested there.
4. **Existing Gmail sign-ins** (main and test PC) have no email until re-consented: the detail screen shows "Sign in
   again to show the account".
5. **`expo-crypto` version** must match SDK 58; checked by `expo install --check` (npm) before the build.

## 11. Implementation results (2026-12-06)

Device: the owner's **vivo V2334, Android 16, Hermes**, against production, with the test PC "MCP test
(temporary)" (PC agent 3.1.0). Server and PC agent were not changed: no genuine bug was found in them.

### 11.1 What was built

- **Core** (`packages/core`, tested with its Vitest):
  - `seal-guard.ts` (entry point `@pocket-agent/core/seal-guard`): `checkedRandom` (exactly the bytes asked for,
    else an error; no fallback), `runSealSelfTest` (RFC 7748, RFC 5869 and XChaCha vectors, the fixed v1 vectors
    byte for byte, tamper / wrong-context refusals, random-source checks, real seal-and-open), `sealReadiness`
    (self-test passed + server says verified + key equals the phone's pin + keyId and fingerprint derived from
    the key; otherwise a reason, fail closed), `sealForPc`, and pin storage format `parsePin` / `serializePin`
    (malformed, tampered or foreign pin → "unavailable").
  - `sealed-secret-vectors.ts`: the v1 vectors as a module, so the phone runs them; a test keeps it identical to
    `test-vectors/sealed-secret-v1.json`.
  - `integrations-view.ts`: sentences for every error code (a test reads the server's source so a new server code
    can't be missed; unknown codes never show raw text), tool groups (sensitive tools never offered Allow), status
    (while the PC is offline the last state is shown as "PC offline · Last known: …"), agent switches (Codex
    pending), remote address check, revisions.
- **App 2.7.0 (14)**: `expo-crypto` + `@noble/*` 2.4.0 (npm); Metro/TS mapping for the two core entry points;
  `lib/crypto.ts` (expo-crypto source, self-test once per run), `lib/key-pins.ts` (Android Keystore via
  expo-secure-store, read back after every save, all pins deleted when the session ends), `lib/integrations.ts`
  (every endpoint, fresh idempotency key per request, newest revision kept for `ifRevision`, sealing only via
  `sealReadiness`); screens: PC picker (`pocketagent://integrations`), Integrations list, Add (catalog, custom
  server, full-screen untrusted warning), Detail (status, test, enable, Google account, token, agents, tool groups,
  remove), Verify this PC, token sheet, Encryption check; entry rows on Devices and Profile; `integration_changed`
  notices in Alerts.
- **Build**: `POCKET_AGENT_VARIANT=crypto-check` makes a separate test build (own package id, no push, no OTA,
  never released); `build-apk.mjs` refuses to switch variants without `--clean` and writes no fingerprint for it.

### 11.2 Tests

| Suite | Result |
|---|---|
| `packages/core` (incl. new `seal-guard`, `integrations-view` tests) | 53 / 53 |
| `packages/protocol` | 34 / 34 |
| Web (unchanged, uses core) | 82 / 82, typecheck clean |
| PC agent typecheck (unchanged) | clean |
| App typecheck, lint, Prettier; Android bundle | clean |

### 11.3 On the owner's phone

| Check (owner decision) | Result |
|---|---|
| Crypto on Hermes first, in a separate test build (§0.2, §0.6) | `com.mrcodium.pocketagent.cryptocheck` 2.7.0: all 10 checks passed (615 ms; one seal ≈ 31 ms) |
| In-place upgrade 2.6.0 → 2.7.0 (§0.5) | Same signing certificate (SHA-256 `7e6c2925…50ed5e`); installed over 2.6.0: still signed in, chats, alerts, settings and widgets intact; Profile shows 2.7.0 (14) |
| Vectors and real sealing in the real app (§0.6) | Encryption check in `com.mrcodium.pocketagent` 2.7.0: all 10 passed |
| Verify this PC | Code compared, pinned; sealing allowed afterwards |
| Token from the phone | Sealed on the phone, opened on the PC (vault value = what was typed); not in the PC's log |
| Custom server | DeepWiki added after the untrusted warning; untrusted; test connected (MCP 2026-07-28); all 3 tools at Ask |
| Gmail | Test listed 30 tools: 7 read-only Allow, sensitive ones Ask with no Allow choice; sign-out and sign-in from the phone, account email shown (new sign-in includes `openid email`) |
| PC offline | Server refused changes; banner shown; controls disabled; recovered by itself when the PC returned |
| Key rotation (`pocket-agent mcp key rotate`) | In-app notice "key changed"; sealing blocked until the new code was verified; then the token opened with the new key; old key id retired |
| In-app notices | "key changed" and "token set" in Alerts with the integrations icon; no push |

The owner compared codes through this chat, as they were away from the PC; that proves the flow, not the security
property (in real use the code is read on the PC's own screen).

Found on the phone and fixed: (1) while the PC was offline the status still showed a green "Connected" — now
"PC offline · Last known: …"; (2) disabled buttons never looked disabled anywhere in the app (the press component's
animated opacity overrode it) — fixed in `ui/core.tsx`. Both re-verified on the phone.

Test builds were shared through temporary GitHub pre-releases (`m5-encryption-check`, `m5-upgrade-test`), deleted
after each test; `mobile-preview` and `latest.json` (2.6.0, 13) were never touched. The owner's phone now runs the
local 2.7.0 test build.

Not covered on the phone: a stale-revision refusal (covered by Milestone 4 tests and the app's error mapping) and
worst-case data beyond Gmail's 30 tools and long descriptions.

### 11.4 Release (not done; needs separate approval)

1. `npm run apk -- --clean` (fresh native project for the app variant), install-check that exact APK.
2. `npm run release:apk -- "<notes>"`; verify `latest.json` = 2.7.0 / 14 / size / MD5, and that a 2.6.0 phone is
   offered the update.
3. Rollback as in §9.
