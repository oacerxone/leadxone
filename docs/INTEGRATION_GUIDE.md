# Integration Guide

Leadxone connects to email mailboxes, websites, Meta Ads, and AI agents using official protocols and least-privilege credentials stored in the local encrypted vault.

---

## 1. Email Providers (`Integrations -> Email accounts`)

All adapters implement `EmailAdapter` in `src/server/providers/email.ts`.

### Guided setup (`/email-setup`)
**Integrations, Add account** asks for the address, finds the provider from its MX records, shows the steps for that provider, checks the domain and sends a test.
- **Gmail and Google Workspace** use an app password by default (2-Step Verification required). OAuth, described below, is the alternative when an administrator has switched app passwords off.
- **Microsoft** uses OAuth, because Microsoft is retiring password sign-in for SMTP. Registering the app needs a Microsoft Entra tenant, so a personal Outlook.com user needs an Azure account first.
- **Domain check** looks up SPF, DKIM and DMARC and gives the records to add. A campaign cannot start when SPF is missing and no DKIM key is found. DKIM keys can only be found by selector name, so enter the selector if the provider uses its own. The check reads DNS; it cannot prove that the provider signs each message, so send a test to another provider as well.
- **Personal addresses** (gmail.com, outlook.com and similar) have no domain to verify.

### Ready-made drip campaigns (`/campaigns/start`)
Six sequences in `src/shared/sequences.ts`. The result is an ordinary draft that needs approval. Only people who match at approval are enrolled. To let later enquiries join, choose "Add new people automatically" (`join` in the API): this drafts a workflow from a form or Meta lead trigger to `action.add_to_campaign`, which a person publishes separately. Agents use `list_drip_sequences`, `create_drip_campaign` and `check_email_domain`.

### Practice Account (`sandbox`)
- Requires no credentials and sends nothing over the network.
- Use the **Practice: answer as ...** controls on sent messages in **Inbox** to test replies, bounces, and workflow cancellation safely.

### Gmail / Google Workspace (`gmail`, OAuth 2.0 + PKCE)
1. In Google Cloud Console, create a project and enable the **Gmail API**.
2. Configure the OAuth Consent Screen (`External` with your address as a test user, or `Internal` for Google Workspace).
   - Note: Google expires refresh tokens after 7 days while an external consent screen remains in `Testing`.
3. Create a **Web application** OAuth client and add the authorized redirect URI:
   ```text
   http://localhost:4700/oauth/callback
   ```
   (Replace `4700` if `LEADXONE_PORT` is changed.)
4. Enter the Client ID and Client Secret in Leadxone and click **Save and sign in**. Leadxone requests `openid email gmail.send gmail.readonly` with PKCE (`S256`) and a single-use `state`.

### Outlook / Microsoft 365 (`microsoft`, OAuth 2.0 + PKCE)
1. In Microsoft Entra (`entra.microsoft.com`), create an **App registration**.
2. Add a **Web** redirect URI: `http://localhost:4700/oauth/callback`.
3. Under **API permissions**, add delegated Microsoft Graph permissions: `Mail.Send`, `Mail.Read`, `User.Read`, `offline_access`.
4. Create a client secret, enter Client ID + Secret in Leadxone, and sign in.

### Any Mailbox (`smtp` + IMAP)
- Enter SMTP host, port (`587` STARTTLS or `465` TLS), username, and password/app password.
- Add IMAP settings (`993` TLS) to enable reply detection, bounce parsing, and Sent-folder reconciliation.

### Transactional APIs (`resend`, `postmark`)
- **Resend:** Enter your API key and ensure the sender's domain is verified in Resend.
- **Postmark:** Enter your Server API token and use a `broadcast` message stream for marketing mail.
- Both are **send-only** adapters (`canReceive: false`). Set `reply_to` to a connected IMAP/Gmail/Microsoft mailbox to capture replies.

---

## 2. Public Website Collector (Forms, Webhooks & Tracking)

Because Leadxone runs on `127.0.0.1`, external visitors cannot reach it directly. The public collector acts as an unprivileged drop-box: it accepts form posts, webhooks, and signed unsubscribe/open/click requests, and queues them until Leadxone polls it with HMAC-signed requests (`X-LX-Time`, `X-LX-Nonce`, `X-LX-Sign`).

### Option A: PHP Host (`collector/php/`)
Works on any PHP 7.4+ host with PDO (SQLite by default, or MySQL).
1. Upload `collector/php/index.php` and `collector/php/.htaccess` to an HTTPS folder on your web host.
2. Copy `collector/php/config.sample.php` to `config.php`.
3. In Leadxone, open **Integrations -> Website collector**, save the HTTPS URL to `index.php`, click **Show the key**, and paste it into `config.php` as `'key'`.
4. Optional: set `'dsn'`, `'user'`, `'password'` for MySQL, or leave blank to use a randomized-filename SQLite queue inside `data/` (protected by `.htaccess`).
5. Click **Test the connection** in Leadxone.

### Option B: Cloudflare Worker + D1 (`collector/worker/`)
1. Create a D1 database:
   ```bash
   cd collector/worker
   npx wrangler d1 create leadxone
   ```
2. Put the returned `database_id` into `collector/worker/wrangler.toml`.
3. Set the shared key from Leadxone:
   ```bash
   npx wrangler secret put LEADXONE_KEY
   ```
4. Deploy with `npx wrangler deploy`, paste the `https://...workers.dev` URL into Leadxone, and run **Test the connection**.

### Polling vs Direct Local Endpoints
- **With a collector:** Leadxone automatically pushes the active form/webhook registry (`?a=config`), polls queued events (`?a=pull`) every minute, and acknowledges processed items (`?a=ack`) once committed locally.
- **Without a collector:** Forms (`/public/forms/:key`) and webhooks (`/hooks/:key`) only accept requests from this computer (`127.0.0.1`), and optional open/click/remote-unsubscribe tracking links stay off.

---

## 3. Meta Advertising & Lead Forms (`Integrations -> Meta`)

Leadxone uses the official Meta Graph / Marketing API (`src/server/providers/meta.ts`, default `v26.0`) and signs requests with `appsecret_proof` when an App Secret is provided.

### Setup
1. Create a **Business** app at `developers.facebook.com` and add the **Marketing API** product.
2. Either:
   - Create a **System User** in Meta Business Settings, assign your Ad Account and Facebook Page, and generate a token with scopes: `ads_read`, `ads_management`, `leads_retrieval`, `pages_show_list`, `pages_read_engagement`, `pages_manage_ads`, `business_management`; **or**
   - Enter App ID + App Secret and click **Sign in with Facebook instead** (redirect URI `http://localhost:4700/oauth/callback`).
3. Click **Save and check** to run Meta diagnostics (`POST /api/w/:ws/meta/diagnose`), then pick your Ad Account and Page.

### Permissions, App Review & Safety Controls
- For assets you own in your Business Manager, Standard Access is typically sufficient. Accessing external client assets requires Meta **App Review** and **Business Verification**.
- Leadxone **always creates campaigns, ad sets, and ads as `PAUSED`**. Activation (`ACTIVE`) and budget increases are `human`-scoped actions subject to workspace limits (`maxAdDailyBudget`, `maxAdTotalDaily`) and optional passcode verification.
- Lead forms (`<pageId>/leadgen_forms`) and daily campaign insights (`<adAccountId>/insights`) are synchronized by polling—no public webhook exposure is required.

---

## 3b. Google Sheets, Excel and Word

### Read leads from an online sheet (`Integrations -> Google Sheets and online files`)
No Google sign-in is needed. In Google Sheets choose **Share**, set "General access" to **Anyone with the link** and **Viewer**, open the right tab and paste the address. Dropbox links and any https address of a `.csv` or `.xlsx` file work too.

- Leadxone reads every 15 minutes, hour, 6 hours or day. Only new and changed rows are processed; the sheet is never written to.
- People deleted in Leadxone are not added again. The do-not-email list always wins. Consent is recorded only when a row first appears.
- Anyone who has the link can read the sheet, so keep private columns elsewhere.
- OneDrive and SharePoint links are not supported: they return a web page. Import the file instead.
- Old `.xls` files must be saved as `.xlsx` first.
- A sheet in a copied or imported workspace arrives paused.

### Write to Google Drive (`Integrations -> Google Drive`)
Creates a Google Sheet of all contacts, and the 30-day report as a Sheet or Doc, on request or daily. Uses the permission `drive.file`, which reaches only files that Leadxone created.

1. In Google Cloud, create a project and turn on the **Google Drive API**.
2. On the consent screen add `.../auth/drive.file`. Publish the app, or choose "Internal" with Workspace; in "Testing" the sign-in ends every 7 days.
3. Create an OAuth client of the type **Web application** with the redirect address `http://localhost:4700/oauth/callback`.
4. Paste the client ID and secret, then sign in.

Each update replaces the whole file, so edits made in it are lost.

### Files on this computer (`Files`)
Word and Excel reports, exports and documents are saved in `exports/<workspace>/` in the data folder. Sources: the buttons on Files and Analytics, the workflow steps `action.report` and `action.export`, the CLI (`leadxone report <workspace> --format docx`) and the MCP tools `save_report_file`, `save_word_document` and `save_excel_file`. Agents can add files but cannot list, read or delete them.

### Brand kit (`Settings -> Brand kit`)
Description, audience, services, approved facts, tone, words to avoid, guidelines, common questions, logo and colours. Agents read it with `get_brand_kit`, which also lists what is missing. Only people can change it.

---

## 4. MCP & CLI for Claude Code, Codex & AI Agents

Leadxone ships a local stdio MCP server (`leadxone mcp`) and HTTP-backed CLI (`leadxone`) so AI agents can build campaigns, workflows, landing pages, Meta drafts, and reports without touching source code.

### Step 1: Create a Scoped Access Key
In the UI under **AI agents -> Connect an agent**, click **New key** and choose scopes:
- `read`: workspaces, business config, analytics, recommendations, templates, preflight checks
- `leads`: search contacts, view lead profiles, read inbox threads/replies
- `draft`: create/update campaign drafts, workflow drafts, email templates, landing pages, Meta ad drafts, reply drafts
- `execute`: add leads/notes/tasks, test workflows, pause automation, request approvals, claim/complete `ai_tasks`, add suppressions

Or via CLI:
```bash
npm run leadxone -- token create "Claude Code" --scopes read,leads,draft,execute
```

### Step 2: Configure Your Client

**Claude Code** (auto-generated in UI under **AI agents**):
```bash
claude mcp add leadxone -e LEADXONE_TOKEN=<your-token> -- node /absolute/path/to/Leadxone/dist/cli.mjs mcp
```
Or run `npm run leadxone -- mcp config` to generate a key and print ready-to-paste config.

**OpenAI Codex (`~/.codex/config.toml`):**
```toml
[mcp_servers.leadxone]
command = "node"
args = ["/absolute/path/to/Leadxone/dist/cli.mjs", "mcp"]
env = { LEADXONE_TOKEN = "<your-token>" }
```

**Generic MCP Clients (`mcpServers` JSON):**
```json
{
  "mcpServers": {
    "leadxone": {
      "command": "node",
      "args": ["/absolute/path/to/Leadxone/dist/cli.mjs", "mcp"],
      "env": { "LEADXONE_TOKEN": "<your-token>" }
    }
  }
}
```

### Agent Permission Boundaries & `agent` AI Mode
- Agents can **draft** and **request approval** (`request_campaign_approval`, `request_workflow_publish`, `request_ad_approval`), and `draft_reply` always saves a `draft` message waiting for human approval.
- Agents can **never** approve/start campaigns, publish workflows, activate or raise Meta ad budgets, lift emergency stop, remove suppressions, or read raw OAuth/SMTP secrets.
- Setting a workspace's AI provider to **My own agent (`agent`)** queues workflow `ai.*` steps in `ai_tasks`. Your connected agent polls and completes them using `next_ai_task` and `complete_ai_task` without requiring a separate API key.

---

## 5. Embedded AI Providers (Optional)

Under **AI agents -> AI provider**, each workspace can optionally configure:
- **No AI (`none`)** — all core CRM, email, workflow, form, and Meta features continue working.
- **My own agent (`agent`)** — queued tasks executed via MCP.
- **Anthropic, OpenAI, Gemini, or OpenAI-compatible** — requires an API key (stored encrypted in the vault).
- **Ollama (`ollama`)** — connects to a local model (default `http://127.0.0.1:11434`) so nothing leaves the computer.
