# Database Schema

Leadxone uses Node's built-in `node:sqlite` (`DatabaseSync`) with no native addon dependencies. Every database connection opens `leadxone.db` in the configured `dataDir` with:

```sql
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;
```

## Design Rules

- **Workspace isolation:** Every business record carries `workspace_id` with `ON DELETE CASCADE` (except `deals`, which references `stages` without cascade and is deleted explicitly before workspace removal). Every workspace query filters on `workspace_id`.
- **Append-only migrations:** Schema changes are added as new entries at the end of `migrations` in `src/server/migrations.ts`. Shipped migrations are never edited. Before applying new migrations to an existing database, `Db.migrate()` checkpoints the WAL (`PRAGMA wal_checkpoint(TRUNCATE)`) and copies `leadxone.db` into `backups/pre-migration-<version>-<timestamp>.db`.
- **Prefixed sortable IDs:** `newId(prefix)` generates `<prefix>_<9-char-timestamp><23-char-random>` in Crockford-style base32, making IDs globally unique and safely remappable on workspace import/duplication.
- **JSON columns:** Structured fields (`profile`, `branding`, `compliance`, `limits`, `ai`, `custom`, `source_detail`, `options`, `filter`, `data`, `mapping`, `stats`, `config`, `sync_state`, `audience`, `schedule`, `settings`, `spec`, `draft`, `trigger`, `context`, `input`, `output`, `fields`, `attribution`, `content`, `payload`, `detail`, `scopes`, `workspaces`, `definition`, `refs`, `doc`, `result`) are stored as JSON text and automatically serialized/parsed by `src/server/db.ts`.
- **Single database boundary:** Only `src/server/services/` and `src/server/engine/` access `db`. The CLI and MCP server communicate exclusively over HTTP.

## Tables

### Core, Auth, Vault & Templates

| Table | Key Columns | Purpose |
|---|---|---|
| `schema_migrations` | `version` (PK), `name`, `applied_at` | Tracks applied migrations from `migrations.ts`. |
| `settings` | `key` (PK), `value` | Global settings such as `emergencyStop`, `passcode` (scrypt salt + hash), and `autoBackup`. |
| `workspaces` | `id` (PK), `name`, `industry_key`, `profile`, `branding`, `compliance`, `limits`, `ai`, `settings`, `created_at`, `updated_at`, `archived_at` | Isolated business workspaces. |
| `industry_templates` | `id` (PK), `key` (UNIQUE), `name`, `builtin`, `version`, `definition`, `created_at`, `updated_at` | Built-in (`builtin=1`) and user-defined (`builtin=0`) industry template definitions. |
| `sessions` | `id` (PK, SHA-256 of cookie token), `created_at`, `expires_at`, `last_seen_at` | Browser HTTP-only session records (30-day lifetime). |
| `api_tokens` | `id` (PK), `name`, `hash` (UNIQUE, SHA-256), `scopes`, `workspaces`, `created_at`, `last_used_at`, `expires_at`, `revoked_at` | Scoped API/MCP access keys (`read`, `leads`, `draft`, `execute`). |
| `secrets` | `id` (PK), `workspace_id`, `ciphertext` (BLOB), `updated_at` | AES-256-GCM encrypted credential blobs (with `id` as AAD). |
| `audit_log` | `id` (PK), `workspace_id`, `actor`, `actor_type`, `action`, `entity`, `entity_id`, `detail`, `created_at` | Chronological audit trail for human, agent, and system actions. Index: `audit_ws(workspace_id, created_at)`. |
| `downtime` | `id` (PK), `started_at`, `ended_at`, `kind` | Records periods when the host was asleep or Leadxone was offline. |

### Unified CRM, Pipelines & Compliance

| Table | Key Columns | Purpose |
|---|---|---|
| `custom_fields` | `id` (PK), `workspace_id`, `key`, `label`, `type`, `options`, `position` | Per-workspace custom contact field definitions (`UNIQUE(workspace_id, key)`). |
| `contacts` | `id` (PK), `workspace_id`, `email`, `phone`, `first_name`, `last_name`, `company`, `title`, `location`, `timezone`, `industry`, `service_interest`, `website`, `lifecycle`, `score`, `owner`, `source`, `source_detail`, `custom`, `email_status`, `consent`, `created_at`, `updated_at`, `last_activity_at`, `qualified_at`, `converted_at`, `lost_at` | Unified contact records. Unique partial index `contacts_email(workspace_id, email) WHERE email IS NOT NULL`; indexes on phone, lifecycle, and created_at. |
| `tags` | `id` (PK), `workspace_id`, `name` (`COLLATE NOCASE`) | Workspace tags (`UNIQUE(workspace_id, name)`). |
| `contact_tags` | `contact_id`, `tag_id` | Many-to-many link (`PRIMARY KEY(contact_id, tag_id)`). Index: `contact_tags_tag(tag_id)`. |
| `lists` | `id` (PK), `workspace_id`, `name`, `kind` (`static` \| `segment`), `filter`, `created_at` | Static contact lists and dynamic filter segments. |
| `list_members` | `list_id`, `contact_id`, `added_at` | Static list membership (`PRIMARY KEY(list_id, contact_id)`). Index: `list_members_c(contact_id)`. |
| `activities` | `id` (PK), `workspace_id`, `contact_id`, `type`, `title`, `data`, `actor`, `created_at` | Unified contact timeline events. Indexes: `activities_c`, `activities_ws`. |
| `notes` | `id` (PK), `workspace_id`, `contact_id`, `body`, `actor`, `created_at` | User and AI-generated contact notes. Index: `notes_c(contact_id)`. |
| `attachments` | `id` (PK), `workspace_id`, `contact_id`, `filename`, `mime`, `size`, `created_at` | File metadata; binary files live on disk at `<dataDir>/files/<id>`. |
| `tasks` | `id` (PK), `workspace_id`, `contact_id`, `title`, `body`, `kind` (`task` \| `reminder`), `due_at`, `owner`, `status`, `dedupe_key` (UNIQUE), `reminded_at`, `created_at`, `completed_at` | Follow-up tasks and reminders. Index: `tasks_ws(workspace_id, status, due_at)`. |
| `pipelines` | `id` (PK), `workspace_id`, `name`, `position`, `created_at` | Sales pipelines per workspace. |
| `stages` | `id` (PK), `workspace_id`, `pipeline_id`, `name`, `kind` (`open` \| `won` \| `lost`), `probability`, `position` | Ordered stages within a pipeline. |
| `deals` | `id` (PK), `workspace_id`, `contact_id`, `pipeline_id`, `stage_id`, `title`, `value`, `currency`, `owner`, `status`, `expected_close`, `lost_reason`, `created_at`, `updated_at`, `stage_changed_at`, `closed_at` | Deals tracked on Kanban/table views. Indexes: `deals_ws`, `deals_c`. |
| `suppressions` | `id` (PK), `workspace_id`, `kind`, `value`, `reason`, `source`, `created_at` | Do-not-email addresses and `@domain` rules (`UNIQUE(workspace_id, kind, value)`). Preserved across re-imports and contact deletions. |
| `consents` | `id` (PK), `workspace_id`, `contact_id`, `email`, `status`, `basis`, `source`, `evidence`, `created_at` | Immutable consent grant/withdrawal log. Index: `consents_c(contact_id)`. |
| `imports` | `id` (PK), `workspace_id`, `filename`, `mapping`, `stats`, `created_at` | Audit history of CSV/XLSX imports. |

### Email Studio, Campaigns & Unified Inbox

| Table | Key Columns | Purpose |
|---|---|---|
| `email_accounts` | `id` (PK), `workspace_id`, `provider`, `name`, `from_name`, `from_email`, `reply_to`, `config`, `secret_id`, `status`, `last_error`, `daily_limit`, `min_gap_seconds`, `sync_state`, `last_sync_at`, `cooldown_until`, `created_at`, `domain_check` | Connected mailboxes (`smtp`, `gmail`, `microsoft`, `resend`, `postmark`, `sandbox`). |
| `email_templates` | `id` (PK), `workspace_id`, `name`, `subject`, `preheader`, `html`, `mode` (`rich` \| `html`), `created_at`, `updated_at` | Reusable email templates. |
| `campaigns` | `id` (PK), `workspace_id`, `name`, `objective`, `status`, `account_id`, `audience`, `schedule`, `settings`, `created_by`, `approved_hash`, `approved_at`, `started_at`, `completed_at`, `created_at`, `updated_at` | Multi-step email campaigns with approval hash pinning. |
| `campaign_steps` | `id` (PK), `workspace_id`, `campaign_id`, `position`, `delay_hours`, `subject`, `preheader`, `html`, `mode`, `same_thread` | Ordered sequence steps belonging to a campaign. Index: `steps_c(campaign_id, position)`. |
| `enrollments` | `id` (PK), `workspace_id`, `campaign_id`, `contact_id`, `status`, `step`, `next_at`, `stop_reason`, `created_at`, `updated_at` | Per-contact campaign progression (`UNIQUE(campaign_id, contact_id)`). Index: `enroll_due(status, next_at)`. |
| `threads` | `id` (PK), `workspace_id`, `account_id`, `contact_id`, `campaign_id`, `subject`, `classification`, `classified_by`, `unread`, `has_inbound`, `status`, `last_message_at` | Unified inbox conversation threads. Index: `threads_ws(workspace_id, has_inbound, last_message_at)`. |
| `messages` | `id` (PK), `workspace_id`, `direction` (`in` \| `out`), `kind`, `status`, `account_id`, `contact_id`, `thread_id`, `campaign_id`, `step_id`, `enrollment_id`, `run_id`, `from_email`, `to_email`, `subject`, `html`, `text`, `rfc_id`, `in_reply_to`, `refs`, `provider_id`, `provider_thread_id`, `idempotency_key` (UNIQUE), `classification`, `ai_generated`, `simulated`, `error`, `attempts`, `not_before`, `track_token` (UNIQUE), `opened_at`, `clicked_at`, `bounced_at`, `created_at`, `sent_at` | Outgoing queue, sent mail, drafts awaiting approval, and inbound messages/bounces. Unique inbound index `messages_in(account_id, rfc_id) WHERE direction='in'`. |

### Workflow Engine, Approvals & AI Tasks

| Table | Key Columns | Purpose |
|---|---|---|
| `jobs` | `id` (PK), `workspace_id`, `type`, `payload`, `status`, `run_at`, `attempts`, `max_attempts`, `lease_until`, `dedupe_key` (UNIQUE), `last_error`, `created_at`, `finished_at` | Durable SQLite-backed job queue claimed via atomic `UPDATE ... RETURNING` with lease recovery. Index: `jobs_due(status, run_at)`. |
| `workflows` | `id` (PK), `workspace_id`, `name`, `description`, `status`, `draft`, `version`, `created_by`, `created_at`, `updated_at`, `next_at` | Visual workflow definitions and current draft/live state. |
| `workflow_versions` | `id` (PK), `workspace_id`, `workflow_id`, `version`, `spec`, `created_by`, `created_at` | Immutable published snapshots (`UNIQUE(workflow_id, version)`). Active runs stay on the version they started with. |
| `workflow_runs` | `id` (PK), `workspace_id`, `workflow_id`, `version`, `spec`, `mode` (`live` \| `test`), `status`, `contact_id`, `trigger`, `context`, `dedupe_key` (UNIQUE), `error`, `started_at`, `finished_at` | Individual workflow executions. Indexes: `runs_wf`, `runs_ws`. |
| `workflow_steps` | `id` (PK), `workspace_id`, `run_id`, `node_id`, `node_type`, `status`, `output`, `handle`, `error`, `attempts`, `wait_kind`, `wait_key`, `resume_at`, `started_at`, `finished_at` | Step execution state (`UNIQUE(run_id, node_id)`). Index: `steps_wait(status, wait_kind, wait_key)`. |
| `webhooks` | `id` (PK), `workspace_id`, `name`, `key` (UNIQUE), `created_at`, `last_at` | Inbound webhook endpoints. |
| `approvals` | `id` (PK), `workspace_id`, `kind`, `subject_id`, `summary`, `detail`, `hash`, `status`, `requested_by`, `created_at`, `decided_at`, `reason` | Human approval queue for campaigns, workflows, Meta drafts, and held messages. Index: `approvals_ws(workspace_id, status)`. |
| `notifications` | `id` (PK), `workspace_id`, `level`, `title`, `body`, `link`, `dedupe_key` (UNIQUE), `read_at`, `created_at` | In-app notifications and failure alerts. |
| `ai_tasks` | `id` (PK), `workspace_id`, `kind`, `input`, `result`, `status`, `step_id`, `claimed_by`, `error`, `created_at`, `finished_at` | Queue for `agent` mode AI steps (claimed/completed via MCP) and audit log of built-in AI runs. Index: `ai_tasks_ws(workspace_id, status)`. |

### Forms, Landing Pages, Integrations & Meta Ads

| Table | Key Columns | Purpose |
|---|---|---|
| `forms` | `id` (PK), `workspace_id`, `name`, `key` (UNIQUE), `status`, `fields`, `settings`, `created_at`, `updated_at` | Configurable lead-capture forms. |
| `form_submissions` | `id` (PK), `workspace_id`, `form_id`, `contact_id`, `data`, `attribution`, `status`, `reason`, `origin`, `remote_id`, `created_at` | Accepted and spam-filtered submissions (`UNIQUE(workspace_id, remote_id) WHERE remote_id IS NOT NULL`). Index: `submissions_form(form_id, created_at)`. |
| `landing_pages` | `id` (PK), `workspace_id`, `name`, `form_id`, `content`, `created_at`, `updated_at` | Exportable standalone HTML landing pages. |
| `integrations` | `id` (PK), `workspace_id`, `provider` (`collector` \| `meta` \| `google`), `name`, `config`, `secret_id`, `status`, `last_error`, `sync_state`, `last_sync_at`, `created_at` | External integration configuration (`UNIQUE(workspace_id, provider)`). |
| `sheet_sources` | `id` (PK), `workspace_id`, `name`, `url`, `mapping`, `options`, `every_minutes`, `status`, `last_error`, `stats`, `last_try_at`, `last_sync_at`, `created_at`, `updated_at` | Online sheets that are read on a schedule. |
| `sheet_rows` | `source_id`, `key`, `hash` (`PRIMARY KEY(source_id, key)`) | Which people were already seen, and a fingerprint of their row. |
| `ad_campaigns` | `id` (PK), `workspace_id`, `external_id`, `name`, `objective`, `status`, `spec`, `daily_budget`, `currency`, `origin`, `created_by`, `error`, `created_at`, `updated_at` | Local Meta drafts and synced Meta ad campaigns (`UNIQUE(workspace_id, external_id) WHERE external_id IS NOT NULL`). |
| `ad_insights` | `workspace_id`, `external_id`, `date`, `spend`, `impressions`, `clicks`, `leads`, `currency` | Daily synced Meta campaign metrics (`PRIMARY KEY(workspace_id, external_id, date)`). |

### Reserved

`saas_users`, `organizations`, `organization_workspaces`, `workspace_memberships`, `saas_sessions` and `workspace_invitations` are reserved for shared use by several accounts. The desktop app leaves them empty.
