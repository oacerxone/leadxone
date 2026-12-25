import { Cron } from 'croner';
import { db, workspace, audit, SYSTEM } from '../ctx.ts';
import { iso, clock, type Row } from '../db.ts';
import type { WorkflowSpec } from '../../shared/workflow.ts';
import { contactIds } from '../services/contacts.ts';
import { startRun } from './events.ts';

const zoneOf = (ws: string, c: Row) => c.timezone || workspace(ws).profile.timezone || 'UTC';
const nextOf = (ws: string, c: Row, from: number) => { const c2 = new Cron(c.cron, { timezone: zoneOf(ws, c), paused: true }); return c2.nextRun(new Date(from))?.getTime() ?? null; };
const published = (id: string) => db.get("SELECT w.*, v.spec FROM workflows w JOIN workflow_versions v ON v.workflow_id=w.id AND v.version=w.version WHERE w.id=? AND w.status='published'", id);
export function scheduleNext(workflowId: string) {
  const w = published(workflowId);
  const times = w ? (w.spec as WorkflowSpec).nodes.filter((n) => n.type === 'trigger.schedule').map((n) => nextOf(w.workspace_id, n.config, clock.now())).filter((x) => x !== null) : [];
  db.run('UPDATE workflows SET next_at=? WHERE id=?', times.length ? iso(Math.min(...times)) : null, workflowId);
}
const GRACE = 5 * 60_000;
export function runSchedules() {
  for (const { id, next_at } of db.all("SELECT id,next_at FROM workflows WHERE status='published' AND next_at<=?", iso())) db.tx(() => {
    const w = published(id)!, due = Date.parse(next_at), late = clock.now() - due > GRACE;
    for (const n of (w.spec as WorkflowSpec).nodes) {
      if (n.type !== 'trigger.schedule' || nextOf(w.workspace_id, n.config, due - 1000) !== due) continue;
      if (late && n.config.missed === 'skip') { audit(w.workspace_id, SYSTEM, 'schedule.skipped', 'workflow', id, { due: next_at }); continue; }
      // However many occurrences were missed, at most one run makes up for them.
      for (const contactId of n.config.listId ? contactIds(w.workspace_id, { listId: n.config.listId }) : [null]) startRun({ ws: w.workspace_id, workflowId: id, version: w.version, spec: w.spec, triggerId: n.id, contactId, payload: { scheduledFor: next_at, late }, dedupe: `${n.id}:${next_at}:${contactId ?? ''}` });
    }
    scheduleNext(id);
  });
}
