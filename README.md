<div align="center">

<img src="web/public/icon.svg" alt="" width="72">

# Leadxone

**Marketing automation and CRM that runs on your own computer.**

Email campaigns, visual workflows, lead capture, a sales pipeline and Meta ads in one app.<br>
No monthly fee, and your contacts stay with you.

[![CI](https://github.com/oacerxone/leadxone/actions/workflows/ci.yml/badge.svg)](https://github.com/oacerxone/leadxone/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-146e64.svg)](LICENSE)
[![Node.js 22.13+](https://img.shields.io/badge/node-22.13%2B-146e64.svg)](https://nodejs.org)

[**Hosted beta**](https://lead.startxone.com) · [Quick start](#quick-start) · [Documentation](#documentation) · [Contributing](CONTRIBUTING.md)

<img src="docs/images/overview.png" alt="The Leadxone overview with leads, recent replies and next steps" width="900">

</div>

## Why Leadxone

Small businesses often pay for a mail tool, a CRM and an automation service, then spend their time keeping the three in step. Leadxone puts that work in one place. It is a single program with a single database file, and it starts in a minute.

If you would rather not run anything yourself, try the hosted version, **[Lead 4 startups](https://lead.startxone.com)**. It is built on Leadxone and currently in private beta.

## Features

| Area | What you get |
|---|---|
| **CRM** | Contacts, custom fields, segments, lead scoring, deals, tasks, and a timeline for every person |
| **Email campaigns** | Multi-step sequences that stop when somebody replies, six ready-made drip campaigns, sending hours and daily limits |
| **Inbox** | Replies from all your mailboxes, sorted by what people want |
| **Workflows** | A visual builder with triggers, waits, branches and over 30 steps, plus a test mode that sends nothing |
| **Lead capture** | Forms, landing pages, webhooks, Meta lead forms and shared Google Sheets |
| **Reports** | Word, Excel and CSV, on request or on a schedule. Every figure says whether it was measured or estimated |
| **Brand kit** | Logo, colours, tone and approved facts, used in emails and documents |
| **Meta ads** | Drafts, spending limits and results. New campaigns are always created paused |
| **AI, if you want it** | An MCP server with 54 tools for assistants such as Claude Code and Codex, or your own API key, or a local model |

<table>
<tr>
<td width="50%"><img src="docs/images/workflow.png" alt="Visual workflow builder"><br><sub>Build a follow-up on the canvas</sub></td>
<td width="50%"><img src="docs/images/inbox.png" alt="Inbox with a conversation"><br><sub>Answer replies next to the whole history</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/pipeline.png" alt="Sales pipeline"><br><sub>Follow every deal from enquiry to order</sub></td>
<td width="50%"><img src="docs/images/studio.png" alt="Email studio"><br><sub>Write emails with a live preview</sub></td>
</tr>
</table>

## A person decides

Leadxone automates the routine and leaves the decisions to you.

- Nothing is sent, published or paid for until a person approves it. That also holds for AI assistants.
- The do-not-email list always wins, even when contacts are imported again.
- Passwords and tokens are encrypted, and the key is kept in the keychain of your operating system.
- An emergency stop halts all sending and automation at once.

More in [SECURITY.md](SECURITY.md).

## Quick start

You need [Node.js](https://nodejs.org) 22.13 or newer.

```bash
git clone https://github.com/oacerxone/leadxone.git
cd leadxone
npm run setup
npm start
```

Your browser opens with a short setup. Choose the **practice account** to try everything without sending a real email.

<details>
<summary><strong>Connect an AI assistant</strong></summary>

<br>

Open **AI agents** in the app, create a key and choose what it may do. The app then shows the finished command for your assistant. The assistant can prepare campaigns, workflows, pages and reports. You approve them in Leadxone.

See the [integration guide](docs/INTEGRATION_GUIDE.md).

</details>

<details>
<summary><strong>Command line</strong></summary>

<br>

```bash
npm run leadxone -- open                 # open the app, signed in
npm run leadxone -- status               # is it running?
npm run leadxone -- autostart on         # start with the computer
npm run leadxone -- backup               # make a backup
npm run leadxone -- help                 # everything else
```

</details>

<details>
<summary><strong>Desktop app</strong></summary>

<br>

```bash
npm run desktop                          # run it in its own window
npm run desktop:dist                     # build an installer
```

Installers are not signed yet, so your system may show a warning.

</details>

## How it works

```mermaid
flowchart LR
  UI[Browser or desktop window] --> API
  CLI[Command line] --> API
  MCP[AI assistant through MCP] --> API
  subgraph Computer[Your computer]
    API[Leadxone service] --> DB[(SQLite)]
    API --> Engine[Workflow and sending engine]
  end
  Engine --> Mail[Your mailbox]
  Engine --> Meta[Meta ads]
  Site[Your website] --> Collector[Small public collector]
  API -. picks up new leads .-> Collector
```

Leadxone listens only on your own computer. To receive forms from a website, you put a small script on your web hosting (PHP) or on Cloudflare. It keeps new enquiries until Leadxone collects them.

## Project status

Leadxone is young. Its test suite covers sending, workflows, permissions and imports, using practice accounts and stand-in servers. Live mailboxes, Meta accounts and Google sign-in need more testing in the field, so start with a small list and tell us [what you find](https://github.com/oacerxone/leadxone/issues).

Good to know before you start:

- Automation runs while your computer is on and awake.
- Mailboxes have daily sending limits. For large newsletters, connect Resend or Postmark.
- Leadxone is made for one person per installation. The hosted version supports several accounts.

## Documentation

| Guide | What is in it |
|---|---|
| [Integration guide](docs/INTEGRATION_GUIDE.md) | Mailboxes, website collector, Meta, Google Sheets and Drive, AI |
| [Workflow reference](docs/WORKFLOW_SPEC.md) | Every step, its settings and the file format |
| [Architecture](docs/ARCHITECTURE.md) | How the parts fit together, and why |
| [Database](docs/DATABASE_SCHEMA.md) | Tables and migrations |
| [Security](SECURITY.md) | Protections, and how to report a problem |

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains the setup and the rules that keep people's data safe.

## License

[MIT](LICENSE). Use it, change it, and build on it.
