/** Append only. Never edit an entry that has shipped. */
export const migrations: { name: string; sql: string }[] = [
  {
    name: 'initial',
    sql: `
CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE workspaces(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, industry_key TEXT, profile TEXT NOT NULL DEFAULT '{}', branding TEXT NOT NULL DEFAULT '{}',
  compliance TEXT NOT NULL DEFAULT '{}', limits TEXT NOT NULL DEFAULT '{}', ai TEXT NOT NULL DEFAULT '{}', settings TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT);
CREATE TABLE industry_templates(
  id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL, builtin INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
  definition TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE sessions(id TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_seen_at TEXT);
CREATE TABLE api_tokens(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, workspaces TEXT NOT NULL,
  created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT, revoked_at TEXT);
CREATE TABLE secrets(id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE, ciphertext BLOB NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE audit_log(
  id TEXT PRIMARY KEY, workspace_id TEXT, actor TEXT NOT NULL, actor_type TEXT NOT NULL, action TEXT NOT NULL,
  entity TEXT, entity_id TEXT, detail TEXT, created_at TEXT NOT NULL);
CREATE INDEX audit_ws ON audit_log(workspace_id, created_at);

CREATE TABLE custom_fields(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, key TEXT NOT NULL, label TEXT NOT NULL,
  type TEXT NOT NULL, options TEXT, position INTEGER NOT NULL DEFAULT 0, UNIQUE(workspace_id,key));
CREATE TABLE contacts(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT, phone TEXT, first_name TEXT, last_name TEXT, company TEXT, title TEXT, location TEXT, timezone TEXT,
  industry TEXT, service_interest TEXT, website TEXT, lifecycle TEXT NOT NULL DEFAULT 'new', score INTEGER NOT NULL DEFAULT 0, owner TEXT,
  source TEXT NOT NULL DEFAULT 'manual', source_detail TEXT NOT NULL DEFAULT '{}', custom TEXT NOT NULL DEFAULT '{}',
  email_status TEXT NOT NULL DEFAULT 'unknown', consent TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_activity_at TEXT, qualified_at TEXT, converted_at TEXT, lost_at TEXT);
CREATE UNIQUE INDEX contacts_email ON contacts(workspace_id,email) WHERE email IS NOT NULL;
CREATE INDEX contacts_phone ON contacts(workspace_id,phone);
CREATE INDEX contacts_life ON contacts(workspace_id,lifecycle);
CREATE INDEX contacts_created ON contacts(workspace_id,created_at);
CREATE TABLE tags(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL COLLATE NOCASE, UNIQUE(workspace_id,name));
CREATE TABLE contact_tags(contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE, tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY(contact_id,tag_id));
CREATE INDEX contact_tags_tag ON contact_tags(tag_id);
CREATE TABLE lists(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL,
  kind TEXT NOT NULL, filter TEXT, created_at TEXT NOT NULL);
CREATE TABLE list_members(list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE, added_at TEXT NOT NULL, PRIMARY KEY(list_id,contact_id));
CREATE INDEX list_members_c ON list_members(contact_id);
CREATE TABLE activities(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  type TEXT NOT NULL, title TEXT NOT NULL, data TEXT, actor TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX activities_c ON activities(contact_id,created_at);
CREATE INDEX activities_ws ON activities(workspace_id,created_at);
CREATE TABLE notes(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE, body TEXT NOT NULL, actor TEXT, created_at TEXT NOT NULL);
CREATE INDEX notes_c ON notes(contact_id);
CREATE TABLE attachments(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE, filename TEXT NOT NULL, mime TEXT, size INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE tasks(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
  title TEXT NOT NULL, body TEXT, kind TEXT NOT NULL DEFAULT 'task', due_at TEXT, owner TEXT, status TEXT NOT NULL DEFAULT 'open', dedupe_key TEXT UNIQUE,
  reminded_at TEXT, created_at TEXT NOT NULL, completed_at TEXT);
CREATE INDEX tasks_ws ON tasks(workspace_id,status,due_at);
CREATE TABLE pipelines(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE stages(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'open', probability INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL);
CREATE TABLE deals(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  pipeline_id TEXT NOT NULL REFERENCES pipelines(id), stage_id TEXT NOT NULL REFERENCES stages(id), title TEXT NOT NULL, value REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL, owner TEXT, status TEXT NOT NULL DEFAULT 'open', expected_close TEXT, lost_reason TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, stage_changed_at TEXT NOT NULL, closed_at TEXT);
CREATE INDEX deals_ws ON deals(workspace_id,pipeline_id,stage_id);
CREATE INDEX deals_c ON deals(contact_id);
CREATE TABLE suppressions(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, kind TEXT NOT NULL DEFAULT 'email', value TEXT NOT NULL,
  reason TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL, UNIQUE(workspace_id,kind,value));
CREATE TABLE consents(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, email TEXT,
  status TEXT NOT NULL, basis TEXT, source TEXT, evidence TEXT, created_at TEXT NOT NULL);
CREATE INDEX consents_c ON consents(contact_id);
CREATE TABLE imports(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, filename TEXT, mapping TEXT, stats TEXT, created_at TEXT NOT NULL);

CREATE TABLE email_accounts(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, provider TEXT NOT NULL, name TEXT NOT NULL,
  from_name TEXT, from_email TEXT NOT NULL, reply_to TEXT, config TEXT NOT NULL DEFAULT '{}', secret_id TEXT, status TEXT NOT NULL DEFAULT 'untested',
  last_error TEXT, daily_limit INTEGER NOT NULL DEFAULT 100, min_gap_seconds INTEGER NOT NULL DEFAULT 45, sync_state TEXT NOT NULL DEFAULT '{}', last_sync_at TEXT,
  cooldown_until TEXT, created_at TEXT NOT NULL);
CREATE TABLE email_templates(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '',
  preheader TEXT, html TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT 'rich', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE campaigns(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, objective TEXT, status TEXT NOT NULL DEFAULT 'draft',
  account_id TEXT REFERENCES email_accounts(id) ON DELETE SET NULL, audience TEXT NOT NULL DEFAULT '{}', schedule TEXT NOT NULL DEFAULT '{}', settings TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL, approved_hash TEXT, approved_at TEXT, started_at TEXT, completed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE campaign_steps(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  position INTEGER NOT NULL, delay_hours REAL NOT NULL DEFAULT 0, subject TEXT NOT NULL DEFAULT '', preheader TEXT, html TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT 'rich',
  same_thread INTEGER NOT NULL DEFAULT 1);
CREATE INDEX steps_c ON campaign_steps(campaign_id,position);
CREATE TABLE enrollments(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'active', step INTEGER NOT NULL DEFAULT 0, next_at TEXT,
  stop_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(campaign_id,contact_id));
CREATE INDEX enroll_due ON enrollments(status,next_at);
CREATE TABLE threads(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, account_id TEXT REFERENCES email_accounts(id) ON DELETE SET NULL,
  contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE, campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL, subject TEXT, classification TEXT,
  classified_by TEXT, unread INTEGER NOT NULL DEFAULT 0, has_inbound INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open', last_message_at TEXT NOT NULL);
CREATE INDEX threads_ws ON threads(workspace_id,has_inbound,last_message_at);
CREATE TABLE messages(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, direction TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
  account_id TEXT REFERENCES email_accounts(id) ON DELETE SET NULL, contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE, thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL, step_id TEXT, enrollment_id TEXT, run_id TEXT,
  from_email TEXT, to_email TEXT, subject TEXT, html TEXT, text TEXT, rfc_id TEXT, in_reply_to TEXT, refs TEXT, provider_id TEXT, provider_thread_id TEXT,
  idempotency_key TEXT UNIQUE, classification TEXT, ai_generated INTEGER NOT NULL DEFAULT 0, simulated INTEGER NOT NULL DEFAULT 0, error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, not_before TEXT, track_token TEXT UNIQUE,
  opened_at TEXT, clicked_at TEXT, bounced_at TEXT, created_at TEXT NOT NULL, sent_at TEXT);
CREATE INDEX messages_queue ON messages(status,account_id);
CREATE INDEX messages_thread ON messages(thread_id,created_at);
CREATE INDEX messages_rfc ON messages(workspace_id,rfc_id);
CREATE INDEX messages_acct ON messages(account_id,direction,sent_at);
CREATE INDEX messages_camp ON messages(campaign_id,status);
CREATE INDEX messages_contact ON messages(contact_id,created_at);
CREATE UNIQUE INDEX messages_in ON messages(account_id,rfc_id) WHERE direction='in';

CREATE TABLE jobs(
  id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE, type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
  run_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5, lease_until TEXT, dedupe_key TEXT UNIQUE,
  last_error TEXT, created_at TEXT NOT NULL, finished_at TEXT);
CREATE INDEX jobs_due ON jobs(status,run_at);
CREATE TABLE workflows(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'draft',
  draft TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, next_at TEXT);
CREATE TABLE workflow_versions(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, spec TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(workflow_id,version));
CREATE TABLE workflow_runs(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, spec TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'live', status TEXT NOT NULL DEFAULT 'running', contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
  trigger TEXT NOT NULL, context TEXT NOT NULL DEFAULT '{}', dedupe_key TEXT UNIQUE, error TEXT, started_at TEXT NOT NULL, finished_at TEXT);
CREATE INDEX runs_wf ON workflow_runs(workflow_id,started_at);
CREATE INDEX runs_ws ON workflow_runs(workspace_id,started_at);
CREATE TABLE workflow_steps(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL, node_type TEXT NOT NULL, status TEXT NOT NULL, output TEXT, handle TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  wait_kind TEXT, wait_key TEXT, resume_at TEXT, started_at TEXT, finished_at TEXT, UNIQUE(run_id,node_id));
CREATE INDEX steps_wait ON workflow_steps(status,wait_kind,wait_key);
CREATE TABLE webhooks(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_at TEXT);
CREATE TABLE approvals(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, kind TEXT NOT NULL, subject_id TEXT NOT NULL, summary TEXT NOT NULL, detail TEXT,
  hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', requested_by TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, reason TEXT);
CREATE INDEX approvals_ws ON approvals(workspace_id,status);
CREATE TABLE notifications(id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE, level TEXT NOT NULL, title TEXT NOT NULL, body TEXT, link TEXT, dedupe_key TEXT UNIQUE, read_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE ai_tasks(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, kind TEXT NOT NULL, input TEXT NOT NULL, result TEXT, status TEXT NOT NULL DEFAULT 'pending',
  step_id TEXT, claimed_by TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT);
CREATE INDEX ai_tasks_ws ON ai_tasks(workspace_id,status);

CREATE TABLE forms(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active',
  fields TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE form_submissions(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, form_id TEXT NOT NULL REFERENCES forms(id) ON DELETE CASCADE,
  contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, data TEXT NOT NULL, attribution TEXT, status TEXT NOT NULL, reason TEXT, origin TEXT NOT NULL, remote_id TEXT, created_at TEXT NOT NULL);
CREATE UNIQUE INDEX submissions_remote ON form_submissions(workspace_id,remote_id) WHERE remote_id IS NOT NULL;
CREATE INDEX submissions_form ON form_submissions(form_id,created_at);
CREATE TABLE landing_pages(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, form_id TEXT REFERENCES forms(id) ON DELETE SET NULL,
  content TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE integrations(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, provider TEXT NOT NULL, name TEXT NOT NULL, config TEXT NOT NULL DEFAULT '{}',
  secret_id TEXT, status TEXT NOT NULL DEFAULT 'untested', last_error TEXT, sync_state TEXT NOT NULL DEFAULT '{}', last_sync_at TEXT, created_at TEXT NOT NULL, UNIQUE(workspace_id,provider));
CREATE TABLE ad_campaigns(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, external_id TEXT, name TEXT NOT NULL, objective TEXT, status TEXT NOT NULL DEFAULT 'draft',
  spec TEXT NOT NULL DEFAULT '{}', daily_budget REAL, currency TEXT, origin TEXT NOT NULL DEFAULT 'local', created_by TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX ad_ext ON ad_campaigns(workspace_id,external_id) WHERE external_id IS NOT NULL;
CREATE TABLE ad_insights(
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, external_id TEXT NOT NULL, date TEXT NOT NULL, spend REAL NOT NULL, impressions INTEGER NOT NULL,
  clicks INTEGER NOT NULL, leads INTEGER NOT NULL, currency TEXT, PRIMARY KEY(workspace_id,external_id,date));
CREATE TABLE downtime(id TEXT PRIMARY KEY, started_at TEXT NOT NULL, ended_at TEXT NOT NULL, kind TEXT NOT NULL);
`,
  },
  {
    // Reserved for shared use by several accounts. The desktop app does not fill these tables.
    name: 'Accounts and workspace memberships',
    sql: `
CREATE TABLE saas_users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE organizations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES saas_users(id), created_at TEXT NOT NULL
);
CREATE TABLE organization_workspaces (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX organization_workspaces_org ON organization_workspaces(organization_id);
CREATE TABLE workspace_memberships (
  workspace_id TEXT NOT NULL REFERENCES organization_workspaces(workspace_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES saas_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('owner', 'analyst')),
  PRIMARY KEY(workspace_id, user_id)
);
CREATE INDEX workspace_memberships_user ON workspace_memberships(user_id, workspace_id);
CREATE TABLE saas_sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES saas_users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL
);
CREATE INDEX saas_sessions_expiry ON saas_sessions(expires_at);
CREATE TABLE workspace_invitations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES organization_workspaces(workspace_id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE INDEX workspace_invitations_expiry ON workspace_invitations(expires_at);
`,
  },
  { name: 'Sender domain checks', sql: 'ALTER TABLE email_accounts ADD COLUMN domain_check TEXT;' },
  {
    name: 'Online sheets', sql: `
CREATE TABLE sheet_sources(
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, url TEXT NOT NULL, mapping TEXT NOT NULL DEFAULT '{}', options TEXT NOT NULL DEFAULT '{}',
  every_minutes INTEGER NOT NULL DEFAULT 15, status TEXT NOT NULL DEFAULT 'active', last_error TEXT, stats TEXT NOT NULL DEFAULT '{}', last_try_at TEXT, last_sync_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX sheet_sources_ws ON sheet_sources(workspace_id);
CREATE TABLE sheet_rows(source_id TEXT NOT NULL REFERENCES sheet_sources(id) ON DELETE CASCADE, key TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(source_id, key)) WITHOUT ROWID;
`,
  },
];
