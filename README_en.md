# Batonbox

[中文](README.md) · [![CI](https://github.com/ppch53/batonbox/actions/workflows/ci.yml/badge.svg)](https://github.com/ppch53/batonbox/actions/workflows/ci.yml) · [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A zero-server “human ↔ AI agent” relay station running on Cloudflare's free tier.**

Batonbox is not just another R2 file-hosting page. It combines private direct file links, Remote MCP, handoffs, and per-folder clipboards in one Cloudflare Worker. A person uploads source material and opens a task; one agent reviews and edits the instructions; another agent claims the task, downloads inputs, uploads results, and delivers. Files and tasks move like a baton between people and multiple agents, with durable state.

- Remote MCP: Streamable HTTP + OAuth 2.1, scoped to exactly one file folder, with separate file read/write and collaboration read/write permissions that can be revoked.
- Handoffs: anchored edits by multiple agents (inline diff + side comments), revision history, atomic claiming, returning, and delivery.
- Per-folder shared clipboard: one plain-text clipboard of up to 64 KiB per folder, with version-conflict handling.
- Private R2 direct links: chunked uploads up to 1 GiB, expiry, download-count limits, and optional link passwords.
- Passkey login, optional Google or Linux.do login, and invite-based “lite” accounts.
- Native HTML/CSS/JS with no frontend build; a single Worker deployable with one click.

![Batonbox home](docs/images/home-light.png)

## Screenshots

| Dark desktop | Mobile home |
|---|---|
| ![Dark home](docs/images/home-dark.png) | ![Mobile home](docs/images/home-mobile.png) |

| Handoff review | Handoff list | Agent OAuth authorization |
|---|---|---|
| ![Handoff review](docs/images/handoff-review.png) | ![Handoff list](docs/images/handoff-list.png) | ![Agent authorization](docs/images/agent-authorize.png) |

## Feature details

- Sign in with a passkey, Google, Linux.do, or a lite account to upload and manage files; visitors download through direct links without signing in.
- Single-file and multi-file selection, drag-and-drop, and paste upload; parallel 8 MiB chunked upload, failed-part retry, and cancellation.
- Shows real file records, upload progress, file sizes, and accumulated download counts.
- Expiry presets, exact expiry times, long-lived links, and extension; policy changes keep the original link.
- Download-count limits, adding quota, removing limits, and explicitly resetting used counts.
- Search, folders, sorting, status filters, and batch copy/extension/settings/deletion.
- Copy direct links in URL, Markdown, or cURL form. Deletion asks for confirmation and blocks later downloads.
- Light/dark themes, mobile card lists and bottom sheets; designed for desktop, iPad, and phone browsers.
- Below the home upload area is the per-folder shared clipboard: up to 64 KiB of plain text per folder with version-conflict handling, suitable for temporary commands, notes, or JSON.

## Typical workflow: one human + two agents

1. **The human uploads and opens a handoff**: upload `sales.csv` to the folder “周报”, create a handoff saying “deduplicate by customer, inspect abnormal rows, return a result CSV”, and attach `sales.csv`.
2. **Agent A reviews and refines the instructions**: for example, Claude uses the `review` prompt to read the handoff through `get_handoff`, then uses `update_handoff` edits to strike ambiguous text, insert acceptance criteria, and optionally add side comments. The human confirms and calls `finalize_handoff`.
3. **Agent B claims and delivers**: for example, Claude Code or Cursor atomically calls `claim_handoff`, obtains input links with `download_file`, uploads a result through `upload_text` or `begin_upload` + `finish_upload`, and completes the handoff with `complete_handoff` plus the result file ID. The human sees completion in the web UI and receives the result direct link.

Files, handoffs, and clipboard contents in the same folder are visible to agents granted that folder. A different folder is an isolated relay line. If two agents claim at the same time, only one succeeds.

## MCP setup

MCP endpoint:

```text
https://files.example.com/mcp
```

The transport is **Streamable HTTP**. On first connection the browser asks you to sign in as an administrator (passkey, Google, or Linux.do), then shows the authorization page: choose one file folder and select file read, file write, collaboration read, and collaboration write permissions. Two agents can relay work by using the same folder name. Folder matching is exact; an empty folder means “ungrouped”. Grants can be inspected and revoked from “Agent grants” in the account menu.

### Claude Code

```sh
claude mcp add --transport http batonbox https://files.example.com/mcp
```

Then run `/mcp` in Claude Code, choose `batonbox`, and complete OAuth sign-in and authorization.

### Cursor

Add this to `~/.cursor/mcp.json` (or a project-local `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "batonbox": {
      "url": "https://files.example.com/mcp"
    }
  }
}
```

Let Cursor reload the configuration, then complete OAuth when prompted.

### Claude.ai / Claude Desktop

Go to **Settings → Connectors → Add connector**, add a custom Remote MCP connector named `batonbox`, enter `https://files.example.com/mcp`, and complete OAuth. Claude connects to Remote MCP from Anthropic's cloud infrastructure, so the site must be publicly reachable over HTTPS.

### Other clients

Any client supporting Remote MCP (Streamable HTTP) with OAuth can try adding `https://files.example.com/mcp`; the authorization flow is the same. Clients that only support local stdio MCP cannot use this service directly.

## Deployment

### One-click deployment

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ppch53/batonbox)

Cloudflare copies the repository, creates the R2 bucket, D1 database, and KV namespace, then prompts for the `SESSION_SECRET` and `SETUP_TOKEN` secrets.

> [!IMPORTANT]
> 1. Before using R2 in a Cloudflare account for the first time, R2 must be enabled in the dashboard. The enablement flow requires a card or PayPal. There is no corresponding charge while usage remains within the free tier (including 10 GB-months of storage).
> 2. `*.workers.dev` is usually unreachable from mainland China networks. If the deployment will be used there, bind a custom domain and set `PUBLIC_BASE_URL` to the final address (for example `https://files.example.com`) **before opening the site for the first time to create the passkey**; a passkey's rpID is bound to the domain where it is created.
> 3. If you use Workers Builds, make sure the deploy command is `npm run deploy`. It runs `wrangler d1 migrations apply DB --remote` before deploying the Worker.

After deployment:

1. If you want a custom domain, bind the final domain and set `PUBLIC_BASE_URL` before opening the site.
2. Open the assigned workers.dev address (or custom domain). The first visit shows the setup wizard; enter `SETUP_TOKEN` to create the administrator passkey, then sign in with that passkey.
3. Optionally enable Google login: set `GOOGLE_CLIENT_ID` and `ALLOWED_EMAILS` in `vars`, and set the secret `GOOGLE_CLIENT_SECRET` (see the Google OAuth notes below).
4. Optionally enable Linux.do login: set `LINUXDO_CLIENT_ID` and `ALLOWED_LINUXDO_IDS` in `vars`, and set the secret `LINUXDO_CLIENT_SECRET` (see the Linux.do notes below).

> [!TIP]
> Optional OAuth variables and secrets can be set either with `npx wrangler secret put` or directly in the Cloudflare dashboard under **Workers & Pages → your Worker → Settings → Variables and Secrets**, with no CLI required.

### Deploy with an AI Agent

If you use a coding agent such as Claude Code, Codex, or Cursor with Wrangler logged in, you can hand the repository directly to the agent. [`AGENTS.md`](AGENTS.md) documents the high-level flow and guardrails. Example prompt:

> Clone `https://github.com/ppch53/batonbox` and deploy it to my Cloudflare account following `AGENTS.md`.

High-level flow (the agent handles exact CLI details):

1. Confirm three choices with you first: R2 is enabled in Cloudflare, whether to bind a custom domain, and which login method(s) to enable (passkey by default; optional Google / Linux.do).
2. Check Wrangler auth, create or reuse R2 / D1 / KV resources, and store live bindings/vars in the git-ignored `wrangler.local.jsonc` without touching the template `wrangler.jsonc`.
3. Configure required secrets (letting you enter third-party OAuth secrets in the Cloudflare dashboard or your own terminal), apply remote D1 migrations, and deploy.
4. Verify `/api/health`, then return the site URL, first-login steps, and MCP endpoint (`https://<domain>/mcp`).

### Manual deployment

```sh
npm ci
npx wrangler login
npx wrangler kv namespace create OAUTH_KV
npx wrangler d1 create batonbox-meta
npx wrangler r2 bucket create batonbox-files
```

Before using R2 in an account for the first time, enable R2 in the Cloudflare dashboard. Put the new KV and D1 IDs into `wrangler.jsonc` (the R2 bucket defaults to `batonbox-files` and can be changed). Keep the existing `assets`, `triggers`, and binding names `FILES` and `DB`. Then set secrets and deploy:

```sh
npx wrangler secret put SESSION_SECRET   # at least 32 characters; openssl rand -hex 32
npx wrangler secret put SETUP_TOKEN      # at least 16 characters; openssl rand -hex 32 also works
npm run deploy                           # applies D1 migrations, then deploys the Worker
```

Optional Google login: set `GOOGLE_CLIENT_ID` and `ALLOWED_EMAILS` in `vars`, then run `npx wrangler secret put GOOGLE_CLIENT_SECRET`. The OAuth client type is **Web application**. Enter the authorized redirect URI exactly as `https://files.example.com/api/auth/google/callback` and request only `openid email profile`. For a custom domain, add `"routes": [{ "pattern": "files.example.com", "custom_domain": true }]` to `wrangler.jsonc` and set `PUBLIC_BASE_URL`. If a custom domain is planned, finish this before creating the administrator passkey on the first visit, because passkeys are verified against the creation domain.

Optional Linux.do login: create an application at <https://connect.linux.do> under “我的应用接入 → 申请新接入”, and enter the callback exactly as `https://files.example.com/api/auth/linuxdo/callback`. Set `LINUXDO_CLIENT_ID` and `ALLOWED_LINUXDO_IDS` in `vars`, then run `npx wrangler secret put LINUXDO_CLIENT_SECRET`.

**Obtaining allowlist IDs**: use only the `id` returned by the Connect OAuth user-info endpoint, `https://connect.linux.do/api/user`; separate multiple IDs with commas. For initial setup, follow the [official Connect authorization-code flow](https://wiki.linux.do/Community/LinuxDoConnect) to authorize your own account, exchange the code on the server, and request that endpoint with `Authorization: Bearer <access_token>`. Check the returned `id` before adding it to `ALLOWED_LINUXDO_IDS`; use the token only for this lookup and keep it out of configuration and logs. Whether forum profile IDs, including `user.id` from `https://linux.do/u/<username>.json`, match Connect IDs has not been verified, so do not copy them directly into the administrator allowlist. Once the site has a valid allowlist, an account that completes its own Connect authorization but is refused by Batonbox also sees the Connect ID returned by that endpoint in the rejection message. Linux.do login stays disabled while the allowlist is empty or invalid.

Linux.do administrators have the same full administrative rights as Google administrators. Sign-in must use the canonical domain (`PUBLIC_BASE_URL`) matching the registered callback; other hostnames are refused. Removing an ID immediately invalidates that account's sessions, passkeys, and Agent (MCP) access. Forum status (inactive / silenced) is checked only during Linux.do sign-in; while silenced, Linux.do sign-in is refused but registered passkeys still work. Batonbox stores no Linux.do tokens.

### Upgrading from an older version

Keep personal production configuration in the git-ignored `wrangler.local.jsonc`: copy `wrangler.jsonc`, then fill in real KV / D1 IDs, bucket names, and vars. Instances deployed before the Batonbox rename should keep the old Worker `name` `r2-direct-links` and D1 `database_name` `r2-links-meta` in this local configuration, avoiding accidental creation of a parallel set of resources. Then run:

```sh
npx wrangler d1 migrations apply DB --remote -c wrangler.local.jsonc && npx wrangler deploy -c wrangler.local.jsonc
```

Without a local configuration, `npm run deploy` can also upgrade: every statement in the first migration uses `IF NOT EXISTS`, so it is a no-op for an existing database and existing data is retained. Note that bindings and `vars` in `wrangler.jsonc` overwrite the live Cloudflare dashboard configuration during deployment. Before deploying an existing site, copy the live `FILES.bucket_name`, `DB.database_id`, `OAUTH_KV.id`, and enabled `GOOGLE_CLIENT_ID`, `ALLOWED_EMAILS`, `LINUXDO_CLIENT_ID`, `ALLOWED_LINUXDO_IDS`, and `PUBLIC_BASE_URL` values back into local configuration. Existing secrets such as `SESSION_SECRET` are retained; leave unused optional vars empty.

After going live, verify login, R2 upload, direct-link download in a private/incognito browser, and scheduled cleanup in the real account. No VPS or frontend build command is needed. If the R2 bucket is also used by other public workloads, review those uses before changing public access.

## Architecture

| Part | Purpose |
|---|---|
| `public/` | Native HTML/CSS/JS frontend wired to the API, no build step |
| `src/index.js`, `src/mcp.js` | Worker entry, Agent OAuth authorization, and MCP tools |
| `src/worker.js` | Cloudflare Worker: Google / Linux.do OAuth, management API, and downloads |
| R2 bucket | File contents under the `_r2links/v1/data/` prefix |
| Cloudflare D1 | File records, upload jobs, expiry, and atomic download counters |
| `sdk/client.js` | Frontend SDK matching the browser implementation |
| `migrations/` | D1 schema migrations (`wrangler d1 migrations apply`) |
| `API.md` | API and data conventions |
| `AGENTS.md` | High-level deployment flow and guardrails for AI agents |
| `TEST_REPORT.md` | Automated-test and browser acceptance record |

The download hostname is bound to the **Worker**. The R2 bucket remains private, and every download passes through the Worker so expiry and count policies can be enforced. The frontend, API, and download paths share the same domain.

## Configuration

`vars` in `wrangler.jsonc`:

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `GOOGLE_CLIENT_ID` | Google login only | — | Google OAuth Web client ID; without it, Google login is disabled |
| `ALLOWED_EMAILS` | Google login only | — | Google emails allowed to manage files, comma-separated |
| `LINUXDO_CLIENT_ID` | Linux.do login only | — | Linux.do Connect application client ID |
| `ALLOWED_LINUXDO_IDS` | Linux.do login only | — | Numeric Linux.do Connect user IDs allowed to sign in, comma-separated |
| `PUBLIC_BASE_URL` | No | request origin | Public origin used for direct links and OAuth callbacks |
| `MAX_FILE_BYTES` | No | `1073741824` (1 GiB) | Per-file size limit |
| `DEFAULT_TTL_SECONDS` | No | `604800` (7 days) | Default retention period |
| `EXPIRED_RETENTION_SECONDS` | No | `86400` (24 hours) | Recovery retention after expiry or count exhaustion |

Secrets (`npx wrangler secret put …`):

| Variable | Required | Purpose |
|---|---|---|
| `GOOGLE_CLIENT_SECRET` | Google login only | Google OAuth Web client secret |
| `LINUXDO_CLIENT_SECRET` | Linux.do login only | Linux.do Connect application client secret |
| `SESSION_SECRET` | Yes | Random value of at least 32 characters; signs session cookies and password hashes |
| `ADMIN_API_TOKEN` | No | Independent random value of at least 32 characters for the automation management API; browsers use login cookies only |
| `SETUP_TOKEN` | Passkey login only | Random value of at least 16 characters; first setup and passkey recovery token |

## Login methods

- **Passkeys (recommended)**: when no Google or Linux.do variables are configured, the first visit shows the setup wizard. Enter `SETUP_TOKEN` to create an administrator passkey, then sign in without a password (a discoverable credential; no username needed). If the passkey is lost or the domain changes, use “Lost the passkey or changed domains? Add one with the setup token” in the login dialog to create a new passkey for the current canonical domain. When changing domains, update `PUBLIC_BASE_URL` first and open the new domain; a Google or Linux.do administrator can also add one from the account menu. The account menu's “Passkeys” section can register multiple passkeys for the same account or delete them (the last one cannot be deleted).
- **Google login (optional)**: enabled after configuring `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `ALLOWED_EMAILS`. Allowlisted emails can sign in and register their own passkeys. Removing an email from the allowlist invalidates both its sessions and passkeys.
- **Linux.do login (optional)**: enabled after configuring `LINUXDO_CLIENT_ID`, `LINUXDO_CLIENT_SECRET`, and `ALLOWED_LINUXDO_IDS`. Access is controlled by immutable numeric Connect user IDs, and these accounts have the same full administrative rights as Google administrators. Sign-in must use the canonical domain matching the callback. Removing an ID invalidates that account's sessions, passkeys, and Agent access. Inactive/silenced forum status is checked only during Linux.do sign-in, and Batonbox stores no Linux.do tokens.
- **Lite accounts**: username/password accounts independent of the owner login method; see below.

## File rules

- Defaults: 7-day retention, unlimited downloads, and a 1 GiB per-file limit.
- Normal retention starts when upload completion is committed; an exact custom time takes effect at that time.
- Expired files immediately reject new downloads. By default they remain recoverable for 24 hours, then are cleaned in batches every 5 minutes.
- Files whose download count is exhausted also remain for 24 hours before cleanup, including long-lived files. Raising the limit or explicitly resetting the counter during this window restores downloads and cancels cleanup.
- Each cleanup run removes at most 4 files and 4 timed-out upload jobs, matching the Workers Free subrequest limit.
- Manual deletion immediately blocks later downloads and cannot be undone; bytes already sent cannot be recalled.
- One download counts once: normal GET and Range GET including the file start count. Within 1 hour after that count, Range GETs from the same IP that do not include the file start (parallel segments and resumed downloads) do not count again, and the remaining segments can finish even when the last count has just been used. Resuming after 1 hour counts as a new download. Within the window, each file keeps resumption records for at most the 50 most recent clients (identified by salted IP hash). If a client is evicted, its resumed download counts again; if the count is exhausted, the response is 410. HEAD, 304, and invalid requests do not count. A download interrupted after bytes start still counts.
- Shared links may have an access password (4–128 characters): signed-in site users (including lite users) are not restricted; `curl -u ':password'` or a download tool's Basic authentication can download directly; browsers first see a password page and, after a correct entry, can use the same path without the password for 24 hours. Password guessing is limited per file and IP to 10 attempts in 15 minutes and does not affect account login. Changing or removing a password invalidates prior unlocks. MCP `download_file` returns a direct link with a 10-minute unlock parameter for protected files.
- Changing the download-count limit does not reset the accumulated count; resetting requires explicit administrator action.
- Logins (Google, Linux.do, and lite accounts) are long-lived: opening the page renews them automatically, and re-login is needed only after 400 consecutive days without a visit (the browser cookie limit). Signing out clears only the current browser. “Sign out all devices” invalidates that account on every device. Removing an email or Linux.do ID from the allowlist, or changing `SESSION_SECRET`, also invalidates existing sessions.

## Lite accounts

Lite accounts are convenient for temporary file transfer on another computer, or for giving someone limited access. They need neither Google nor Linux.do login, nor extra configuration:

- Sign in as an administrator (passkey, Google, or Linux.do), generate an invite code under “Lite accounts” in the account menu, and send the invite link. Each invite can register one account, is valid for 7 days, and unused invites can be revoked.
- The recipient opens the invite link (or chooses “Have an invite code? Register” in the login dialog), chooses a username and a password of at least 8 characters, and then signs in with that username and password.
- Lite accounts can use the whole home page: upload, file list, download, delete, edit expiry and counts, and clipboard. Files and clipboard contents are shared with the owner. They cannot use handoffs, Agent grants, or send invites.
- Accounts can be deleted in the same menu; deletion invalidates their login immediately. If a password is forgotten, delete the account and send a new invite.
- Login and registration attempts combined: at most 10 attempts per IP in 15 minutes, and at most 50 site-wide (successful attempts included), after which attempts are temporarily locked. Google / Linux.do login is unaffected.
- Passwords are stored in D1 as salted hashes mixed with `SESSION_SECRET`. Changing `SESSION_SECRET` invalidates all lite-account passwords; delete and re-invite those accounts.

## Agent file handoff (MCP)

In a client supporting remote MCP and OAuth, add `https://files.example.com/mcp`, choose Streamable HTTP, and sign in as an administrator (passkey, Google, or Linux.do). The authorization page chooses one file folder plus read, upload, and collaboration read/write permissions. The input lists existing folder candidates for the current account. Two agents can hand off files by entering the same folder name. Folder matching is exact; empty authorizes only ungrouped files. The account menu in the file list can inspect and revoke each agent grant.

| MCP tool | Operation |
|---|---|
| `upload_text` | Upload up to 64 KiB of UTF-8 text and return the file ID and direct link |
| `begin_upload`, `finish_upload` | Create a binary upload, HTTP PUT each part to the returned template URL, collect each part's `data`, then commit the merge |
| `list_files`, `get_file` | Page through files in the authorized folder and inspect state/remaining count by ID |
| `download_file` | Obtain a direct link and download raw bytes with HTTP GET, retaining expiry and count policy |
| `get_workspace_context` | Check current folder, agent label, grants, available tools, and prompts |

The connection handshake (`initialize`) describes the current folder and read/write permissions. Review feedback is normally conversational; when writing it back, use `update_handoff` edits to strike, rewrite, or insert anchored text in the handoff body (`find`+`replace`, `before`/`after`+`insert`, `append`, `replaceAll`) and use `summary` to explain the round in one or two sentences. Claim the handoff when taking execution. Issued multipart URLs can only write bytes to that temporary upload job and remain valid for up to 24 hours. Publishing the file requires `finish_upload` from the same grant. Revoking an agent does not revoke public direct links already shared; those continue under their original policy.

## Handoffs and shared clipboard

Below the home upload area is the shared clipboard. Clicking a folder switches to the same folder used by agents. “Handoffs” in the top navigation opens the collaboration space. Handoffs, clipboards, and attachments are isolated by folder; the empty folder means “ungrouped”. Both features reuse the existing D1 `records` table.

For example, upload a raw CSV to the “周报” folder, create a handoff saying “deduplicate by customer and return abnormal rows”, and attach the file. The processing agent claims it, uploads the result CSV, and completes the handoff with the result file ID. A handoff can attach 0–20 input files; completion requires 1–20 result files. If two agents claim at the same time, only one succeeds. The claimant can return the handoff, and the web administrator can also return an in-progress handoff so another agent can take it.

| Operation | MCP tool / prompt | Scope |
|---|---|---|
| Inspect tasks, revisions, and attachment IDs. `availableActions` in handoff details lists currently valid write operations | `list_handoffs`, `get_handoff`, `list_handoff_revisions` | `collab:read` |
| Create, revise, finalize, claim, return, and submit results | `create_handoff`, `update_handoff`, `finalize_handoff`, `claim_handoff`, `return_handoff`, `complete_handoff` | `collab:write` |
| Start a discussion | `align` prompt | `collab:write` |
| Review. Read-only agents respond in conversation; agents with write permission can write feedback back to a pending handoff | `review` prompt | `collab:read` |
| Claim and deliver. May use same-folder result file IDs supplied by collaborators | `deliver` prompt | `collab:read` and `collab:write` |
| Read clipboard | `get_clipboard` | `collab:read` |
| Save or clear clipboard | `set_clipboard` | `collab:write` |

Each folder shares one plain-text clipboard of up to 64 KiB, suitable for temporary commands, notes, or JSON. Saving uses the current version obtained by reading or by a handoff. If someone else saves first, the web UI preserves your draft and shows the latest content so you can decide what to do. An empty string clears the clipboard while the version continues to increase.

Existing agents need a new grant with collaboration permissions selected. For complete file tasks, select file read, file upload, and collaboration read/write together. Files attached to handoffs continue to follow their own expiry times and download-count policies.

## Free tier

Use Workers Free and R2 Standard. Current official quotas: R2 provides 10 GB-months, 1 million Class A operations, and 10 million Class B operations per month; Workers provides 100,000 requests per day; D1 provides 5 million rows read, 100,000 rows written, and 5 GB total storage per day. R2 does not charge egress per GB.

Other projects in the account consume their own quotas. The file list reads all file records on every load, the home page refreshes every 2 minutes (clipboard every 30 seconds), and scheduled cleanup reads only pending rows through indexes. The code does not enforce an account-level 10 GB hard cap and does not delete unexpired files to limit cost. The page overview counts only completed uploads in this site and cannot replace account-wide R2 billing.

## Local development and testing

Node.js 24 is recommended. Run:

```sh
npm run check
npm test
```

Before the first local run, execute `npm run db:migrate:local` to initialize local D1, then use `npm run dev` to start Wrangler. To enable Google login locally, add `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `ALLOWED_EMAILS` to `.dev.vars`; for Linux.do login add `LINUXDO_CLIENT_ID`, `LINUXDO_CLIENT_SECRET`, and `ALLOWED_LINUXDO_IDS` (see `.dev.vars.example`). `test/preview-server.js` is only for local UI integration: it uses in-memory R2, SQLite, and mocked Google / Linux.do responses, never connects to a real account, does not persist uploads, and is not for production deployment. It is not inside `public/` and is not published as a static asset.

README screenshots can be regenerated with `npm run docs:screenshots`; output is written to `docs/images/`.

### Collaboration-space integration

Visit `/collaboration?folder=folder-name` (`/collaboration.html` is also supported). For isolated integration: run `node test/preview-server.js --port 8787`, then open `http://127.0.0.1:8787/collaboration?folder=integration`. This runs the real Worker REST, SQL, and multipart processing; only Google / Linux.do responses and R2 storage are local test doubles. It cannot replace acceptance against real Google / Linux.do / R2 on the target domain. In `npm test`, `collaboration-api.test.js` directly uses the web data layer to verify REST/MCP bidirectional visibility, claiming races, version conflicts, cursor pagination, and real byte round trips.

With local Chrome installed, `npm run test:linuxdo-ui` verifies the Linux.do login UI, passkey coexistence, and canonical-origin behavior (the preview server uses `--linuxdo`); `npm run test:clipboard-ui` verifies drafts, leave warnings, conflicts, and the mobile home layout in an independent browser and temporary local service.

### Local MCP integration test

`npm run test:agent-ui` uses local Chrome and a temporary Worker to check both client connection methods (dynamic registration and HTTPS client metadata documents). The browser submits allow, deny, and revoke forms, using a mocked Google account and local callback, then verifies that token exchange can list MCP tools.

Use an independent local Wrangler configuration with test R2, D1, and KV bindings. Run `npm run db:migrate:local` first. In the test instance `.dev.vars`, set `ALLOWED_EMAILS=agent@example.test`, `SESSION_SECRET=r2-test-session-secret-for-local-qa-only-0123456`, and any non-empty test values for the two Google client variables. Start `wrangler dev --local --port 8791`, then run `node test/agent-e2e.mjs`. The script injects a local test login session and verifies OAuth registration, authorization confirmation, PKCE token exchange, MCP tools, folder isolation, binary handoff, and revocation. Real Google account login still needs acceptance on the target domain.

## Non-goals

Batonbox focuses on lightweight private direct links and folder-isolated task handoff between people and AI agents. It does not try to be:

- a multi-cloud or multi-backend aggregated drive;
- an image host or public image-hosting service;
- an online video-transcoding or media-processing platform;
- a CDN download site for high-volume public distribution.

## Disclaimer

Use only in compliance with applicable law, Cloudflare's service terms, and third-party rights. Self-hosters are responsible for the compliance of content stored and distributed by their deployment, and for monitoring their own Cloudflare usage and bill. The code has no account-level 10 GB or cost hard cap and will not automatically prevent overuse or abuse.

## Official references

- [R2 pricing](https://developers.cloudflare.com/r2/pricing/)
- [R2 limits](https://developers.cloudflare.com/r2/platform/limits/)
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)
- [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
- [Linux.do Connect wiki](https://wiki.linux.do/Community/LinuxDoConnect)
- [Claude Code MCP](https://code.claude.com/docs/en/mcp)
- [Cursor MCP](https://cursor.com/docs/mcp)
- [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

## Acknowledgments

Thanks to the [LINUX DO](https://linux.do) community for discussion and support, and for providing LINUX DO Connect authentication.

## License

[MIT](LICENSE)
