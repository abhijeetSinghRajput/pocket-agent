# Google Search Console connector

Google has no documented Search Console MCP server (checked 2026-12-12), so the PC agent has one built in (from 3.8.0).
It calls Google's official Search Console API (`https://searchconsole.googleapis.com`) with the connection's own Google token. It signs in through Pocket Agent's managed Google app, like Gmail and Calendar.

- Registry entry: `google-search-console` in `packages/core/src/mcp-registry.ts`.
  - Template: `google_search_console`.
  - Scope: `https://www.googleapis.com/auth/webmasters`.
  - Catalog switch: `CATALOG_GOOGLE_SEARCH_CONSOLE` (with `OAUTH_BOUND_COMPLETION_REQUIRED`).
  - Minimum PC version: 3.8.0.
- Server: `apps/local-agent/src/integrations/builtin-servers.ts`. It runs in process with one instance per connection. Each instance gets only that connection's authenticated fetch: the gateway's `Upstream` adds and refreshes the token.
- The config file stores it as an ordinary `http` Google connection to the API host. Older PCs and apps read it unchanged; a PC older than 3.8.0 can't reach it and shows an error.
- Approvals:
  - `add_site`, `submit_sitemap`, `delete_site` and `delete_sitemap` are sensitive. They always ask on the phone and can never be set to Allow.
  - The registry list is applied in code as well as from the config file, so editing the file can't pre-approve them.
- Sign-in:
  - A 401 refreshes the token once.
  - If the refresh fails or the token is revoked, the connection is marked as needing sign-in. A write is never re-run automatically.

## Tools (every method of the API that still works)

| Tool | API method | Kind |
|---|---|---|
| `list_sites` | sites.list | read |
| `get_site` | sites.get | read |
| `add_site` | sites.add | asks every time |
| `delete_site` | sites.delete | asks every time |
| `list_sitemaps` | sitemaps.list | read |
| `get_sitemap` | sitemaps.get | read |
| `submit_sitemap` | sitemaps.submit | asks every time |
| `delete_sitemap` | sitemaps.delete | asks every time |
| `query_search_analytics` | searchanalytics.query | read |
| `inspect_url` | urlInspection.index.inspect | read |

`query_search_analytics` accepts Google's full request:
- dimensions, including HOUR and BRANDED_CLASSIFICATION;
- `type` and `scope` (including GENERATIVE_AI);
- filter groups and filter lists;
- `aggregationType` and `dataState`;
- `rowLimit` up to 25,000, and `startRow`.

Enum values use Google's own spelling (upper case).

**Not offered, because Google's API has no method for them:**
- Request indexing, or a live URL test. URL Inspection reports the indexed version only.
- Removals; Page indexing / coverage reports; Core Web Vitals; Links.
- Manual actions; security issues.
- User and permission management; change of address; disavow.
- Adding or removing creator-profile properties.
- The Mobile-Friendly Test: retired in Dec 2023, so it isn't offered.

**Separate Google APIs (not included):**
- Ownership verification: the Site Verification API, scope `siteverification`. `add_site` leaves the property unverified.
- The Indexing API: only for JobPosting and BroadcastEvent pages.

**Quotas (Google):**
- URL Inspection: 2,000 a day and 600 a minute per property.
- Search Analytics: 1,200 a minute per property and per user.

The tools report quota errors in plain words.

## Owner setup (one time)

Do this in the managed Google project, the one holding `GOOGLE_MCP_CLIENT_ID`:
1. Enable **Google Search Console API**.
2. In Google Auth Platform → Data Access, add `https://www.googleapis.com/auth/webmasters`. No new client, redirect URI or secret is needed.
3. Check whether Data Access marks the scope *sensitive*.
   - If it does, submit it for verification. You'll need a scope justification and a demo video showing consent and the tools in use; review takes up to about 10 days.
   - Until it is verified, users see Google's "unverified app" screen, and new users count toward the project's lifetime 100-user cap.
   - The scope is not restricted, so no new security assessment is needed.
4. Set `CATALOG_GOOGLE_SEARCH_CONSOLE=true` on Render once the scope is verified (and the PC agent 3.8.0 is published).
