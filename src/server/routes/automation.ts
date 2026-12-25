import { z } from 'zod';
import { db, owned, bad, conflict } from '../ctx.ts';
import { type Row } from '../db.ts';
import { id, route } from '../http.ts';
import * as F from '../services/workflows.ts';
import * as H from '../services/webhooks.ts';
import { hookEndpoint } from '../services/collector.ts';
import { testWorkflow } from '../engine/worker.ts';
import { startRun, enqueue } from '../engine/events.ts';
import { contactIds } from '../services/contacts.ts';
import { audience } from './crm.ts';
import { cfg } from '../ctx.ts';
import { decideMessage } from '../services/inbox.ts';

export function automationRoutes() {
  const spec = z.record(z.string(), z.any());
  route('GET', '/w/:ws/workflows', { scope: 'read' }, ({ ws }) => F.listWorkflows(ws));
  route('POST', '/w/:ws/workflows', { scope: 'draft', body: z.object({ spec }) }, ({ ws, body, actor }) => F.createWorkflow(ws, body.spec, actor));
  route('POST', '/w/:ws/workflows/validate', { scope: 'read', body: z.object({ spec }) }, ({ ws, body }) => ({ issues: F.checkSpec(ws, body.spec).issues }));
  route('GET', '/w/:ws/workflows/:id', { scope: 'read' }, ({ ws, p }) => F.getWorkflow(ws, p.id));
  route('PUT', '/w/:ws/workflows/:id', { scope: 'draft', body: z.object({ spec, expectUpdatedAt: z.string().optional() }) }, ({ ws, p, body, actor }) => F.updateWorkflow(ws, p.id, body.spec, actor, body.expectUpdatedAt));
  route('DELETE', '/w/:ws/workflows/:id', { scope: 'human' }, ({ ws, p, actor }) => F.deleteWorkflow(ws, p.id, actor));
  route('GET', '/w/:ws/workflows/:id/versions/:v', { scope: 'read' }, ({ ws, p }) => { owned('workflows', ws, p.id, 'Workflow'); const v = db.get('SELECT * FROM workflow_versions WHERE workflow_id=? AND version=?', p.id, Number(p.v)); if (!v) throw bad('That version does not exist.'); return v; });
  route('POST', '/w/:ws/workflows/:id/duplicate', { scope: 'draft' }, ({ ws, p, actor }) => { const w = F.getWorkflow(ws, p.id); return F.createWorkflow(ws, { ...w.draft, name: `${w.name} (copy)`.slice(0, 120) }, actor); });
  route('POST', '/w/:ws/workflows/:id/publish', { scope: 'human', passcode: true, body: z.object({ expectUpdatedAt: z.string() }) }, ({ ws, p, body, actor }) => { if (owned('workflows', ws, p.id, 'Workflow').updated_at !== body.expectUpdatedAt) throw conflict('The workflow changed since you opened it. Review it again.'); return F.publishWorkflow(ws, p.id, actor); });
  route('POST', '/w/:ws/workflows/:id/request-publish', { scope: 'execute' }, ({ ws, p, actor }) => F.requestPublish(ws, p.id, actor));
  route('POST', '/w/:ws/workflows/:id/pause', { scope: 'execute' }, ({ ws, p, actor }) => F.controlWorkflow(ws, p.id, 'pause', actor));
  route('POST', '/w/:ws/workflows/:id/resume', { scope: 'human' }, ({ ws, p, actor }) => F.controlWorkflow(ws, p.id, 'resume', actor));
  route('POST', '/w/:ws/workflows/:id/stop', { scope: 'human' }, ({ ws, p, actor }) => F.controlWorkflow(ws, p.id, 'stop', actor));
  route('POST', '/w/:ws/workflows/:id/test', { scope: 'execute', body: z.object({ spec: spec.optional(), contactId: id.nullish(), payload: z.record(z.string(), z.any()).optional(), reply: z.boolean().optional(), triggerId: z.string().optional() }) }, async ({ ws, p, body, actor }) => {
    const w = owned('workflows', ws, p.id, 'Workflow');
    // Without permission to read leads, an agent tests with no contact rather than seeing one.
    const contactId = body.contactId && (actor.type === 'user' || actor.scopes?.includes('leads')) ? owned('contacts', ws, body.contactId, 'Contact').id : null;
    const r = await testWorkflow(ws, w.id, body.spec ?? w.draft, { contactId, payload: body.payload, reply: body.reply, triggerId: body.triggerId });
    return { issues: r.issues, run: r.runId ? F.getRun(ws, r.runId) : null };
  });
  route('POST', '/w/:ws/workflows/:id/run', { scope: 'human', body: z.object({ filter: audience.nullish() }) }, ({ ws, p, body }) => {
    const w = F.getWorkflow(ws, p.id);
    if (w.status !== 'published') throw bad('Publish the workflow first.');
    const v = db.get('SELECT spec FROM workflow_versions WHERE workspace_id=? AND workflow_id=? AND version=?', ws, w.id, w.version)!.spec, t = v.nodes.find((n: Row) => n.type === 'trigger.manual');
    if (!t) throw bad('This workflow has no manual start.');
    const people = body.filter && Object.keys(body.filter).length ? contactIds(ws, body.filter) : [null];
    let started = 0;
    db.tx(() => { for (const c of people) if (startRun({ ws, workflowId: w.id, version: w.version, spec: v, triggerId: t.id, contactId: c, payload: {} })) started++; });
    return { started, skipped: people.length - started };
  });
  route('GET', '/w/:ws/runs', { scope: 'read', query: z.object({ workflowId: z.string().optional(), status: z.string().optional(), mode: z.enum(['live', 'test']).default('live'), limit: z.coerce.number().min(1).max(200).default(50), offset: z.coerce.number().default(0) }) }, ({ ws, q, actor }) =>
    db.all('SELECT r.id,r.workflow_id,r.version,r.mode,r.status,r.contact_id,r.error,r.started_at,r.finished_at,w.name workflow,c.first_name,c.last_name,c.email FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id AND w.workspace_id=r.workspace_id LEFT JOIN contacts c ON c.id=r.contact_id AND c.workspace_id=r.workspace_id WHERE r.workspace_id=? AND r.mode=? AND (? IS NULL OR r.workflow_id=?) AND (? IS NULL OR r.status=?) ORDER BY r.started_at DESC LIMIT ? OFFSET ?', ws, q.mode, q.workflowId, q.workflowId, q.status, q.status, q.limit, q.offset)
      .map((r) => (actor.type === 'user' || actor.scopes?.includes('leads') ? r : { ...r, first_name: undefined, last_name: undefined, email: undefined })));
  route('GET', '/w/:ws/runs/:id', { scope: 'leads' }, ({ ws, p }) => F.getRun(ws, p.id));
  route('POST', '/w/:ws/runs/:id/cancel', { scope: 'execute' }, ({ ws, p, actor }) => F.cancelRun(ws, p.id, actor));
  route('POST', '/w/:ws/runs/:id/retry', { scope: 'human' }, ({ ws, p }) => db.tx(() => {
    const r = owned('workflow_runs', ws, p.id, 'Run');
    if (r.status !== 'failed' || r.mode !== 'live') throw bad('Only a failed run can be tried again.');
    const s = db.get("SELECT * FROM workflow_steps WHERE run_id=? AND status='failed'", r.id);
    if (!s) throw bad('There is no failed step to try again.');
    db.run("UPDATE workflow_steps SET status='queued', error=NULL, finished_at=NULL WHERE id=?", s.id);
    db.run("UPDATE workflow_runs SET status='running', error=NULL, finished_at=NULL WHERE id=?", r.id);
    db.run('DELETE FROM jobs WHERE dedupe_key=?', `step:${r.id}:${s.node_id}`);
    enqueue(ws, 'step', { runId: r.id, nodeId: s.node_id }, { key: `step:${r.id}:${s.node_id}` });
    return F.getRun(ws, r.id);
  }));

  const hook = (ws: string, h: Row) => ({ ...h, local_url: `${cfg.publicOrigin}/hooks/${h.key}`, public_url: hookEndpoint(ws, h.key) });
  route('GET', '/w/:ws/webhooks', { scope: 'human' }, ({ ws }) => db.all('SELECT * FROM webhooks WHERE workspace_id=? ORDER BY created_at DESC', ws).map((h) => hook(ws, h)));
  route('POST', '/w/:ws/webhooks', { scope: 'human', body: z.object({ name: z.string().trim().min(1).max(100) }) }, ({ ws, body, actor }) => hook(ws, H.createWebhook(ws, body.name, actor)));
  route('DELETE', '/w/:ws/webhooks/:id', { scope: 'human' }, ({ ws, p }) => { owned('webhooks', ws, p.id, 'Webhook'); db.run('DELETE FROM webhooks WHERE id=?', p.id); });

  route('GET', '/w/:ws/approvals', { scope: 'read', query: z.object({ status: z.string().default('pending') }) }, ({ ws, q, actor }) => db.all('SELECT * FROM approvals WHERE workspace_id=? AND status=? ORDER BY created_at DESC LIMIT 200', ws, q.status)
    .map((a) => (a.kind === 'message' ? { ...a, ...(actor.type === 'user' ? { message: db.get('SELECT id,subject,html,text,to_email,kind,ai_generated FROM messages WHERE id=?', a.subject_id) } : { detail: null }) } : a)));
  route('POST', '/w/:ws/approvals/:id/reject', { scope: 'human', body: z.object({ reason: z.string().max(500).optional() }) }, ({ ws, p, body, actor }) => db.tx(() => {
    const a = owned('approvals', ws, p.id, 'Approval');
    if (a.status !== 'pending') throw bad('This request has already been decided.');
    if (a.kind === 'message') decideMessage(ws, a.subject_id, false, undefined, actor);
    if (a.kind === 'campaign') db.run("UPDATE campaigns SET status='draft' WHERE id=? AND status='pending_approval'", a.subject_id);
    db.run("UPDATE approvals SET status='rejected', decided_at=datetime('now'), reason=? WHERE id=?", body.reason, a.id);
  }));
}
