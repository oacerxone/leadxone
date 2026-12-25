# Security & Compliance

## Reporting a vulnerability

Please do not open a public issue. Use [private vulnerability reporting](https://github.com/oacerxone/leadxone/security/advisories/new) and describe how to reproduce the problem. Never include real contact data or credentials.

The latest version on the main branch receives security fixes.

Leadxone is designed for local-first operation with defense-in-depth across authentication, secret storage, external integrations, untrusted inputs, and marketing compliance.

## 1. Network Binding & Request Hardening

- **Localhost by default:** The Fastify server binds to `127.0.0.1:4700` (`LEADXONE_HOST`, `LEADXONE_PORT`).
- **DNS rebinding guard:** `onRequest` in `src/server/app.ts` verifies the `Host` header against `allowedHosts()` (`127.0.0.1`, `localhost`, `[::1]` on the configured port) and rejects unknown hosts with `421`.
- **CSRF / cross-origin guard:** Protected routes reject foreign `Origin` headers and cross-site `Sec-Fetch-Site` requests (`403`). Session cookies use `HttpOnly` and `SameSite=Strict`.
- **Security headers & CSP:** Non-public routes send `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, and a strict Content Security Policy (`default-src 'self'; script-src 'self'; frame-ancestors 'none'; object-src 'none'`).

> **If you ever expose Leadxone beyond localhost** (e.g., on a VPS): terminate TLS with a reverse proxy (Caddy/Nginx), set `LEADXONE_PUBLIC_ORIGIN=https://...`, enforce strong network/VPN access control or reverse-proxy authentication, and enable the approval passcode.

## 2. Authentication, Scopes & Human Approvals

- **Launcher-issued sessions:** On startup, the server writes a `0600` random `launcher.key` in `dataDir`. The CLI/desktop shell trades it for a single-use, 5-minute login code (`/#login=<code>`), which is redeemed once for a 30-day session cookie.
- **Route-level scope enforcement (`src/server/http.ts`):** Every `/api/*` route declares a scope (`public`, `any`, `read`, `leads`, `draft`, `execute`, `human`).
  - Agent bearer tokens (`lx_...`, stored as SHA-256 hashes in `api_tokens`) can never satisfy `human` routes.
  - Actions that send campaigns, publish workflows, publish/activate/raise Meta ads, restore backups, export vault keys, manage tokens, or lift emergency stop/suppressions require `human` scope.
- **Optional approval passcode:** Configured under **Settings -> Security**. Hashed with `scryptSync` + per-passcode random salt, rate-limited after 5 failed attempts (60s lockout), and required via `X-Passcode` on high-impact `human` endpoints.
- **Workspace isolation:** Tokens restricted to specific `workspaces` receive `404` for other workspace IDs to prevent enumeration. Every database query filters by `workspace_id`.

## 3. Encrypted Credential Vault (`src/server/vault.ts`)

- OAuth tokens, SMTP/IMAP passwords, API keys, and collector keys are sealed with **AES-256-GCM** using a random 12-byte IV and the secret's `id` as Additional Authenticated Data (AAD).
- The 256-bit vault master key is stored in the OS credential store via `@napi-rs/keyring` (macOS Keychain, Windows Credential Manager, Linux Secret Service) keyed per `dataDir`. Where no OS store is available, it falls back to a `0600` `vault.key` file and warns in **System diagnostics**.
- **Workspace exports and duplicates never include secrets** (`secret_id` is cleared and accounts arrive as `needs_credentials`).
- **Full backups** keep `secrets` encrypted; **Recovery key** export/import lets you decrypt credentials on a new machine.

## 4. Untrusted Input, XSS, SSRF & Prompt-Injection Defenses

- **Inbound & outgoing HTML sanitization:** Emails use `sanitize-html` (`cleanIncoming` strips scripts, forms, remote images by default, and overlay CSS; `cleanOutgoing` sanitizes templates). The UI renders email HTML and landing page previews inside `<iframe sandbox>` (`Frame` in `web/src/ui.tsx`).
- **Attachments:** Uploaded attachments are stored outside `web/` in `<dataDir>/files/` (`0600`) and served strictly with `Content-Disposition: attachment` so active HTML/SVG files cannot execute under Leadxone's origin.
- **CSV / spreadsheet safety:** Exported CSVs (`csvCell` in `src/server/util.ts`) neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`).
- **SQL injection defense:** All SQL statements use parameterized bindings; dynamic segment filter fields are validated against an allowlist of contact columns and regex-checked custom field keys.
- **SSRF protection (`src/server/engine/http.ts`):** Workflow `action.http` steps require HTTPS, forbid credentials in URLs, forbid redirects, require the hostname to be listed in the workspace's `approvedHosts`, and perform DNS resolution inside `guardedLookup` so the exact connected IP is checked against `isPrivateAddress()` (blocking loopback, RFC1918, CGNAT, link-local/metadata `169.254.169.254`, IPv6 ULA/link-local, and IPv4-mapped IPv6).
- **JSON body safety:** `jsonSafe()` in `src/server/engine/nodes.ts` escapes substituted values before embedding them in JSON templates.
- **AI prompt-injection defense (`src/server/services/ai.ts`):** All untrusted data (contact fields, replies, forms, conversations) is enclosed inside `<data>...</data>` with `<` escaped as `\u003c`, paired with an explicit system rule treating `<data>` strictly as data, and all responses are parsed against strict Zod schemas (`RESULTS`).
- **ReDoS protection:** Custom compliance regex rules are checked by `assertSafePattern()` before saving.

## 5. Email, Advertising & Regulated-Industry Compliance

- **Suppression protection:** Do-not-email entries are checked at enqueue time and again at the moment of sending (`assertSendable()`). Re-importing contacts or deleting and recreating a contact never removes a suppression record; lifting one requires `human` scope, optional passcode, and a logged justification.
- **Unsubscribe headers:** Marketing emails automatically include a physical postal address footer and RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers when a collector is connected (or `mailto:` fallback).
- **Regulated industries (e.g., Pharmaceutical B2B):** Workspaces can enable `regulated`, `requireReviewer` (requiring a named reviewer and audience confirmation before campaign approval), `contentRules` (warning or blocking forbidden claims), and mandatory Meta `specialCategories`.
- **Safe sending & spending:** No campaign, workflow, or Meta ad spends or sends on creation or AI generation. Every external send/publish requires explicit human review of a content hash (`approved_hash` / `expectUpdatedAt` / `adHash`).
