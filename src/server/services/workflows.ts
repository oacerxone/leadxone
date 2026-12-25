import { db, owned, audit, bad, conflict, notify, type Actor } from '../ctx.ts';
import { iso, newId, type Row } from '../db.ts';
import { validateWorkflow, usesAi, type WorkflowSpec, type Issue } from '../../shared/workflow.ts';
import { nodeDef } from '../../shared/nodes.ts';
import { workspace } from '../ctx.ts';
import { contentIssues } from './email.ts';
import { scheduleNext } from '../engine/schedule.ts';

const REFS: Record<string, [string, string]> = { account: ['email_accounts', 'Email account'], form: ['forms', 'Form'], webhook: ['webhooks', 'Webhook'], campaign: ['campaigns', 'Campaign'], stage: ['stages', 'Stage'], contactlist: ['lists', 'List'] };
export function checkSpec(ws: string, input: unknown): { spec?: WorkflowSpec; issues: Issue[] } {
  const r = validateWorkflow(input);
  if (!r.spec) return r;
  for (const n of r.spec.nodes) {
    const def = nodeDef(n.type);
    if (!def) continue;
    const label = n.name || def.label;
    for (const f of def.fields) {
      const ref = REFS[f.type], v = n.config[f.key];
      if (ref && v && !db.get(`SELECT 1 FROM ${ref[0]} WHERE id=? AND workspace_id=?`, v, ws)) r.issues.push({ level: 'error', nodeId: n.id, message: `${label}: the chosen ${ref[1].toLowerCase()} no longer exists.` });
    }
    if (n.config.html) for (const i of contentIssues(ws, n.config.subject ?? 'x', n.config.html)) r.issues.push({ level: i.level, nodeId: n.id, message: `${label}: ${i.message}` });
    if (n.type === 'action.http' && n.config.url && !String(n.config.url).includes('{{')) { try { const h = new URL(n.config.url); if (h.protocol !== 'https:') r.issues.push({ level: 'error', nodeId: n.id, message: `${label}: use an https address.` }); else if (!(workspace(ws).settings.approvedHosts ?? []).includes(h.hostname)) r.issues.push({ level: 'error', nodeId: n.id, message: `${label}: ${h.hostname} is not an approved host. Add it in Settings, Security.` }); } catch { r.issues.push({ level: 'error', nodeId: n.id, message: `${label}: the address is not valid.` }); } }
  }
  if (usesAi(r.spec) && workspace(ws).ai.provider === 'none') r.issues.push({ level: 'warning', message: 'This workflow has AI steps, but AI is switched off for this workspace. Those steps will fail.' });
  if (r.spec.nodes.some((n) => ['action.send_email', 'action.send_followup'].includes(n.type)) && !workspace(ws).profile.address?.trim()) r.issues.push({ level: 'error', message: 'Add your business postal address in Settings. Marketing email must show it.' });
  return r;
}
/** Drafts may be incomplete, but must be structurally readable. */
function readable(input: unknown): WorkflowSpec {
  const r = validateWorkflow(input);
  if (!r.spec) throw bad('This is not a valid workflow.', r.issues);
  return r.spec;
}
export function createWorkflow(ws: string, input: unknown, actor: Actor) {
  const spec = readable(input), id = newId('wf'), now = iso();
  db.insert('workflows', { id, workspace_id: ws, name: spec.name, description: spec.description, draft: spec, created_by: actor.name, created_at: now, updated_at: now });
  audit(ws, actor, 'workflow.created', 'workflow', id);
  return getWorkflow(ws, id);
}
export function updateWorkflow(ws: string, id: string, input: unknown, actor: Actor, expectUpdatedAt?: string) {
  const w = owned('workflows', ws, id, 'Workflow');
  if (expectUpdatedAt && w.updated_at !== expectUpdatedAt) throw conflict('This workflow was changed somewhere else. Reload it before saving.');
  const spec = readable(input);
  db.update('workflows', id, { draft: spec, name: spec.name, description: spec.description, updated_at: iso() });
  db.run("UPDATE approvals SET status='withdrawn', decided_at=? WHERE subject_id=? AND status='pending'", iso(), id);
  audit(ws, actor, 'workflow.updated', 'workflow', id);
  return getWorkflow(ws, id);
}
export function getWorkflow(ws: string, id: string): Row {
  const w = owned('workflows', ws, id, 'Workflow');
  const live = w.version ? db.get('SELECT spec FROM workflow_versions WHERE workflow_id=? AND version=?', id, w.version)?.spec : null;
  return { ...w, issues: checkSpec(ws, w.draft).issues, versions: db.all('SELECT version,created_by,created_at FROM workflow_versions WHERE workflow_id=? ORDER BY version DESC', id), changed: !live || JSON.stringify(live) !== JSON.stringify(w.draft) };
}
export const listWorkflows = (ws: string) => db.all(`SELECT w.id,w.name,w.description,w.status,w.version,w.updated_at,w.created_by,w.next_at,w.draft,
  (SELECT count(*) FROM workflow_runs r WHERE r.workflow_id=w.id AND r.mode='live') runs, (SELECT count(*) FROM workflow_runs r WHERE r.workflow_id=w.id AND r.mode='live' AND r.status='failed') failed,
  (SELECT count(*) FROM workflow_runs r WHERE r.workflow_id=w.id AND r.status IN ('running','waiting')) active, (SELECT MAX(started_at) FROM workflow_runs r WHERE r.workflow_id=w.id) last_run FROM workflows w WHERE w.workspace_id=? ORDER BY w.updated_at DESC`, ws)
  .map(({ draft, ...w }) => ({ ...w, steps: draft.nodes.length, triggers: draft.nodes.filter((n: any) => n.type.startsWith('trigger.')).map((n: any) => n.type) }));

/** Publishing is the approval: it freezes an immutable version that runs use. Human only. */
export function publishWorkflow(ws: string, id: string, actor: Actor) {
  if (actor.type !== 'user') throw bad('Workflows can only be published by a person.');
  const w = owned('workflows', ws, id, 'Workflow');
  const r = checkSpec(ws, w.draft);
  if (!r.spec || r.issues.some((i) => i.level === 'error')) throw bad('Fix the problems before publishing.', r.issues);
  return db.tx(() => {
    const version = db.scalar('SELECT COALESCE(MAX(version),0) FROM workflow_versions WHERE workflow_id=?', id) + 1, now = iso();
    db.insert('workflow_versions', { id: newId('wfv'), workspace_id: ws, workflow_id: id, version, spec: r.spec, created_by: actor.name, created_at: now });
    db.update('workflows', id, { status: 'published', version, updated_at: now });
    db.run("UPDATE approvals SET status='approved', decided_at=? WHERE subject_id=? AND status='pending'", now, id);
    scheduleNext(id);
    audit(ws, actor, 'workflow.published', 'workflow', id, { version });
    return getWorkflow(ws, id);
  });
}
export function requestPublish(ws: string, id: string, actor: Actor) {
  const w = owned('workflows', ws, id, 'Workflow'), r = checkSpec(ws, w.draft);
  db.run("UPDATE approvals SET status='withdrawn', decided_at=? WHERE subject_id=? AND status='pending'", iso(), id);
  db.insert('approvals', { id: newId('apr'), workspace_id: ws, kind: 'workflow', subject_id: id, summary: `Publish "${w.name}"`, detail: { issues: r.issues }, hash: w.updated_at, requested_by: actor.name, created_at: iso() });
  notify(ws, 'info', `"${w.name}" is waiting to be published`, `Requested by ${actor.name}`, '/approvals');
  audit(ws, actor, 'workflow.approval_requested', 'workflow', id);
  return { issues: r.issues };
}
export function controlWorkflow(ws: string, id: string, action: 'pause' | 'resume' | 'stop', actor: Actor) {
  const w = owned('workflows', ws, id, 'Workflow');
  db.tx(() => {
    if (action === 'resume') { if (!w.version) throw conflict('Publish the workflow first.'); db.update('workflows', id, { status: 'published' }); scheduleNext(id); }
    else {
      if (!w.version) throw conflict('This workflow is not running.');
      db.update('workflows', id, { status: action === 'pause' ? 'paused' : 'stopped' });
      db.run('UPDATE workflows SET next_at=NULL WHERE id=?', id);
      if (action === 'stop') for (const r of db.all("SELECT id FROM workflow_runs WHERE workflow_id=? AND status IN ('running','waiting')", id)) cancelRun(ws, r.id, actor, 'Workflow stopped');
    }
    audit(ws, actor, `workflow.${action}`, 'workflow', id);
  });
  return getWorkflow(ws, id);
}
export function cancelRun(ws: string, runId: string, actor: Actor, reason = 'Cancelled') {
  const r = owned('workflow_runs', ws, runId, 'Run');
  if (!['running', 'waiting'].includes(r.status)) return r;
  db.tx(() => {
    db.run("UPDATE workflow_runs SET status='cancelled', error=?, finished_at=? WHERE id=?", reason, iso(), runId);
    db.run("UPDATE workflow_steps SET status='cancelled', finished_at=? WHERE run_id=? AND status IN ('queued','running','waiting')", iso(), runId);
    db.run("UPDATE jobs SET status='cancelled', finished_at=? WHERE status='queued' AND type='step' AND json_extract(payload,'$.runId')=?", iso(), runId);
    db.run("UPDATE messages SET status='cancelled', error=? WHERE run_id=? AND status IN ('queued','draft')", reason, runId);
    audit(ws, actor, 'run.cancelled', 'workflow_run', runId);
  });
  return owned('workflow_runs', ws, runId, 'Run');
}
export function deleteWorkflow(ws: string, id: string, actor: Actor) {
  const w = owned('workflows', ws, id, 'Workflow');
  if (w.status === 'published') throw conflict('Stop the workflow before deleting it.');
  db.run('DELETE FROM workflows WHERE id=?', id);
  audit(ws, actor, 'workflow.deleted', 'workflow', id, { name: w.name });
}
export const getRun = (ws: string, id: string) => ({ ...owned('workflow_runs', ws, id, 'Run'), contact: db.get('SELECT c.id,c.first_name,c.last_name,c.email FROM contacts c JOIN workflow_runs r ON r.contact_id=c.id WHERE r.id=? AND r.workspace_id=? AND c.workspace_id=?', id, ws, ws) ?? null, steps: db.all('SELECT * FROM workflow_steps WHERE run_id=? AND workspace_id=? ORDER BY started_at IS NULL, started_at, rowid', id, ws) });
