# Architecture

```
 Browser / Electron window      Claude Code, Codex        Terminal
          │ cookie session            │ stdio MCP            │ CLI
          │                           └────── agent token ───┤
          ▼                                                  ▼
 ┌──────────────── Leadxone service (one Node process, 127.0.0.1) ───────────────┐
 │ routes/    HTTP API: validation, scopes, workspace guard                      │
 │ services/  domain logic; the only code that writes tables                     │
 │ engine/    durable jobs, worker loop, scheduler, workflow executors           │
 │ providers/ SMTP+IMAP, Gmail, Microsoft, Resend, Postmark, Sandbox, Meta, AI   │
 │ db         node:sqlite, WAL, versioned migrations                             │
 └──────┬──────────────────────────────┬─────────────────────────────────────────┘
        │ outbound only                │ outbound only, HMAC signed
        ▼                              ▼
  Email / Meta / AI APIs        Public collector (PHP+MySQL or Cloudflare Worker)
                                       ▲
                                       │ form posts, webhooks, unsubscribe, opens
                                   Public internet
```

## Decisions

| Decision | Choice | Why |
|---|---|---|
| Process model | A standalone daemon; Electron is only a shell | Automation must outlive the window. The same daemon runs on a VPS |
| Access path | UI, CLI and MCP all use the HTTP API | One writer, one place to enforce scopes, approvals and workspace isolation |
| Database | `node:sqlite` (built into Node ≥ 22.13) instead of `better-sqlite3` | No native module to rebuild per OS and per Electron version. Wrapped in `src/server/db.ts`, so it can be swapped |
| Queue | A `jobs` table with leases | Redis would be another thing to install and would not share transactions with the data |
| Workflow engine | Own small engine on the jobs table | Licences below; also suppression, approval and idempotency have to be inside the engine, not bolted onto one |
| Email composition | TipTap plus a responsive table shell rendered at send time | React Email is a build-time tool for developers writing JSX. Here people author at run time, so it would add weight without being used |
| Repo layout | One package, folders by layer | Workspaces/monorepo tooling adds nothing to a single deployable |
| Routing/UI | React, Vite, Tailwind, Radix primitives styled in-repo (the shadcn approach), React Flow | Fast to build, and accessible primitives without a heavy component library |
| Charts | Small in-repo SVG components | Five chart shapes are needed; a chart library is larger than the rest of the UI |
| Anthropic | Official SDK. Other AI providers: plain HTTPS | Their used surface is one JSON call each |

## Open source building blocks

| Project | Licence | Maintained | Verdict |
|---|---|---|---|
| React Flow / xyflow | MIT | Active | **Adopted** for the canvas |
| TipTap | MIT (core) | Active | **Adopted**, core extensions only; no Pro extensions |
| Papa Parse | MIT | Active | **Adopted** |
| Nodemailer | MIT-0 | Active | **Adopted** for SMTP and MIME building |
| ImapFlow, mailparser | MIT | Active | **Adopted** |
| read-excel-file | MIT | Active | **Adopted**. Chosen over SheetJS's npm build (stale) and ExcelJS (no recent release) |
| Croner, Luxon, Zod, Fastify | MIT | Active | **Adopted** |
| React Email | MIT | Active | Not adopted, see above |
| Node-RED | Apache-2.0 | Active | Compatible licence, but flows are general JavaScript with no per-contact state or approval model. Reference only |
| Activepieces | MIT core, commercial `ee/` folders | Active | A full platform needing Postgres/Redis in normal use. Reference only |
| n8n | Sustainable Use License | Active | Restricts commercial redistribution. No code used |
| Automatisch | AGPL-3.0 + enterprise files | Slower | AGPL obligations. No code used |
| Listmonk | AGPL-3.0 | Active | Same. No code used |
| Mautic | GPL-3.0 | Active | Same, and a PHP stack. No code used |

## Execution guarantees
- **Jobs** are claimed in one `UPDATE … RETURNING` with a lease. A crash leaves an expired lease, which the next sweep recovers.
- **Events and their effects commit together.** "Contact created" and the workflow run it starts are one transaction.
- **Sending is at-most-once.** Every message has a unique idempotency key and a Message-ID fixed before sending. If the process dies mid-send the message becomes `unknown`, and is reconciled against the provider by Message-ID. If the provider cannot answer, a person decides; it is never blindly resent.
- **No bursts after downtime.** Overdue work is released through the same per-account pacing and daily cap as normal work. Scheduled workflows that were missed run once or are skipped, as configured per trigger.
- **A workflow node runs at most once per run.** Graphs are acyclic; where branches rejoin, the first arrival runs the node.
- **Emergency stop** is checked when a job is claimed and again just before a provider call.

## Moving to a server
Set `LEADXONE_HOST`, `LEADXONE_PUBLIC_ORIGIN` and `LEADXONE_DATA_DIR`, and put a TLS reverse proxy with its own login in front. The data directory is portable; keychain-held vault keys are exported with `leadxone key export`.

## Source map
`src/shared` types, node catalogue, workflow spec · `src/server` service · `src/cli` CLI and MCP · `web` interface · `collector` public endpoint · `desktop` Electron shell · `templates` industry templates · `tests`.
