import { db, owned, activity, bad, workspace, SYSTEM, type Actor } from '../ctx.ts';
import { iso, newId, type Row } from '../db.ts';
import { setLifecycle, raiseLifecycle, getContact } from './contacts.ts';
import { emit } from '../engine/events.ts';

export interface StageInput { id?: string; name: string; kind: 'open' | 'won' | 'lost'; probability: number }
export function savePipeline(ws: string, id: string | null, input: { name: string; stages: StageInput[] }) {
  if (!input.stages.some((s) => s.kind === 'open')) throw bad('A pipeline needs at least one open stage.');
  return db.tx(() => {
    const pid = id ?? newId('pip');
    if (id) { owned('pipelines', ws, id, 'Pipeline'); db.run('UPDATE pipelines SET name=? WHERE id=?', input.name, id); }
    else db.insert('pipelines', { id: pid, workspace_id: ws, name: input.name, position: db.scalar('SELECT count(*) FROM pipelines WHERE workspace_id=?', ws), created_at: iso() });
    const existing = db.all('SELECT id,name FROM stages WHERE pipeline_id=?', pid);
    const keep = new Set(input.stages.map((s) => s.id).filter(Boolean));
    for (const s of existing) if (!keep.has(s.id)) {
      if (db.scalar('SELECT count(*) FROM deals WHERE stage_id=?', s.id)) throw bad(`Move the deals out of "${s.name}" before removing it.`);
      db.run('DELETE FROM stages WHERE id=?', s.id);
    }
    input.stages.forEach((s, position) => {
      if (s.id && existing.some((e) => e.id === s.id)) db.update('stages', s.id, { name: s.name, kind: s.kind, probability: s.probability, position });
      else db.insert('stages', { id: newId('stg'), workspace_id: ws, pipeline_id: pid, name: s.name, kind: s.kind, probability: s.probability, position });
    });
    return getPipeline(ws, pid);
  });
}
export const getPipeline = (ws: string, id: string): Row => ({ ...owned('pipelines', ws, id, 'Pipeline'), stages: db.all('SELECT * FROM stages WHERE pipeline_id=? ORDER BY position', id) });
export const listPipelines = (ws: string) => db.all('SELECT id FROM pipelines WHERE workspace_id=? ORDER BY position', ws).map((p) => getPipeline(ws, p.id));

const DEAL_SQL = `SELECT d.*, s.name stage_name, s.kind stage_kind, s.probability, c.first_name, c.last_name, c.company, c.email, c.score, c.source
  FROM deals d JOIN stages s ON s.id=d.stage_id JOIN contacts c ON c.id=d.contact_id`;
export const listDeals = (ws: string, f: { pipelineId?: string; contactId?: string }) =>
  db.all(`${DEAL_SQL} WHERE d.workspace_id=? AND (? IS NULL OR d.pipeline_id=?) AND (? IS NULL OR d.contact_id=?) ORDER BY d.stage_changed_at DESC LIMIT 2000`, ws, f.pipelineId, f.pipelineId, f.contactId, f.contactId);
export const getDeal = (ws: string, id: string) => { owned('deals', ws, id, 'Deal'); return db.get(`${DEAL_SQL} WHERE d.id=?`, id)!; };

export function createDeal(ws: string, i: { contactId: string; stageId?: string; title: string; value?: number; currency?: string; owner?: string; expected_close?: string }, actor: Actor = SYSTEM) {
  return db.tx(() => {
    const c = getContact(ws, i.contactId);
    const stage = i.stageId ? owned('stages', ws, i.stageId, 'Stage') : db.get("SELECT s.* FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE s.workspace_id=? AND s.kind='open' ORDER BY p.position, s.position", ws);
    if (!stage) throw bad('Create a pipeline first.');
    const id = newId('deal'), now = iso();
    db.insert('deals', { id, workspace_id: ws, contact_id: c.id, pipeline_id: stage.pipeline_id, stage_id: stage.id, title: i.title.trim() || 'New deal', value: i.value ?? 0,
      currency: i.currency ?? workspace(ws).profile.currency ?? 'USD', owner: i.owner ?? c.owner, expected_close: i.expected_close, status: stage.kind, created_at: now, updated_at: now, stage_changed_at: now, closed_at: stage.kind === 'open' ? null : now });
    activity(ws, c.id, 'deal', `Deal created: ${i.title.trim()}`, { dealId: id, value: i.value ?? 0, stage: stage.name }, actor);
    afterStage(ws, id, c.id, stage);
    return getDeal(ws, id);
  });
}
function afterStage(ws: string, dealId: string, contactId: string, stage: Row) {
  if (stage.kind === 'won') setLifecycle(ws, contactId, 'customer');
  else if (stage.kind === 'lost') { if (!db.scalar("SELECT count(*) FROM deals WHERE contact_id=? AND status IN ('open','won')", contactId)) setLifecycle(ws, contactId, 'lost'); }
  else raiseLifecycle(ws, contactId, 'engaged');
  emit(ws, 'stage_changed', { contactId, dealId, stageId: stage.id, stageName: stage.name });
}
export function moveDeal(ws: string, id: string, stageId: string, actor: Actor = SYSTEM, lostReason?: string) {
  return db.tx(() => {
    const d = getDeal(ws, id), stage = owned('stages', ws, stageId, 'Stage');
    if (d.stage_id === stage.id) return d;
    const now = iso();
    db.update('deals', id, { stage_id: stage.id, pipeline_id: stage.pipeline_id, status: stage.kind, stage_changed_at: now, updated_at: now, closed_at: stage.kind === 'open' ? null : now, lost_reason: stage.kind === 'lost' ? (lostReason ?? null) : null });
    activity(ws, d.contact_id, 'deal', `${d.title}: ${d.stage_name} to ${stage.name}`, { dealId: id, lostReason }, actor);
    afterStage(ws, id, d.contact_id, stage);
    return getDeal(ws, id);
  });
}
export function createTask(ws: string, i: { title: string; body?: string; contactId?: string | null; kind?: string; due_at?: string | null; owner?: string; dedupeKey?: string }, actor: Actor = SYSTEM) {
  if (i.contactId) getContact(ws, i.contactId);
  const id = newId('task');
  const n = db.run('INSERT INTO tasks(id,workspace_id,contact_id,title,body,kind,due_at,owner,dedupe_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING',
    id, ws, i.contactId, i.title.slice(0, 300), i.body, i.kind ?? 'task', i.due_at, i.owner, i.dedupeKey, iso());
  if (!n) return db.get('SELECT * FROM tasks WHERE dedupe_key=?', i.dedupeKey)!;
  if (i.contactId) activity(ws, i.contactId, 'task', `Task: ${i.title}`, { taskId: id, due: i.due_at }, actor);
  return db.get('SELECT * FROM tasks WHERE id=?', id)!;
}
