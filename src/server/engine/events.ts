import { db, notify, audit, SYSTEM } from '../ctx.ts';
import { iso, newId, clock, type Row } from '../db.ts';
import type { WorkflowSpec } from '../../shared/workflow.ts';
import { upsertContact } from '../services/contacts.ts';
import { normEmail, path } from '../util.ts';

/**
 * Domain events. `emit` runs inside the caller's transaction, so an event and the workflow
 * runs it starts are saved together or not at all.
 */
export type EventType = 'contact_created' | 'csv_import' | 'email_reply' | 'form_submitted' | 'meta_lead' | 'webhook' | 'stage_changed' | 'score_reached';
const MAX_DEPTH = 5;
let cause: { depth: number } = { depth: 0 };
/** Marks events raised by a workflow, so workflows that trigger each other cannot run away. */
export function causedBy<T>(run: Row, fn: () => T): T {
  const prev = cause;
  cause = { depth: (run.trigger?._depth ?? 0) + 1 };
  try { return fn(); } finally { cause = prev; }
}

function accepts(type: EventType, c: Row, p: Row): boolean {
  switch (type) {
    case 'contact_created': return !c.source || c.source === p.source;
    case 'email_reply': return (!c.campaignId || c.campaignId === p.campaignId) && (!c.classification || c.classification === p.classification);
    case 'form_submitted': return !c.formId || c.formId === p.formId;
    case 'webhook': return c.webhookId === p.webhookId;
    case 'stage_changed': return !c.stageId || c.stageId === p.stageId;
    case 'score_reached': return p.from < c.threshold && p.to >= c.threshold;
    default: return true;
  }
}
export function emit(ws: string, type: EventType, payload: Row) {
  for (const w of db.all("SELECT w.id, w.version, v.spec FROM workflows w JOIN workflow_versions v ON v.workflow_id=w.id AND v.version=w.version WHERE w.workspace_id=? AND w.status='published' AND instr(v.spec,?)>0", ws, `"trigger.${type}"`)) {
    const t = (w.spec as WorkflowSpec).nodes.find((n) => n.type === `trigger.${type}` && accepts(type, n.config, payload));
    if (!t) continue;
    let contactId = payload.contactId ?? null;
    if (type === 'webhook' && t.config.emailPath) {
      const email = normEmail(String(path(payload.body, t.config.emailPath) ?? ''));
      if (email) contactId = upsertContact(ws, { email }, { source: 'webhook', sourceDetail: { workflow: w.spec.name }, mode: 'fill', actor: SYSTEM }).contact.id;
      else audit(ws, SYSTEM, 'webhook.no_email', 'workflow', w.id, { path: t.config.emailPath });
    }
    startRun({ ws, workflowId: w.id, version: w.version, spec: w.spec, triggerId: t.id, contactId, payload, dedupe: payload.dedupe });
  }
}
export interface StartInput { ws: string; workflowId: string; version: number; spec: WorkflowSpec; triggerId: string; contactId: string | null; payload: Row; dedupe?: string; mode?: 'live' | 'test' }
export function startRun(i: StartInput): string | null {
  const test = i.mode === 'test';
  if (!test) {
    if (cause.depth > MAX_DEPTH) { audit(i.ws, SYSTEM, 'workflow.loop_stopped', 'workflow', i.workflowId, { depth: cause.depth }); notify(i.ws, 'warning', 'Workflows are triggering each other', `"${i.spec.name}" was not started again.`, `/workflows/${i.workflowId}`, `loop:${i.workflowId}:${iso().slice(0, 10)}`); return null; }
    if (db.scalar("SELECT count(*) FROM workflow_runs WHERE workflow_id=? AND workspace_id=? AND mode='live' AND started_at>?", i.workflowId, i.ws, iso(clock.now() - 864e5)) >= i.spec.settings.maxRunsPerDay) {
      notify(i.ws, 'warning', `"${i.spec.name}" reached its daily limit`, `It will not start again until older runs are more than 24 hours old.`, `/workflows/${i.workflowId}`, `cap:${i.workflowId}:${iso().slice(0, 10)}`);
      return null;
    }
  }
  const id = newId('run'), now = iso();
  const key = test ? null : i.spec.settings.reentry === 'once' && i.contactId ? `once:${i.workflowId}:${i.contactId}` : i.dedupe ? `ev:${i.workflowId}:${i.dedupe}` : null;
  const { dedupe: _, ...payload } = i.payload;
  const n = db.run('INSERT INTO workflow_runs(id,workspace_id,workflow_id,version,spec,mode,status,contact_id,trigger,context,dedupe_key,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING',
    id, i.ws, i.workflowId, i.version, i.spec, i.mode ?? 'live', 'running', i.contactId, { ...payload, _depth: cause.depth }, { nodes: {} }, key, now);
  if (!n) return null;
  const t = i.spec.nodes.find((x) => x.id === i.triggerId)!;
  db.insert('workflow_steps', { id: newId('stx'), workspace_id: i.ws, run_id: id, node_id: t.id, node_type: t.type, status: 'completed', output: payload, handle: 'out', started_at: now, finished_at: now });
  advance(db.get('SELECT * FROM workflow_runs WHERE id=?', id)!, t.id, 'out');
  return id;
}
/** Queue the steps after `nodeId`, or finish the run if nothing is left. */
export function advance(run: Row, nodeId: string, handle: string) {
  const spec = run.spec as WorkflowSpec;
  for (const e of spec.edges) if (e.source === nodeId && e.sourceHandle === handle) {
    const node = spec.nodes.find((n) => n.id === e.target)!;
    // UNIQUE(run, node): where branches rejoin, the first arrival runs the step.
    const added = db.run("INSERT INTO workflow_steps(id,workspace_id,run_id,node_id,node_type,status) VALUES(?,?,?,?,?,'queued') ON CONFLICT DO NOTHING", newId('stx'), run.workspace_id, run.id, node.id, node.type);
    if (added) enqueue(run.workspace_id, run.mode === 'test' ? 'step_test' : 'step', { runId: run.id, nodeId: node.id }, { key: `step:${run.id}:${node.id}` });
  }
  const left = db.get("SELECT SUM(status IN ('queued','running')) busy, SUM(status='waiting') waiting FROM workflow_steps WHERE run_id=?", run.id)!;
  if (!left.busy && !left.waiting) db.run("UPDATE workflow_runs SET status='completed', finished_at=? WHERE id=? AND status IN ('running','waiting')", iso(), run.id);
  else db.run("UPDATE workflow_runs SET status=? WHERE id=? AND status IN ('running','waiting')", left.busy ? 'running' : 'waiting', run.id);
}
export function enqueue(ws: string | null, type: string, payload: object, o: { at?: number; key?: string; maxAttempts?: number } = {}) {
  db.run(`INSERT INTO jobs(id,workspace_id,type,payload,run_at,max_attempts,dedupe_key,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`,
    newId('job'), ws, type, payload, iso(o.at ?? clock.now()), o.maxAttempts ?? 5, o.key, iso());
}
/** A reply arrived: wake the steps that are waiting for it. They re-check the facts themselves. */
export function wakeReply(ws: string, contactId: string, _info?: object) { wake("wait_kind='reply' AND wait_key=?", ws, contactId); }
export function wakeStep(ws: string, stepId: string) { wake('id=?', ws, stepId); }
function wake(where: string, ws: string, arg: string) {
  for (const s of db.all(`SELECT run_id,node_id FROM workflow_steps WHERE workspace_id=? AND status='waiting' AND ${where}`, ws, arg)) db.run("UPDATE jobs SET run_at=? WHERE dedupe_key=? AND status='queued'", iso(), `step:${s.run_id}:${s.node_id}`);
}
