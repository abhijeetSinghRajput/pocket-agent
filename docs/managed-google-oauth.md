# Managed Google OAuth

This implementation targets the Windows PC agent. It has not been deployed or published.

## Flow

The provider capabilities registry declares Gmail's default authentication mode as `managed`, with `custom` available in Advanced settings. Generic OAuth, device authorization, and API-key/manual providers keep their existing flows.

1. The signed-in mobile user selects a PC and connects Gmail.
2. The API checks ownership and asks that PC to create the Google authorization URL. The managed client ID and nonce are public. The PC generates and retains the PKCE verifier.
3. Google redirects to `/integrations/google/callback`. The API atomically consumes the expiring state and checks the issuer and current PC ownership.
4. The API creates a 60-second exchange ticket containing a code hash, user, PC, connection, client ID and nonce. It relays the code to the selected PC.
5. That PC calls `/integrations/google/token` over authenticated HTTPS. The broker consumes the ticket once, adds the backend client secret, exchanges the code and verifies Google's identity token and nonce.
6. Tokens return directly to the PC over HTTPS. Account binding is checked before Windows DPAPI storage. Successful sign-in completes the account without requiring a label. The existing device mirror updates the app.
7. Refresh uses the same device-authenticated endpoint. The broker verifies the refreshed account, using Google userinfo if an ID token is absent. The PC checks the original subject and client ID and saves rotated tokens independently for each account.

Each Google credential replacement gets a new vault revision. A refresh can save its response only if the same credentials are still current. Sign-out, removal, reset and reconnect prevent earlier refreshes from committing. The Windows vault holds an exclusive file lock across each read, modification and atomic write, including when the agent and CLI use separate processes.

Use the updated agent and CLI together with a shared vault. Restart the old agent during an upgrade so every writer uses the same lock.

The backend processes token material in memory. It does not persist account tokens. Mobile responses, events and mirrors contain no access or refresh tokens. No provider-supplied endpoint can change the managed broker's Google URLs or the PC's paired API destination. HTTP redirects are refused for requests carrying credentials. Request/response bodies and authorization headers are excluded from logging.

The existing Redis instance stores short-lived state and exchange tickets. No additional service or durable delivery queue is introduced. A disconnected PC, expired transaction, or failed exchange requires restarting sign-in. Revoked grants require reconnecting the original account. Local sign-out deletes only that connection's PC tokens. The Google account connections page allows grant revocation, which can affect the same account on other PCs.

## Configuration for a later approved deployment

Backend environment secrets only:

- `GOOGLE_MCP_CLIENT_ID` — Google web OAuth client ID.
- `GOOGLE_MCP_CLIENT_SECRET` — confidential client secret, never a mobile, web-public or PC-package variable.
- `PUBLIC_API_URL` — HTTPS API base. Register the exact `<PUBLIC_API_URL>/integrations/google/callback` URL in Google.

Do not reuse Firebase sign-in configuration for MCP authorization. No Firebase migration is required. Do not change the managed client ID after accounts have connected without planning reauthorization. Use a fresh development account connection if necessary; no legacy token migration is implemented.

Keep secrets out of repository files and test fixtures. Configure real values only in the hosting provider's secret settings after deployment approval. Existing custom OAuth can still use an independently configured PC client. Managed sign-in does not read or overwrite that custom client.

An isolated Windows and Android test uses a separate API database, Redis key prefix, Pocket Agent login and Windows agent home. Use a dedicated Google project with an External audience in Testing and list the test accounts. Set the Web OAuth client's exact redirect URI to `<PUBLIC_API_URL>/integrations/google/callback` and enable the AI-powered agent option. Configure only the isolated broker with this client's credentials.

For a production-hosted pilot, upgrade the Windows agent to 3.5.3 or newer. Updated mobile clients request managed sign-in explicitly. Older mobile clients that omit the mode keep their existing custom sign-in flow during rollout.

## Google production gate

Checked against official Google documentation on 2026-12-08:

- Enable Gmail API and Gmail MCP service on the managed project. Mark the OAuth client **Use this client for an AI-powered agent**. See [Gmail MCP setup](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server).
- Configure an External audience, production publishing, accurate branding and contact details. Verify ownership of the app domain and publish the homepage, privacy policy and terms. Production status alone does not mean verified.
- The managed flow requests `openid`, `email`, `profile` and `https://www.googleapis.com/auth/gmail.modify`. The last scope supports the Gmail mailbox tools and is **restricted**. Do not add `gmail.readonly` and `gmail.compose` redundantly to the managed grant. See [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes).
- Filter creation needs an additional settings scope and is not covered by the current grant. Do not promise that feature as part of this release or silently expand consent. Google's [Gmail MCP setup](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server) documents the `create_filter` requirement.
- Prepare scope justifications, a working reviewer/demo account, a video showing consent and actual Gmail use, and a complete data-flow inventory including chat synchronization and third-party coding/AI providers. Verify compliance with Google's permitted-use and Limited Use policies, including retention, deletion and AI data use.
- Public restricted-scope access requires the applicable OAuth verification. Plan for an annual security assessment because this application can send restricted Gmail data through third-party servers. PC token storage is not an exemption. The assigned assessment level and exact assessed systems must be confirmed during Google's review. See [restricted-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) and [security assessment](https://support.google.com/cloud/answer/13465431).
- **Cost is not yet established.** Google does not set or collect an assessment fee; independent authorized assessors quote for the actual scope. Obtain multiple quotes after the assessment requirements are established, including annual reassessment and any remediation costs. No fixed cost or free-assessment eligibility is assumed. See [Google's cost guidance](https://support.google.com/cloud/answer/13463817).
- Personal/development testing exceptions do not authorize a public rollout. Complete the required verification/assessment and obtain the owner's separate deployment approval before public release.

## Validation boundary

Automated tests use controlled Google responses. They cover HTTP ownership and device authentication, state and exchange replay, nonce validation, cancellation and offline or revoked devices, partial consent, independent accounts, optional labels, refresh rotation and reconnect identity. Windows process tests exercise real DPAPI and file locking with isolated vaults. Backend integration tests use local PostgreSQL and Redis with a test agent.

Live tests require an approved isolated HTTPS backend running this code, a paired Windows test agent, and a Google Web OAuth client configured in backend secrets. Register its exact `/integrations/google/callback` URL and authorize two designated Google test accounts. For the native UI check, also sign in to the sideloaded Android test client and initiate the flow there.

## Test report for approval

The managed Google lifecycle passed on the isolated HTTPS backend and Windows test agent. The test used two real Google accounts and the owner's consent in the phone browser. The results cover the OAuth broker and Windows credential lifecycle. Native Android onboarding and public rollout have separate checks below.

### Real integrations

- **Consent and account isolation passed.** Both accounts completed Google consent and appeared as separate connections. Windows DPAPI held distinct Google subjects and refresh credentials. Both accounts refreshed successfully after restarting the Windows test agent.
- **Sign-out during refresh passed.** The test held a real broker response before writing to the vault, signed out the second account, and released the response. The agent discarded it and the second account stayed signed out.
- **Reconnect during refresh passed.** The owner reauthorized the first account while its earlier broker response was held. The agent discarded the earlier response, preserved the new credential revision, and refreshed successfully again.
- **Revocation and recovery passed.** The owner removed the test app's access in Google Account settings. Google rejected refresh, and the broker required reauthorization. Fresh consent restored refresh for the same account.
- **Local infrastructure passed.** All 19 backend integration tests passed against local PostgreSQL and Redis. Ten Windows process tests exercised DPAPI, concurrent writers, restart and lock recovery. The Windows process tests used controlled Google responses for race timing.

### Automated checks

- PC agent MCP regressions: 129 passed across six files, including the 10 Windows process tests above. The 14 focused vault and managed Google tests passed again after the stale-response check was tightened.
- Backend unit/HTTP flow tests: 64 passed. The 19 focused broker and onboarding tests also passed after adding the Android test callback scheme. These use controlled Google responses.
- Core tests: 106 passed. Protocol tests: 57 passed.
- Typechecks and lint passed for API, PC agent, core, protocol and mobile. Shared package build passed.
- Formatting and git diff whitespace checks passed. The Android test APK built successfully and its signature and separate app ID were verified.

### Remaining checks

- The owner connected the second account from the sideloaded Android app. Following Google Cloud API enablement, an authenticated `tools/list` request returned HTTP 200 and the connection check reported 30 tools. The owner will verify an actual read-only Gmail tool call in the production pilot.
- Configure the production OAuth client and HTTPS callback, verify them on the intended host, and complete the Google requirements under [Google production gate](#google-production-gate). Approval of this report is separate from approval to deploy, publish or release.

The first test account is connected again. The second remains signed out from the race test. No production deployment, npm publication or mobile release was made.

## Changed files

- `apps/api/.env.example`
- `apps/api/src/env.ts`
- `apps/api/src/integrations/google-broker.ts`
- `apps/api/src/integrations/service.ts`
- `apps/api/src/lib/privacy.ts`
- `apps/api/src/routes/integrations.ts`
- `apps/api/test/google-broker.test.ts`
- `apps/api/test/google-flow.test.ts`
- `apps/api/test/integrations.int.test.ts`
- `apps/local-agent/src/integrations/account-verify.ts`
- `apps/local-agent/src/integrations/catalog.ts`
- `apps/local-agent/src/integrations/cli.ts`
- `apps/local-agent/src/integrations/config.ts`
- `apps/local-agent/src/integrations/gateway.ts`
- `apps/local-agent/src/integrations/google-broker.ts`
- `apps/local-agent/src/integrations/google-oauth.ts`
- `apps/local-agent/src/integrations/open.ts`
- `apps/local-agent/src/integrations/remote.ts`
- `apps/local-agent/src/integrations/snapshot.ts`
- `apps/local-agent/src/integrations/vault-lock.ts`
- `apps/local-agent/src/integrations/vault.ts`
- `apps/local-agent/package.json`
- `apps/local-agent/src/service.ts`
- `apps/local-agent/test/fixtures/vault-worker.ts`
- `apps/local-agent/test/managed-google.test.ts`
- `apps/local-agent/test/mcp-accounts.test.ts`
- `apps/local-agent/test/mcp-m6.test.ts`
- `apps/local-agent/test/mcp-remote.test.ts`
- `apps/local-agent/test/vault-process.test.ts`
- `apps/mobile/src/features/integrations/account-parts.tsx`
- `apps/mobile/src/features/integrations/integration-detail-screen.tsx`
- `apps/mobile/src/lib/integrations.ts`
- `apps/web/content/privacy.md`
- `docs/managed-google-oauth.md`
- `packages/core/src/integration-accounts.ts`
- `packages/core/src/integrations-view.ts`
- `packages/protocol/src/index.ts`
- `packages/protocol/src/integrations.ts`
- `packages/protocol/src/managed-oauth.ts`
