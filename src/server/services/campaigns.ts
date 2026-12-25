import { createHash } from 'node:crypto';
import { db, owned, workspace, audit, bad, conflict, notify, activity, SYSTEM, type Actor } from '../ctx.ts';
import { iso, newId, clock, type Row } from '../db.ts';
import { buildWhere, type ContactQuery } from './contacts.ts';
import { listAccounts, blockReason, contentIssues, queueMessage, hasCapacity, pickNext, stopped } from './email.ts';
import { domainIssue } from './domain.ts';
import { createWorkflow } from './workflows.ts';
import { nextInWindow, validZone } from '../util.ts';

export interface StepInput { subject: string; preheader?: string | null; html: string; mode?: string; delay_hours: number; same_thread?: boolean }
export interface CampaignInput { name?: string; objective?: string; account_id?: string | null; audience?: ContactQuery; schedule?: { startAt?: string | null; recipientZone?: boolean; window?: object | null }; settings?: { stopOnReply?: boolean }; steps?: StepInput[] }

export function getCampaign(ws: string, id: string): Row {
  return { ...owned('campaigns', ws, id, 'Campaign'), steps: db.all('SELECT * FROM campaign_steps WHERE campaign_id=? AND workspace_id=? ORDER BY position', id, ws) };
}
/** Workflows that add people to this campaign while it runs. A published one counts by its live version. */
export function feeders(ws: string, id: string): { id: string; name: string; status: string }[] {
  return db.all('SELECT w.id,w.name,w.status,w.draft,v.spec FROM workflows w LEFT JOIN workflow_versions v ON v.workflow_id=w.id AND v.version=w.version WHERE w.workspace_id=? ORDER BY w.created_at', ws)
    .filter((w) => ((w.status === 'published' ? w.spec : w.draft)?.nodes ?? []).some((n: Row) => n.type === 'action.add_to_campaign' && n.config?.campaignId === id))
    .map((w) => ({ id: w.id, name: w.name, status: w.status }));
}
export interface JoinInput { on: 'form' | 'meta_lead'; formId?: string }
/** Drafts the workflow that adds new enquiries. A person still has to publish it. */
export function createJoin(ws: string, c: Row, join: JoinInput, actor: Actor) {
  return createWorkflow(ws, { specVersion: 1, name: `New enquiries: ${c.name}`.slice(0, 150), description: `Adds new enquiries to the campaign "${c.name}".`, nodes: [
    { id: 'new', type: `trigger.${join.on === 'form' ? 'form_submitted' : 'meta_lead'}`, position: { x: 0, y: 120 }, config: join.on === 'form' && join.formId ? { formId: join.formId } : {} },
    { id: 'join', type: 'action.add_to_campaign', position: { x: 290, y: 120 }, config: { campaignId: c.id } },
  ], edges: [{ source: 'new', sourceHandle: 'out', target: 'join' }] }, actor);
}
export function saveCampaign(ws: string, id: string | null, i: CampaignInput, actor: Actor) {
  return db.tx(() => {
    const now = iso();
    const cur = id ? owned('campaigns', ws, id, 'Campaign') : null;
    if (cur && ['active', 'completed', 'stopped'].includes(cur.status)) throw conflict(cur.status === 'active' ? 'Pause the campaign before editing it.' : 'This campaign has ended. Duplicate it to make changes.');
    if (i.account_id) owned('email_accounts', ws, i.account_id, 'Email account');
    if (i.audience) buildWhere(ws, i.audience);
    const cid = id ?? newId('cmp');
    const v = { name: i.name?.trim() || undefined, objective: i.objective, account_id: i.account_id, audience: i.audience, schedule: i.schedule, settings: i.settings ? { stopOnReply: true, ...i.settings } : undefined, updated_at: now };
    if (cur) {
      // Any edit withdraws an earlier approval.
      db.update('campaigns', cid, { ...v, status: 'draft' });
      db.run('UPDATE campaigns SET approved_hash=NULL WHERE id=?', cid);
      db.run("UPDATE approvals SET status='withdrawn', decided_at=? WHERE subject_id=? AND status='pending'", now, cid);
    } else db.insert('campaigns', { id: cid, workspace_id: ws, ...v, name: v.name ?? 'Untitled campaign', settings: v.settings ?? { stopOnReply: true }, created_by: actor.name, created_at: now });
    if (i.steps) {
      if (i.steps.length > 20) throw bad('A campaign can have at most 20 emails.');
      if (cur && db.scalar("SELECT count(*) FROM messages WHERE campaign_id=? AND kind='campaign'", cid) && i.steps.length < db.scalar('SELECT COALESCE(MAX(step),0) FROM enrollments WHERE campaign_id=?', cid)) throw conflict('Some contacts have already received these emails. Duplicate the campaign to shorten it.');
      const old = db.all('SELECT id FROM campaign_steps WHERE campaign_id=? ORDER BY position', cid);
      i.steps.forEach((s, position) => {
        const row = { position, delay_hours: position === 0 ? 0 : Math.max(0, s.delay_hours), subject: s.subject, preheader: s.preheader ?? null, html: s.html, mode: s.mode ?? 'rich', same_thread: position > 0 && s.same_thread !== false };
        if (old[position]) db.update('campaign_steps', old[position].id, row); else db.insert('campaign_steps', { id: newId('stp'), workspace_id: ws, campaign_id: cid, ...row });
      });
      for (const s of old.slice(i.steps.length)) db.run('DELETE FROM campaign_steps WHERE id=?', s.id);
    }
    audit(ws, actor, cur ? 'campaign.updated' : 'campaign.created', 'campaign', cid);
    return getCampaign(ws, cid);
  });
}
/** Everything a person approves. If any of it changes, the approval no longer applies. */
export function campaignHash(c: Row) {
  return createHash('sha256').update(JSON.stringify([c.account_id, c.audience, c.schedule, c.settings, c.steps.map((s: Row) => [s.subject, s.preheader, s.html, s.delay_hours, s.same_thread])])).digest('hex');
}
export function audienceStats(ws: string, audience: ContactQuery) {
  const empty = !audience || !Object.keys(audience).some((k) => (audience as any)[k]?.length);
  if (empty) return { total: 0, eligible: [] as string[], excluded: {} as Record<string, number>, empty: true };
  const { where, args } = buildWhere(ws, audience);
  const excluded: Record<string, number> = {}, eligible: string[] = [];
  const rows = db.all(`SELECT c.* FROM contacts c WHERE ${where} ORDER BY c.created_at, c.rowid`, ...args);
  for (const c of rows) { const r = blockReason(ws, c, true); if (r) excluded[r] = (excluded[r] ?? 0) + 1; else eligible.push(c.id); }
  return { total: rows.length, eligible, excluded, empty: false };
}
export function preflight(ws: string, id: string) {
  const c = getCampaign(ws, id), w = workspace(ws);
  const issues: { level: 'error' | 'warning'; message: string }[] = [];
  const err = (message: string) => issues.push({ level: 'error', message }), warn = (message: string) => issues.push({ level: 'warning', message });
  const a = c.account_id ? db.get('SELECT * FROM email_accounts WHERE id=?', c.account_id) : null;
  if (!a) err('Choose the email account to send from.');
  else if (a.status !== 'ready') err(`${a.name} is not ready. Test the connection in Integrations.`);
  else if (a.provider === 'sandbox') warn('This is the sandbox account. No real email will be sent.');
  const domain = a && a.status === 'ready' ? domainIssue(a) : null;
  if (domain) issues.push(domain);
  if (a && c.steps.length > 1) {
    const all: Row[] = listAccounts(ws), inbox = (a.reply_to || a.from_email).toLowerCase();
    if (!all.some((x) => x.can_receive && (x.id === a.id ? !a.reply_to || inbox === a.from_email : x.from_email === inbox))) warn(`Leadxone cannot read replies sent to ${inbox}, so follow-ups would also reach people who already answered. Connect that mailbox with its incoming server (IMAP).`);
  }
  if (!w.profile.address?.trim()) err('Add your business postal address in Settings. Marketing email must show it.');
  if (!c.steps.length) err('Add at least one email.');
  c.steps.forEach((s: Row, n: number) => contentIssues(ws, s.subject, s.html).forEach((x) => issues.push({ ...x, message: `Email ${n + 1}: ${x.message}` })));
  const s = audienceStats(ws, c.audience);
  const already = db.scalar('SELECT count(*) FROM enrollments WHERE campaign_id=?', id);
  const joins = feeders(ws, id).filter((x) => x.status !== 'stopped');
  if (!s.eligible.length && !already && joins.length) warn(`Nobody is chosen yet, so the campaign starts empty. People join through the workflow "${joins[0].name}"${joins[0].status === 'published' ? '' : ' once you turn it on'}.`);
  else if (s.empty && !already) err('Choose who receives this campaign.');
  else if (!s.eligible.length && !already) err('Nobody in this audience can be emailed.');
  if (w.compliance.consentMode === 'legitimate_interest') { const n = db.scalar(`SELECT count(*) FROM contacts c WHERE c.consent='unknown' AND c.id IN (SELECT value FROM json_each(?))`, JSON.stringify(s.eligible)); if (n) warn(`${n} of the recipients have no recorded consent. Make sure your law allows you to write to them.`); }
  const perDay = a ? Math.min(a.daily_limit, a.provider === 'sandbox' ? 1e9 : w.limits.workspaceDailyEmails ?? 1e9) : 0;
  const mails = s.eligible.length * c.steps.length;
  // The last person starts after the first emails are spread over the daily limit, then waits through the sequence.
  const waits = c.steps.slice(1).reduce((n: number, x: Row) => n + x.delay_hours, 0) / 24;
  const days = Math.max(1, Math.ceil(mails / (perDay || 1)), Math.ceil(s.eligible.length / (perDay || 1) + waits));
  const from = Math.max(clock.now(), c.schedule.startAt ? Date.parse(c.schedule.startAt) : 0), opens = nextInWindow(from, w.profile.timezone || 'utc', c.schedule.window ?? w.limits.window);
  return { issues, firstAt: opens > clock.now() ? iso(opens) : null, ready: !issues.some((i) => i.level === 'error'), audience: { total: s.total, eligible: s.eligible.length, excluded: s.excluded }, estimate: perDay ? { emails: mails, days, perDay } : null, hash: campaignHash(c), compliance: { requireReviewer: !!w.compliance.requireReviewer, audienceStatement: w.compliance.audienceStatement ?? null } };
}
export function requestApproval(ws: string, id: string, actor: Actor) {
  const c = getCampaign(ws, id);
  if (c.status !== 'draft') throw conflict('Only a draft can be sent for approval.');
  const p = preflight(ws, id);
  db.tx(() => {
    db.run("UPDATE approvals SET status='withdrawn', decided_at=? WHERE subject_id=? AND status='pending'", iso(), id);
    db.insert('approvals', { id: newId('apr'), workspace_id: ws, kind: 'campaign', subject_id: id, summary: `Start "${c.name}" for ${p.audience.eligible} contacts`, detail: { audience: p.audience, issues: p.issues, estimate: p.estimate }, hash: p.hash, requested_by: actor.name, created_at: iso() });
    db.update('campaigns', id, { status: 'pending_approval' });
    notify(ws, 'info', `"${c.name}" is waiting for your approval`, `Requested by ${actor.name}`, '/approvals');
    audit(ws, actor, 'campaign.approval_requested', 'campaign', id);
  });
  return p;
}
/** Human only. `hash` is what the person saw; if the campaign changed since, they must look again. */
export function approveCampaign(ws: string, id: string, hash: string, attest: { reviewer?: string; audienceConfirmed?: boolean }, actor: Actor) {
  if (actor.type !== 'user') throw bad('Campaigns can only be approved by a person.');
  const p = preflight(ws, id);
  if (p.hash !== hash) throw conflict('The campaign changed since you opened it. Review it again.');
  if (!p.ready) throw bad('Fix the problems first.', p.issues);
  if (p.compliance.requireReviewer && (!attest.reviewer?.trim() || !attest.audienceConfirmed)) throw bad('This is a regulated industry: name the person who reviewed the content and confirm the audience.');
  return db.tx(() => {
    const c = getCampaign(ws, id), now = iso();
    if (!['draft', 'pending_approval'].includes(c.status)) throw conflict('This campaign is already running or has ended.');
    const start = c.schedule.startAt && Date.parse(c.schedule.startAt) > clock.now() ? new Date(c.schedule.startAt).toISOString() : now;
    for (const cid of audienceStats(ws, c.audience).eligible) enrol(ws, c, cid, start);
    reschedule(ws, id);
    db.update('campaigns', id, { status: 'active', approved_hash: hash, approved_at: now, started_at: c.started_at ?? start, updated_at: now });
    db.run("UPDATE approvals SET status='approved', decided_at=? WHERE subject_id=? AND status='pending'", now, id);
    audit(ws, actor, 'campaign.approved', 'campaign', id, { hash, recipients: p.audience.eligible, ...attest });
    return getCampaign(ws, id);
  });
}
function enrol(ws: string, c: Row, contactId: string, at: string): boolean {
  return !!db.run("INSERT INTO enrollments VALUES(?,?,?,?,'active',0,?,NULL,?,?) ON CONFLICT DO NOTHING", newId('enr'), ws, c.id, contactId, at, iso(), iso());
}
/** Works out again when each person is due. Sending hours may have put them off under hours that no longer apply. */
export function reschedule(ws: string, campaignId?: string) {
  for (const c of db.all("SELECT * FROM campaigns WHERE workspace_id=? AND status NOT IN ('completed','stopped')", ws)) {
    if (campaignId && c.id !== campaignId) continue;
    const steps = getCampaign(ws, c.id).steps as Row[], start = c.schedule.startAt ? Date.parse(c.schedule.startAt) : 0;
    for (const e of db.all("SELECT e.id,e.step,e.created_at,(SELECT MAX(created_at) FROM messages m WHERE m.enrollment_id=e.id AND m.direction='out') last FROM enrollments e WHERE e.campaign_id=? AND e.status='active'", c.id)) {
      const due = e.step && e.last ? Date.parse(e.last) + (steps[e.step]?.delay_hours ?? 0) * 36e5 : Math.max(Date.parse(e.created_at), start);
      db.run('UPDATE enrollments SET next_at=? WHERE id=?', iso(due), e.id);
    }
  }
}
/** Adds one person to a campaign that a human already approved. */
export function addToCampaign(ws: string, campaignId: string, contactId: string): { ok: boolean; reason?: string } {
  const c = getCampaign(ws, campaignId);
  if (!['active', 'completed'].includes(c.status) || c.approved_hash !== campaignHash(c)) return { ok: false, reason: 'The campaign is not running.' };
  const contact = owned('contacts', ws, contactId, 'Contact');
  const reason = blockReason(ws, contact, true);
  if (reason) return { ok: false, reason };
  if (!enrol(ws, c, contactId, iso())) return { ok: false, reason: 'Already in this campaign.' };
  if (c.status === 'completed') db.update('campaigns', c.id, { status: 'active', completed_at: null });
  activity(ws, contactId, 'campaign', `Added to "${c.name}"`);
  return { ok: true };
}
export function controlCampaign(ws: string, id: string, action: 'pause' | 'resume' | 'stop', actor: Actor) {
  const c = getCampaign(ws, id);
  db.tx(() => {
    if (action === 'pause') { if (c.status !== 'active') throw conflict('The campaign is not running.'); db.update('campaigns', id, { status: 'paused' }); }
    if (action === 'resume') { if (c.status !== 'paused') throw conflict('The campaign is not paused.'); if (c.approved_hash !== campaignHash(c)) throw conflict('Approve the campaign again before it continues.'); db.update('campaigns', id, { status: 'active' }); }
    if (action === 'stop') {
      if (['completed', 'stopped'].includes(c.status)) throw conflict('The campaign has already ended.');
      db.update('campaigns', id, { status: 'stopped', completed_at: iso() });
      db.run("UPDATE enrollments SET status='cancelled', stop_reason='Campaign stopped', next_at=NULL WHERE campaign_id=? AND status='active'", id);
      db.run("UPDATE messages SET status='cancelled', error='Campaign stopped' WHERE campaign_id=? AND status='queued'", id);
    }
    db.update('campaigns', id, { updated_at: iso() });
    audit(ws, actor, `campaign.${action}`, 'campaign', id);
  });
  return getCampaign(ws, id);
}
export function duplicateCampaign(ws: string, id: string, actor: Actor) {
  const c = getCampaign(ws, id);
  return saveCampaign(ws, null, { name: `${c.name} (copy)`, objective: c.objective, account_id: c.account_id, audience: c.audience, schedule: { ...c.schedule, startAt: null }, settings: c.settings, steps: c.steps.map((s: Row) => ({ ...s, same_thread: !!s.same_thread })) as StepInput[] }, actor);
}
export function campaignStats(ws: string, id: string) {
  const m = db.get(`SELECT COALESCE(SUM(status IN ('sent','bounced')),0) sent, COALESCE(SUM(status='bounced'),0) bounced, COALESCE(SUM(status='failed'),0) failed, COALESCE(SUM(status='queued'),0) queued, COALESCE(SUM(status='unknown'),0) unknown,
    COALESCE(SUM(opened_at IS NOT NULL),0) opened, COALESCE(SUM(clicked_at IS NOT NULL),0) clicked, COALESCE(MAX(simulated),0) simulated FROM messages WHERE campaign_id=? AND workspace_id=? AND kind='campaign'`, id, ws)!;
  const e = Object.fromEntries(db.all('SELECT status, count(*) n FROM enrollments WHERE campaign_id=? GROUP BY status', id).map((r) => [r.status, r.n]));
  const contacted = db.scalar("SELECT count(DISTINCT contact_id) FROM messages WHERE campaign_id=? AND kind='campaign' AND status IN ('sent','bounced')", id);
  const replied = db.scalar("SELECT count(DISTINCT contact_id) FROM messages WHERE campaign_id=? AND direction='in' AND COALESCE(classification,'') NOT IN ('out_of_office','bounce')", id);
  const positive = db.scalar("SELECT count(DISTINCT contact_id) FROM messages WHERE campaign_id=? AND direction='in' AND classification IN ('interested','quotation','info_request')", id);
  return { ...m, enrollments: e, enrolled: Object.values(e).reduce((a: number, b: any) => a + b, 0), contacted, replied, positive, unsubscribed: e.unsubscribed ?? 0, simulated: !!m.simulated };
}

/* ---------- dispatch ---------- */
/**
 * Turns at most one due enrolment per account into a message, and only when the account could
 * send it now. Work that piled up while the computer was off therefore leaves at the normal pace.
 */
export function releaseDue(account: Row): boolean {
  if (account.status !== 'ready' || stopped(account.workspace_id) || !hasCapacity(account)) return false;
  if (account.cooldown_until && account.cooldown_until > iso()) return false;
  if (pickNext(account)) return false;
  for (let i = 0; i < 50; i++) {
    const e = db.get("SELECT e.* FROM enrollments e JOIN campaigns c ON c.id=e.campaign_id WHERE c.account_id=? AND c.status='active' AND e.status='active' AND e.next_at<=? ORDER BY e.next_at, e.rowid LIMIT 1", account.id, iso());
    if (!e) return false;
    const c = getCampaign(e.workspace_id, e.campaign_id), w = workspace(e.workspace_id);
    const contact = db.get('SELECT * FROM contacts WHERE id=?', e.contact_id)!;
    const step = c.steps[e.step];
    const done = (status: string, reason: string | null) => db.update('enrollments', e.id, { status, stop_reason: reason, next_at: null, updated_at: iso() });
    if (!step) { done('completed', null); continue; }
    const why = blockReason(e.workspace_id, contact, true);
    if (why) { done('cancelled', why); continue; }
    const zone = (c.schedule.recipientZone && validZone(contact.timezone) && contact.timezone) || w.profile.timezone || 'utc';
    const at = nextInWindow(clock.now(), zone, c.schedule.window ?? w.limits.window);
    if (at > clock.now()) { db.update('enrollments', e.id, { next_at: iso(at), updated_at: iso() }); continue; }
    db.tx(() => {
      const first = step.same_thread ? db.get("SELECT thread_id FROM messages WHERE enrollment_id=? AND status IN ('sent','unknown') ORDER BY created_at LIMIT 1", e.id) : null;
      queueMessage(e.workspace_id, { kind: 'campaign', account, contact, subject: step.subject, html: step.html, preheader: step.preheader, threadId: first?.thread_id, campaignId: c.id, stepId: step.id, enrollmentId: e.id, idempotencyKey: `c:${e.id}:${e.step}` });
      const next = c.steps[e.step + 1];
      db.update('enrollments', e.id, { step: e.step + 1, next_at: iso(clock.now() + (next?.delay_hours ?? 0) * 36e5), updated_at: iso(), status: next ? 'active' : 'completed' });
    });
    return true;
  }
  return false;
}
export function finishCampaigns() {
  for (const c of db.all("SELECT * FROM campaigns c WHERE status='active' AND NOT EXISTS(SELECT 1 FROM enrollments e WHERE e.campaign_id=c.id AND e.status='active') AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.campaign_id=c.id AND m.status IN ('queued','sending'))")) {
    // People can still join, or the campaign is waiting for its first person.
    const joins = feeders(c.workspace_id, c.id);
    if (joins.some((x) => ['published', 'paused'].includes(x.status) || (x.status === 'draft' && !db.get('SELECT 1 FROM enrollments WHERE campaign_id=?', c.id)))) continue;
    db.update('campaigns', c.id, { status: 'completed', completed_at: iso() });
    audit(c.workspace_id, SYSTEM, 'campaign.completed', 'campaign', c.id);
    notify(c.workspace_id, 'success', `"${c.name}" has finished`, undefined, `/campaigns/${c.id}`);
  }
}
