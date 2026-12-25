# Workflow Specification (`specVersion: 1`)

Leadxone workflows are validated, directed acyclic graphs (DAGs) stored as JSON. The same node catalog (`src/shared/nodes.ts`) and validator (`src/shared/workflow.ts`) power the React Flow canvas, server validation, background execution engine, and MCP tools for AI agents.

## Top-Level JSON Schema

```json
{
  "specVersion": 1,
  "name": "New enquiry follow-up",
  "description": "Optional summary shown in lists and version history.",
  "settings": {
    "reentry": "once",
    "maxRunsPerDay": 1000,
    "nodeTimeoutSeconds": 60,
    "aiAutoSend": {
      "enabled": false,
      "maxPerDay": 20
    }
  },
  "nodes": [
    {
      "id": "form_1",
      "type": "trigger.form_submitted",
      "name": "Website enquiry",
      "position": { "x": 0, "y": 120 },
      "config": {}
    }
  ],
  "edges": [
    {
      "id": "e1",
      "source": "form_1",
      "sourceHandle": "out",
      "target": "tag_1"
    }
  ]
}
```

### Settings

| Field | Type | Default | Description |
|---|---|---|---|
| `reentry` | `"once"` \| `"always"` | `"once"` | Whether a contact can enter this workflow once ever or on every matching trigger event. |
| `maxRunsPerDay` | integer (`1..100000`) | `1000` | Safety cap per workspace day; triggers beyond the limit are skipped. |
| `nodeTimeoutSeconds` | integer (`5..600`) | `60` | Maximum execution time per step attempt. |
| `aiAutoSend` | `{ enabled: boolean, maxPerDay: 1..500 }` | `{ enabled: false, maxPerDay: 20 }` | Bounded automatic sending of AI-written email. Requires explicit acknowledgment in the publish dialog; otherwise AI emails are held in Approvals. |

### Validation Guarantees

`validateWorkflow()` enforces:
- `nodes` (max 200) have unique IDs matching `/^[A-Za-z0-9_-]{1,40}$/` and known `type` values from `NODES`.
- Required step fields are present, types match `FieldType`, and `cron` strings parse cleanly via `croner`.
- At least one `trigger.*` node exists, and no edge targets a trigger node.
- Every `sourceHandle` exists on the source node (`outputsOf(type, config)`).
- The graph is **acyclic** (cycles are rejected so every run terminates).
- Server-side `checkSpec()` additionally verifies workspace-owned references (`accountId`, `campaignId`, `stageId`, `formId`, `webhookId`, `listId`).

## Variable Interpolation

Strings marked `templated: true` (subjects, HTML bodies, HTTP URLs/bodies, contact fields, task titles, AI briefs) support mustache-style placeholders evaluated by `fill()` in `src/server/util.ts` (never arbitrary code):

- `{{contact.first_name}}`, `{{contact.email}}`, `{{contact.company}}`, `{{contact.custom.<key>}}`
- `{{trigger.<key>}}` (e.g. `{{trigger.body.customer.email}}` for webhooks, `{{trigger.classification}}` for email replies)
- `{{nodes.<nodeId>.<key>}}` for values listed in a prior step's `produces`
- Fallbacks: `{{contact.first_name|there}}`

## Execution, Durability & Test Mode

- **Version pinning:** Publishing saves an immutable snapshot in `workflow_versions`. Active runs continue on the version they started with even if the draft is edited or republished.
- **Persistent waits:** `logic.delay`, `logic.business_hours`, `logic.wait_reply`, and pending `ai.*` tasks store `wait_kind`, `wait_key`, and `resume_at` in `workflow_steps` and reschedule their `jobs` row, surviving process and host restarts.
- **At-most-once side effects:** Outgoing emails carry `idempotency_key: "w:<runId>:<nodeId>"`, tasks/reminders/notifications use `dedupe_key: "<runId>:<nodeId>"`, and interrupted non-`GET` `action.http` steps fail safely rather than retrying blindly.
- **Test mode (`mode: 'test'`):** Runs immediately without waiting, skips `ai.*` calls, and simulates every `effect: true` step without sending mail, mutating contacts, or calling external URLs.

## Node Catalog (`src/shared/nodes.ts`)

### Triggers (`trigger.*`)

| Type | Key Config | Produces |
|---|---|---|
| `trigger.manual` | – | – |
| `trigger.schedule` | `cron`*, `timezone`, `listId`, `missed` (`run_once` \| `skip`) | – |
| `trigger.csv_import` | – | – |
| `trigger.contact_created` | `source` | – |
| `trigger.email_reply` | `campaignId`, `classification` | `messageId`, `subject`, `text`, `classification` |
| `trigger.form_submitted` | `formId` | `formId`, `submissionId`, `fields` |
| `trigger.meta_lead` | – | – |
| `trigger.webhook` | `webhookId`*, `emailPath` | `body` |
| `trigger.stage_changed` | `stageId` | `dealId`, `stageName` |
| `trigger.score_reached` | `threshold`* | – |

### Actions (`action.*`)

| Type | Key Config | Outputs | Produces |
|---|---|---|---|
| `action.send_email` | `accountId`*, `subject`*, `html`*, `requireReview` | `out`, `blocked` | `messageId`, `status` |
| `action.send_followup` | `accountId`*, `html`*, `requireReview` | `out`, `blocked` | `messageId`, `status` |
| `action.upsert_contact` | `email`, `fields` | `out` | `contactId`, `created` |
| `action.add_to_campaign` | `campaignId`* | `out`, `blocked` | – |
| `action.tags` | `add`, `remove` | `out` | – |
| `action.move_stage` | `stageId`*, `title`, `value` | `out` | `dealId` |
| `action.score` | `mode` (`add` \| `set`), `amount`* | `out` | `score` |
| `action.lifecycle` | `lifecycle`* | `out` | – |
| `action.create_task` | `title`*, `body`, `dueInHours`, `owner` | `out` | `taskId` |
| `action.reminder` | `title`*, `inHours`* | `out` | – |
| `action.notify` | `title`*, `body` | `out` | – |
| `action.meta_draft` | `name`*, `objective`, `dailyBudget`*, `primaryText`, `headline` | `out` | `adCampaignId` |
| `action.http` | `method`, `url`*, `headers`, `body` | `out` | `status`, `body` |
| `action.export` | `listId`*, `format` (`csv` \| `xlsx`) | `out` | `file`, `rows` |
| `action.report` | `format` (`docx` \| `xlsx`), `days`* | `out` | `file`, `name` |

### Logic (`logic.*`)

| Type | Key Config | Outputs | Produces |
|---|---|---|---|
| `logic.if` | `match`, `conditions`* | `yes`, `no` | – |
| `logic.switch` | `value`*, `cases`* | `case:<value>`, `default` | – |
| `logic.filter` | `match`, `conditions`* | `out` (continues only if matched) | – |
| `logic.delay` | `amount`*, `unit`* | `out` | – |
| `logic.business_hours` | `days`, `start`, `end`, `zone` | `out` | – |
| `logic.branch` | – | `out` (fans out to all connected targets) | – |
| `logic.segment` | `listId`* | `yes`, `no` | – |
| `logic.wait_reply` | `amount`*, `unit`* | `replied`, `timeout` | `messageId`, `text`, `classification` |
| `logic.duplicate` | – | `unique`, `duplicate` | `duplicateId` |
| `logic.stop` | `reason` | `[]` (terminates run) | – |

### AI (`ai.*`)

| Type | Key Config | Outputs | Produces |
|---|---|---|---|
| `ai.email` | `instructions`* | `out` | `subject`, `html` |
| `ai.classify` | – | `positive`, `negative`, `other` | `classification`, `reason` |
| `ai.summarize` | – | `out` | `summary` |
| `ai.qualify` | `criteria` | `qualified`, `not_qualified` | `score`, `reason` |
| `ai.content` | `brief`* | `out` | `text` |
| `ai.next_action` | – | `out` | `action`, `reason` |
| `ai.workflow` | `description`* | `out` | `workflowId` |
