import { db, notify, audit, getSetting, setSetting, SYSTEM } from '../ctx.ts';
import { iso, clock, newId, type Row } from '../db.ts';
import { fill } from '../util.ts';
import { advance, causedBy, startRun } from './events.ts';
import { executors, contextData, StepError, RetryAfter, type StepResult } from './nodes.ts';
import { runSchedules } from './schedule.ts';
import { stopped, pickNext, deliver, busy, reconcileUnknown } from '../services/email.ts';
import { releaseDue, finishCampaigns } from '../services/campaigns.ts';
import { syncAccount, classifyUnclear } from '../services/inbox.ts';
import { syncCollector } from '../services/collector.ts';
import { sheetsDue, syncSheet } from '../services/sheets.ts';
import { syncGoogle } from '../services/google.ts';
import { syncMeta } from '../services/ads.ts';
import { createBackup, listBackups, backupPath } from '../services/workspaces.ts';
import { checkSpec } from '../services/workflows.ts';
import { SAMPLE_CONTACT } from '../../shared/constants.ts';
import type { WorkflowSpec } from '../../shared/workflow.ts';
import fs from 'node:fs';

/* ---------- jobs ---------- */
const CONCURRENCY = 4;
let running = 0;
function claim(type: string, where = '', ...args: any[]): Row | undefined {
  return db.all(`UPDATE jobs SET status='running', attempts=attempts+1, lease_until=? WHERE id=(SELECT id FROM jobs WHERE status='queued' AND type=? AND run_at<=? ${where} ORDER BY run_at, created_at LIMIT 1) RETURNING *`, iso(clock.now() + 15 * 60_000), type, iso(), ...args)[0];
}
function settle(job: Row, status: string, error?: string) { db.run('UPDATE jobs SET status=?, last_error=?, finished_at=?, lease_until=NULL WHERE id=?', status, error, iso(), job.id); }
/** Put the job back without counting an attempt. */
function postpone(job: Row, at: number) { db.run("UPDATE jobs SET status='queued', run_at=?, attempts=MAX(0,attempts-1), lease_until=NULL WHERE id=?", iso(at), job.id); }

export async function runStep(job: Row, testReply = false): Promise<void> {
  const { runId, nodeId } = job.payload;
  const run = db.get('SELECT * FROM workflow_runs WHERE id=? AND workspace_id=?', runId, job.workspace_id);
  const step = run && db.get('SELECT * FROM workflow_steps WHERE run_id=? AND node_id=? AND workspace_id=?', runId, nodeId, job.workspace_id);
  if (!run || !step || !['running', 'waiting'].includes(run.status) || ['completed', 'failed', 'cancelled'].includes(step.status)) return settle(job, 'cancelled');
  const test = run.mode === 'test';
  if (!test) {
    if (stopped(run.workspace_id)) return postpone(job, clock.now() + 30_000);
    const status = db.scalar<string>('SELECT status FROM workflows WHERE id=?', run.workflow_id);
    if (status === 'paused') return postpone(job, clock.now() + 30_000);
  }
  const spec = run.spec as WorkflowSpec, node = spec.nodes.find((n) => n.id === nodeId)!;
  const contact = run.contact_id ? db.get('SELECT * FROM contacts WHERE id=? AND workspace_id=?', run.contact_id, run.workspace_id) ?? null : test ? samplePerson(run, spec) : null;
  const data = contextData(run.workspace_id, run, contact);
  db.run("UPDATE workflow_steps SET status='running', attempts=attempts+1, started_at=COALESCE(started_at,?) WHERE id=?", iso(), step.id);
  db.run("UPDATE workflow_runs SET status='running' WHERE id=? AND status='waiting'", runId);
  let timer: NodeJS.Timeout | undefined;
  try {
    const exec = executors[node.type];
    if (!exec) throw new StepError(`This version of Leadxone does not know the step "${node.type}".`);
    const seconds = spec.settings.nodeTimeoutSeconds;
    const r: StepResult = await Promise.race([
      Promise.resolve(exec({ ws: run.workspace_id, run, node, step, contact, test, testReply, config: node.config, data, interrupted: step.status === 'running', key: `${runId}:${nodeId}`, actor: { type: 'system', name: spec.name }, t: (k) => fill(String(node.config[k] ?? ''), data) })),
      new Promise<never>((_, no) => { timer = setTimeout(() => no(new StepError(`Stopped after ${seconds} seconds without finishing.`)), seconds * 1000); }),
    ]);
    db.tx(() => {
      // The run may have been cancelled while the step was working.
      if (!['running', 'waiting'].includes(db.scalar<string>('SELECT status FROM workflow_runs WHERE id=?', runId))) return settle(job, 'cancelled');
      if (r.wait) {
        db.update('workflow_steps', step.id, { status: 'waiting', wait_kind: r.wait.kind, wait_key: r.wait.key ?? null, resume_at: iso(r.wait.until) });
        db.run("UPDATE jobs SET status='queued', run_at=?, attempts=0, lease_until=NULL WHERE id=?", iso(r.wait.until), job.id);
        db.run("UPDATE workflow_runs SET status='waiting' WHERE id=? AND NOT EXISTS(SELECT 1 FROM workflow_steps WHERE run_id=? AND status IN ('queued','running'))", runId, runId);
        return;
      }
      const late = r.commit ? causedBy(run, r.commit) : undefined;
      const out = { ...r, ...(late && typeof late === 'object' ? late : {}) };
      const handle = out.handle ?? (test && node.type.startsWith('ai.') ? firstHandle(spec, nodeId) : 'out');
      db.update('workflow_steps', step.id, { status: 'completed', output: out.output ?? {}, handle, finished_at: iso(), error: null });
      const fresh = db.get('SELECT * FROM workflow_runs WHERE id=?', runId)!;
      fresh.context = { ...fresh.context, nodes: { ...(fresh.context.nodes ?? {}), [nodeId]: out.output ?? {} } };
      db.update('workflow_runs', runId, { context: fresh.context });
      settle(job, 'done');
      if (out.end) {
        db.run("UPDATE workflow_steps SET status='cancelled', finished_at=? WHERE run_id=? AND status IN ('queued','waiting')", iso(), runId);
        db.run("UPDATE jobs SET status='cancelled' WHERE status='queued' AND json_extract(payload,'$.runId')=?", runId);
        db.update('workflow_runs', runId, { status: 'completed', finished_at: iso() });
      } else advance(fresh, nodeId, handle);
    });
  } catch (e: any) {
    const permanent = e instanceof StepError || (e.status >= 400 && e.status < 500) || test;
    if (!permanent && job.attempts < job.max_attempts) {
      const wait = e instanceof RetryAfter && e.seconds ? e.seconds * 1000 : Math.min(36e5, 10_000 * 3 ** (job.attempts - 1)) * (0.8 + Math.random() * 0.4);
      db.run("UPDATE jobs SET status='queued', run_at=?, last_error=?, lease_until=NULL WHERE id=?", iso(clock.now() + wait), e.message, job.id);
      db.update('workflow_steps', step.id, { status: 'queued', error: `Attempt ${job.attempts}: ${e.message}` });
      return;
    }
    db.tx(() => {
      settle(job, 'failed', e.message);
      db.update('workflow_steps', step.id, { status: 'failed', error: e.message, finished_at: iso() });
      db.run("UPDATE workflow_steps SET status='cancelled', finished_at=? WHERE run_id=? AND status IN ('queued','waiting')", iso(), runId);
      db.run("UPDATE jobs SET status='cancelled' WHERE status='queued' AND json_extract(payload,'$.runId')=?", runId);
      db.update('workflow_runs', runId, { status: 'failed', error: `${node.name || node.type}: ${e.message}`, finished_at: iso() });
      if (!test) notify(run.workspace_id, 'error', `"${spec.name}" failed for a contact`, e.message, `/monitor`, `fail:${run.workflow_id}:${iso().slice(0, 13)}`);
    });
  } finally { clearTimeout(timer); }
}
const firstHandle = (spec: WorkflowSpec, id: string) => spec.edges.find((e) => e.source === id)?.sourceHandle ?? 'out';

/** Runs a workflow right now with every effect simulated. Waits are skipped. */
export async function testWorkflow(ws: string, workflowId: string, specInput: unknown, o: { contactId?: string | null; payload?: Row; reply?: boolean; triggerId?: string }) {
  const { spec, issues } = checkSpec(ws, specInput);
  if (!spec) return { runId: null, issues };
  const t = spec.nodes.find((n) => n.type.startsWith('trigger.') && (!o.triggerId || n.id === o.triggerId));
  if (!t) return { runId: null, issues };
  const runId = startRun({ ws, workflowId, version: 0, spec, triggerId: t.id, contactId: o.contactId ?? null, payload: o.payload ?? {}, mode: 'test' })!;
  for (let i = 0; i < 400; i++) { const job = claim('step_test', "AND workspace_id=? AND json_extract(payload,'$.runId')=?", ws, runId); if (!job) break; await runStep(job, !!o.reply); }
  return { runId, issues };
}

/* ---------- the loop ---------- */
interface Beat { at: number; started: number }
const every = new Map<string, number>();
const backoff = new Map<string, { n: number; until: number }>();
const active = new Set<string>();
function due(key: string, ms: number) { const t = clock.now(), last = every.get(key) ?? 0; if (t >= last && t - last < ms) return false; every.set(key, t); return true; }
/** Background work that must not overlap itself and slows down while it keeps failing. */
function background(key: string, fn: () => Promise<unknown>) {
  const b = backoff.get(key);
  if (active.has(key) || (b && b.until > Date.now())) return;
  active.add(key);
  fn().then(() => backoff.delete(key), (e) => {
    const n = (b?.n ?? 0) + 1;
    backoff.set(key, { n, until: Date.now() + Math.min(36e5, 30_000 * 2 ** n) });
    console.warn(`${key}: ${(e as Error).message}`);
  }).finally(() => active.delete(key));
}
/** A test without a chosen contact uses an invented one, but only where a live run would have a contact by then. */
function samplePerson(run: Row, spec: WorkflowSpec): Row | null {
  const start = db.scalar<string>("SELECT node_type FROM workflow_steps WHERE run_id=? AND node_type LIKE 'trigger.%'", run.id) ?? '';
  const made = spec.nodes.some((n) => n.type === 'action.upsert_contact' && run.context?.nodes?.[n.id]);
  return made || !['trigger.webhook', 'trigger.schedule'].includes(start) ? { ...SAMPLE_CONTACT, workspace_id: run.workspace_id } : null;
}
export const engine = { running: false, startedAt: null as string | null, lastTick: 0 };
let loop: NodeJS.Timeout | undefined;

export function recover() {
  // Nothing can still be running: this process has just started.
  db.run("UPDATE jobs SET status='queued', lease_until=NULL WHERE status='running'");
  db.run("UPDATE jobs SET status='cancelled' WHERE type='step_test' AND status='queued'");
  for (const a of db.all("SELECT id,spec FROM ad_campaigns WHERE status='publishing'")) db.update('ad_campaigns', a.id, { status: 'publish_failed', error: 'Leadxone stopped while publishing. Check Ads Manager, then duplicate this draft.', spec: { ...a.spec, remote: { ...(a.spec.remote ?? {}), uncertain: 'next part' } } });
  const beat = getSetting<Beat | null>('heartbeat', null);
  if (beat && clock.now() - beat.at > 120_000) recordGap(beat.at, clock.now(), 'off');
}
function recordGap(from: number, to: number, kind: 'off' | 'asleep') {
  db.insert('downtime', { id: newId('dwn'), started_at: iso(from), ended_at: iso(to), kind });
  const overdue = db.scalar("SELECT count(*) FROM enrollments WHERE status='active' AND next_at<=?", iso()) + db.scalar("SELECT count(*) FROM jobs WHERE status='queued' AND run_at<=?", iso());
  if (to - from > 36e5 && overdue) notify(null, 'info', kind === 'off' ? 'Automation was paused while Leadxone was not running' : 'Automation was paused while the computer was asleep', `${overdue} overdue items are being worked through at the normal pace.`, '/monitor', `gap:${iso(from)}`);
}
const SYNC: Record<string, (id: string) => Promise<unknown>> = { meta: syncMeta, collector: syncCollector, google: syncGoogle };
export function tick() {
  const now = clock.now();
  if (engine.lastTick && now - engine.lastTick > 120_000) recordGap(engine.lastTick, now, 'asleep');
  engine.lastTick = now;
  if (due('heartbeat', 15_000)) setSetting('heartbeat', { at: now });
  if (due('leases', 30_000)) db.run("UPDATE jobs SET status='queued', lease_until=NULL WHERE status='running' AND lease_until<?", iso());
  while (running < CONCURRENCY) {
    const job = claim('step');
    if (!job) break;
    running++;
    runStep(job).catch((e) => { console.error('Step crashed', e); settle(job, 'failed', e.message); }).finally(() => running--);
  }
  if (getSetting('emergencyStop', false)) return;
  if (due('schedules', 1000)) runSchedules();
  for (const a of db.all("SELECT * FROM email_accounts WHERE status IN ('ready','untested')")) {
    if (busy(a.id)) continue;
    let m = pickNext(a);
    if (!m && releaseDue(a)) m = pickNext(a);
    if (m) void deliver(m).catch((e) => console.error('Delivery crashed', e));
  }
  if (due('finish', 5000)) { finishCampaigns(); remind(); }
  if (due('classify', 15_000)) background('classify', classifyUnclear);
  if (due('reconcile', 30_000)) background('reconcile', reconcileUnknown);
  if (due('mail', 5000)) for (const a of db.all("SELECT id, provider FROM email_accounts WHERE status IN ('ready','error')")) if (due(`mail:${a.id}`, a.provider === 'sandbox' ? 5000 : 60_000)) background(`mail:${a.id}`, () => syncAccount(a.id));
  if (due('integrations', 10_000)) for (const i of db.all("SELECT id, provider FROM integrations WHERE status IN ('ready','error')")) if (due(`int:${i.id}`, i.provider === 'collector' ? 60_000 : 10 * 60_000)) background(`int:${i.id}`, async () => { const sync = SYNC[i.provider]; if (sync) await sync(i.id); });
  if (due('sheets', 10_000)) for (const id of sheetsDue()) background(`sheet:${id}`, () => syncSheet(id));
  if (due('daily', 36e5)) background('daily', housekeeping);
}
function remind() {
  for (const t of db.all("SELECT * FROM tasks WHERE status='open' AND reminded_at IS NULL AND due_at<=?", iso())) {
    db.update('tasks', t.id, { reminded_at: iso(), ...(t.kind === 'reminder' ? { status: 'done', completed_at: iso() } : {}) });
    notify(t.workspace_id, t.kind === 'reminder' ? 'info' : 'warning', t.kind === 'reminder' ? t.title : `Due now: ${t.title}`, t.body ?? undefined, t.contact_id ? `/contacts/${t.contact_id}` : '/tasks', `task:${t.id}`);
  }
}
async function housekeeping() {
  const old = iso(clock.now() - 30 * 864e5);
  db.run("DELETE FROM jobs WHERE status IN ('done','cancelled') AND created_at<?", iso(clock.now() - 7 * 864e5));
  db.run("DELETE FROM workflow_runs WHERE mode='test' AND started_at<?", iso(clock.now() - 7 * 864e5));
  db.run('DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at<?', old);
  db.run('DELETE FROM downtime WHERE ended_at<?', old);
  if (getSetting('autoBackup', true) && getSetting('lastAutoBackup', '') !== iso().slice(0, 10) && db.scalar('SELECT count(*) FROM workspaces')) {
    await createBackup('auto');
    setSetting('lastAutoBackup', iso().slice(0, 10));
    for (const b of listBackups().filter((x) => x.name.endsWith('-auto.zip')).slice(7)) fs.rmSync(backupPath(b.name));
  }
}
export function startEngine() {
  if (loop) return;
  recover();
  Object.assign(engine, { running: true, startedAt: iso(), lastTick: 0 });
  loop = setInterval(() => { try { tick(); } catch (e) { console.error('Engine tick failed', e); } }, 500);
}
/** Stops taking work and waits briefly for what is in progress. */
export async function stopEngine() {
  clearInterval(loop); loop = undefined; engine.running = false;
  for (let i = 0; i < 100 && (running || active.size); i++) await new Promise((r) => setTimeout(r, 50));
  every.clear(); backoff.clear();
}
export function emergencyStop(on: boolean, actor: { type: any; name: string }) { setSetting('emergencyStop', on); audit(null, actor ?? SYSTEM, on ? 'engine.emergency_stop' : 'engine.resumed'); }
