# AGENTS.md

Batonbox is a single Cloudflare Worker (R2 + D1 + KV) with a vanilla HTML/CSS/JS frontend (`public/`) and no frontend build step.

## Deploying to Cloudflare (for AI Agents)

Follow this high-level flow when asked to deploy or upgrade Batonbox for a user; adapt exact `wrangler` commands to the user's environment and see `README.md` / `README_en.md` for configuration details.

1. **Confirm user choices first**:
   - Cloudflare R2 must already be enabled in the dashboard (Cloudflare requires a card or PayPal on file).
   - Whether to bind a custom domain (recommended for mainland China access where `*.workers.dev` is typically unreachable).
   - Which administrator login method(s) to enable: default **Passkey** (`SETUP_TOKEN`), optional **Google** (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `ALLOWED_EMAILS`), and/or optional **Linux.do** (`LINUXDO_CLIENT_ID` / `LINUXDO_CLIENT_SECRET` / `ALLOWED_LINUXDO_IDS`).
2. **Verify auth and prepare resources**:
   - Check Wrangler login state, then create or reuse the R2 bucket (`FILES`), D1 database (`DB`), and KV namespace (`OAUTH_KV`).
3. **Isolate live config in `wrangler.local.jsonc`**:
   - Copy `wrangler.jsonc` to the git-ignored `wrangler.local.jsonc` and fill in real resource IDs, optional `routes` + `PUBLIC_BASE_URL`, and optional OAuth `vars`.
   - Never commit real IDs, personal domains, or secrets to `wrangler.jsonc` or Git.
4. **Configure Secrets**:
   - Set `SESSION_SECRET` (≥ 32 chars) and, if using Passkeys, `SETUP_TOKEN` (≥ 16 chars) via `wrangler secret put ... -c wrangler.local.jsonc`.
   - For optional third-party OAuth (`GOOGLE_CLIENT_SECRET` / `LINUXDO_CLIENT_SECRET`), let the user enter them directly in the Cloudflare Dashboard (**Workers & Pages → Settings → Variables and Secrets**) or their own terminal rather than pasting secrets into tracked files or logs.
5. **Migrate, deploy, and verify**:
   - Run remote D1 migrations and deploy using `-c wrangler.local.jsonc`, verify `GET /api/health` returns `ok`, and confirm `git status` is clean.
   - Hand back the live site URL, first-login instructions, and MCP endpoint (`https://<domain>/mcp`).

## Guardrails

- **Bind custom domain before first passkey**: set custom domain + `PUBLIC_BASE_URL` *before* the user visits the site to create the first passkey (WebAuthn `rpID` is bound to the creation domain).
- **Upgrading an existing instance**: keep the existing Worker `name` (e.g. legacy `r2-direct-links`), D1/R2/KV bindings, and live `vars` in `wrangler.local.jsonc`. `wrangler deploy` overwrites dashboard `vars` with the config file.
- **OAuth callback URLs**: Google uses `/api/auth/google/callback`; Linux.do uses `/api/auth/linuxdo/callback` (strictly on the canonical origin `PUBLIC_BASE_URL`).
- **Backwards-compatible internals**: keep the `_r2links/` storage prefix (`src/records.js`) and `__Host-r2links_*` cookie names (`src/worker.js`) unchanged so existing deployments upgrade without data or session loss.

## Local Development & Verification

```sh
npm ci
npm run check
npm test
npx wrangler deploy --dry-run --outdir dist
```
