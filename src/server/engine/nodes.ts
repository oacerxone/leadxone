import { db, workspace, activity, notify, owned } from '../ctx.ts';
import { iso, clock, newId, type Row } from '../db.ts';
import { fill, toCsv, nextInWindow, validZone, normEmail, stripQuoted, escapeHtml } from '../util.ts';
import { matches, tagsOf, upsertContact, updateContact, setTags, changeScore, setLifecycle, inList, exportTable, contactName } from '../services/contacts.ts';
import { createTask, createDeal, moveDeal } from '../services/crm.ts';
import { queueMessage, templateData, blockReason } from '../services/email.ts';
import { addToCampaign } from '../services/campaigns.ts';
import { saveAdDraft } from '../services/ads.ts';
import { createWorkflow } from '../services/workflows.ts';
import { reclassify } from '../services/inbox.ts';
import { runAi, type AiKind } from '../services/ai.ts';
import { safeRequest } from './http.ts';
import { dayIn, lastDays, saveFile, saveReport } from '../services/report.ts';
import { xlsx } from '../office.ts';
import type { Condition, WorkflowSpec } from '../../shared/workflow.ts';

/** Thrown for problems that trying again will not fix. */
export class StepError extends Error {}
export class RetryAfter extends Error { constructor(m: string, public seconds?: number) { super(m); } }
export interface StepCtx {
  ws: string; run: Row; node: WorkflowSpec['nodes'][number]; step: Row; contact: Row | null; test: boolean; config: Row;
  /** True when an earlier attempt of this step died part-way. */
  interrupted: boolean; testReply: boolean;
  data: Row; t(key: string): string; key: string; actor: { type: 'system'; name: string };
}
export interface StepResult {
  handle?: string; output?: Row; end?: boolean; wait?: { kind: string; key?: string; until: number };
  /** Database work, run in the same transaction that marks the step complete: it happens exactly once. */
  commit?: () => Partial<StepResult> | void;
}
type Executor = (x: StepCtx) => StepResult | Promise<StepResult>;

const UNIT: Record<string, number> = { minutes: 6e4, hours: 36e5, days: 864e5 };
const need = (x: StepCtx): Row => { if (!x.contact) throw new StepError('This step needs a contact, and the run has none.'); return x.contact; };
const check = (x: StepCtx) => { const tags = x.contact ? tagsOf(x.contact.id) : []; const cs = (x.config.conditions ?? []) as Condition[]; const f = (c: Condition) => matches(c, x.data, tags); return x.config.match === 'any' ? cs.some(f) : cs.every(f); };
export function contextData(ws: string, run: Row, contact: Row | null, account: Row | null = null): Row {
  return templateData(ws, contact, account, { trigger: run.trigger, nodes: run.context?.nodes ?? {} });
}
const usesAiOutput = (x: StepCtx, text: string) => { const ai = new Set((x.run.spec as WorkflowSpec).nodes.filter((n) => n.type.startsWith('ai.')).map((n) => n.id)); return [...text.matchAll(/\{\{\s*nodes\.([\w-]+)/g)].some((m) => ai.has(m[1])); };

function email(followup: boolean): Executor {
  return (x) => {
    const c = need(x), account = owned('email_accounts', x.ws, x.config.accountId, 'Email account');
    const subject = String(x.config.subject ?? ''), html = String(x.config.html ?? '');
    const ai = usesAiOutput(x, subject + html);
    // An AI-written body arrives as HTML from our own node; everything else is escaped as usual.
    const body = html.replace(/\{\{\s*nodes\.([\w-]+)\.html\s*\}\}/g, (m, id) => { const v = x.run.context.nodes?.[id]?.html; return typeof v === 'string' ? v.replace(/\{\{/g, '{ {') : m; });
    const why = blockReason(x.ws, c, true) ?? (followup && repliedSince(x) ? 'Already replied' : null);
    if (x.test) return { handle: why ? 'blocked' : 'out', output: { simulated: true, to: c.email, subject: fill(subject, contextData(x.ws, x.run, c, account)), ...(why ? { blocked: why } : {}) } };
    if (why) return { handle: 'blocked', output: { blocked: why } };
    const auto = x.run.spec.settings.aiAutoSend;
    const hold = !!x.config.requireReview || (ai && !(auto.enabled && db.scalar("SELECT count(*) FROM messages m JOIN workflow_runs r ON r.id=m.run_id WHERE r.workflow_id=? AND m.ai_generated=1 AND m.created_at>? AND m.status<>'cancelled'", x.run.workflow_id, iso(clock.now() - 864e5)) < auto.maxPerDay));
    const thread = followup ? db.get("SELECT t.id FROM threads t WHERE t.contact_id=? AND t.account_id=? ORDER BY t.last_message_at DESC LIMIT 1", c.id, account.id)?.id : null;
    if (followup && !thread) return { handle: 'blocked', output: { blocked: 'There is no earlier conversation to follow up.' } };
    return { handle: 'out', commit: () => { const m = queueMessage(x.ws, { kind: 'workflow', account, contact: c, subject, html: body, extra: { trigger: x.run.trigger, nodes: x.run.context.nodes }, threadId: thread, runId: x.run.id, idempotencyKey: `w:${x.run.id}:${x.node.id}`, aiGenerated: ai, hold }); return { output: { messageId: m.id, status: hold ? 'waiting for approval' : 'queued' } }; } };
  };
}
const REPLY = "direction='in' AND COALESCE(classification,'') NOT IN ('out_of_office','bounce')";
const repliedSince = (x: StepCtx) => db.get(`SELECT * FROM messages WHERE contact_id=? AND ${REPLY} AND sent_at>=? AND id<>? ORDER BY sent_at DESC LIMIT 1`, x.contact!.id, x.run.started_at, x.run.trigger.messageId ?? '');

/** Runs an AI step, or parks it until an agent has answered. */
function ai(kind: AiKind, input: (x: StepCtx) => Row, done: (x: StepCtx, r: Row) => StepResult): Executor {
  return async (x) => {
    if (x.test) return { output: { simulated: true, note: 'AI steps are not run in a test.' }, handle: undefined };
    const r = await runAi(x.ws, kind, input(x), { stepId: x.step.id });
    if (r.pending && x.step.resume_at && Date.parse(x.step.resume_at) <= clock.now()) throw new StepError('No agent answered this AI task within 7 days.');
    if (r.pending) return { wait: { kind: 'ai', key: r.taskId, until: x.step.resume_at ? Date.parse(x.step.resume_at) : clock.now() + 7 * 864e5 } };
    return done(x, r.result!);
  };
}
const convo = (c: Row) => db.all("SELECT direction, subject, text, created_at FROM messages WHERE contact_id=? AND status IN ('sent','received') ORDER BY created_at DESC LIMIT 12", c.id).reverse().map((m) => ({ from: m.direction === 'in' ? 'contact' : 'us', at: m.created_at, subject: m.subject, text: stripQuoted(m.text ?? '').slice(0, 3000) }));
const lead = (c: Row) => ({ name: contactName(c), company: c.company, title: c.title, location: c.location, industry: c.industry, interest: c.service_interest, status: c.lifecycle, score: c.score, details: c.custom });

const passthrough: Executor = () => ({});
export const executors: Record<string, Executor> = {
  ...Object.fromEntries(['manual', 'schedule', 'csv_import', 'contact_created', 'email_reply', 'form_submitted', 'meta_lead', 'webhook', 'stage_changed', 'score_reached'].map((t) => [`trigger.${t}`, passthrough])),

  'action.send_email': email(false),
  'action.send_followup': email(true),
  'action.upsert_contact': (x) => {
    const raw = x.t('email'), fields: Row = { custom: {} };
    for (const [k, v] of Object.entries(x.config.fields ?? {})) { const val = typeof v === 'string' ? fill(v, x.data) : v; if (k.startsWith('custom.')) fields.custom[k.slice(7)] = val; else fields[k] = val; }
    if (raw && !normEmail(raw)) throw new StepError(`"${raw.slice(0, 80)}" is not a valid email address.`);
    if (!raw) need(x);
    if (x.test) return { output: { simulated: true, fields } };
    return { commit: () => {
      if (!raw) { updateContact(x.ws, x.contact!.id, fields, x.actor); return { output: { contactId: x.contact!.id, created: false } }; }
      const r = upsertContact(x.ws, { ...fields, email: raw }, { source: x.run.trigger.webhookId ? 'webhook' : 'workflow', sourceDetail: { workflow: x.run.spec.name }, mode: 'overwrite' });
      db.run('UPDATE workflow_runs SET contact_id=? WHERE id=?', r.contact.id, x.run.id);
      return { output: { contactId: r.contact.id, created: r.created } };
    } };
  },
  'action.add_to_campaign': (x) => { const c = need(x); return x.test ? { output: { simulated: true } } : { commit: () => { const r = addToCampaign(x.ws, x.config.campaignId, c.id); return { handle: r.ok ? 'out' : 'blocked', output: r }; } }; },
  'action.tags': (x) => { const c = need(x); return x.test ? { output: { simulated: true } } : { commit: () => setTags(x.ws, c.id, x.config.add ?? [], x.config.remove ?? [], x.actor) }; },
  'action.move_stage': (x) => {
    const c = need(x);
    if (x.test) return { output: { simulated: true } };
    return { commit: () => {
      const open = db.get("SELECT id FROM deals WHERE contact_id=? AND workspace_id=? AND status='open' ORDER BY updated_at DESC LIMIT 1", c.id, x.ws);
      const d = open ? moveDeal(x.ws, open.id, x.config.stageId, x.actor) : createDeal(x.ws, { contactId: c.id, stageId: x.config.stageId, title: x.t('title').trim() || contactName(c), value: x.config.value }, x.actor);
      return { output: { dealId: d.id } };
    } };
  },
  'action.score': (x) => { const c = need(x); return x.test ? { output: { simulated: true } } : { commit: () => ({ output: { score: changeScore(x.ws, c.id, x.config.mode === 'set' ? x.config.amount - c.score : x.config.amount, x.run.spec.name, x.actor) } }) }; },
  'action.lifecycle': (x) => { const c = need(x); return x.test ? { output: { simulated: true } } : { commit: () => setLifecycle(x.ws, c.id, x.config.lifecycle, x.actor) }; },
  'action.create_task': (x) => x.test ? { output: { simulated: true, title: x.t('title') } } : { commit: () => ({ output: { taskId: createTask(x.ws, { title: x.t('title'), body: x.t('body'), contactId: x.contact?.id, owner: x.t('owner') || x.contact?.owner, due_at: iso(clock.now() + (x.config.dueInHours ?? 24) * 36e5), dedupeKey: x.key }, x.actor).id } }) },
  'action.reminder': (x) => x.test ? { output: { simulated: true, title: x.t('title') } } : { commit: () => { createTask(x.ws, { title: x.t('title'), contactId: x.contact?.id, kind: 'reminder', due_at: iso(clock.now() + x.config.inHours * 36e5), dedupeKey: x.key }, x.actor); } },
  'action.notify': (x) => x.test ? { output: { simulated: true, title: x.t('title') } } : { commit: () => notify(x.ws, 'info', x.t('title'), x.t('body'), x.contact ? `/contacts/${x.contact.id}` : undefined, x.key) },
  'action.meta_draft': (x) => x.test ? { output: { simulated: true } } : { commit: () => ({ output: { adCampaignId: saveAdDraft(x.ws, null, { name: x.t('name'), objective: x.config.objective ?? 'OUTCOME_LEADS', dailyBudget: x.config.dailyBudget, creative: { primaryText: x.t('primaryText'), headline: x.t('headline') } }, x.actor).id } }) },
  'action.http': async (x) => {
    const url = x.t('url'), method = x.config.method ?? 'POST';
    if (x.test) return { output: { simulated: true, method, url } };
    if (x.interrupted && method !== 'GET') throw new StepError('The computer stopped during this request, so it may already have been received. It was not repeated.');
    let body = method === 'GET' ? undefined : x.config.body ? fill(x.config.body, jsonSafe(x.data)) : undefined;
    if (body) { try { body = JSON.stringify(JSON.parse(body)); } catch { throw new StepError('The body is not valid JSON after filling in the variables.'); } }
    const r = await safeRequest({ url, method, body, headers: { ...(x.config.headers ?? {}), 'idempotency-key': x.key }, approvedHosts: workspace(x.ws).settings.approvedHosts ?? [], timeoutMs: 30_000 }).catch((e) => { throw method === 'GET' ? e : new StepError(e.message); });
    if (r.status === 429 || (r.status >= 500 && method === 'GET')) throw new RetryAfter(`The address answered ${r.status}.`, r.retryAfter);
    if (r.status >= 300) throw new StepError(`The address answered ${r.status}.`);
    return { output: { status: r.status, body: r.body } };
  },
  'action.export': (x) => {
    const t = exportTable(x.ws, { listId: x.config.listId }), excel = x.config.format === 'xlsx';
    if (x.test) return { output: { simulated: true, rows: t.rows.length } };
    const f = saveFile(x.ws, `Contacts ${dayIn(x.ws, clock.now())}.${excel ? 'xlsx' : 'csv'}`, excel ? xlsx([{ name: 'Contacts', columns: t.columns, rows: t.rows }]) : '\ufeff' + toCsv(t.columns, t.rows));
    return { output: { file: f.file, rows: t.rows.length } };
  },
  'action.report': (x) => {
    const days = Number(x.config.days) || 7, format = x.config.format === 'xlsx' ? 'xlsx' : 'docx';
    if (x.test) return { output: { simulated: true, format, days } };
    const f = saveReport(x.ws, { format, ...lastDays(days) }, x.actor);
    notify(x.ws, 'success', 'A new report is ready', f.name, '/files', `report:${x.key}`);
    return { output: { file: f.file, name: f.name } };
  },

  'logic.if': (x) => ({ handle: check(x) ? 'yes' : 'no' }),
  'logic.switch': (x) => { const v = x.t('value').trim().toLowerCase(); const hit = (x.config.cases as string[]).find((c) => c.toLowerCase() === v); return { handle: hit ? `case:${hit}` : 'default', output: { value: v } }; },
  'logic.filter': (x) => (check(x) ? {} : { handle: 'none', output: { passed: false } }),
  'logic.delay': (x) => {
    if (x.test) return { output: { simulated: true, waited: `${x.config.amount} ${x.config.unit}` } };
    if (x.step.resume_at) return Date.parse(x.step.resume_at) <= clock.now() ? {} : { wait: { kind: 'delay', until: Date.parse(x.step.resume_at) } };
    const until = clock.now() + x.config.amount * (UNIT[x.config.unit] ?? UNIT.days);
    return until <= clock.now() ? {} : { wait: { kind: 'delay', until } };
  },
  'logic.business_hours': (x) => {
    if (x.test) return { output: { simulated: true } };
    const wz = workspace(x.ws).profile.timezone ?? 'utc', zone = x.config.zone !== 'workspace' && validZone(x.contact?.timezone) ? x.contact!.timezone : wz;
    const until = nextInWindow(clock.now(), zone, { days: x.config.days ?? [1, 2, 3, 4, 5], start: x.config.start ?? '09:00', end: x.config.end ?? '18:00' });
    return until > clock.now() ? { wait: { kind: 'hours', until } } : {};
  },
  'logic.branch': passthrough,
  'logic.segment': (x) => ({ handle: inList(x.ws, x.config.listId, need(x).id) ? 'yes' : 'no' }),
  'logic.wait_reply': (x) => {
    const c = need(x);
    if (x.test) return { handle: x.testReply ? 'replied' : 'timeout', output: { simulated: true } };
    const m = repliedSince(x);
    if (m) return { handle: 'replied', output: { messageId: m.id, text: stripQuoted(m.text ?? '').slice(0, 5000), classification: m.classification } };
    const until = x.step.resume_at ? Date.parse(x.step.resume_at) : clock.now() + x.config.amount * (UNIT[x.config.unit] ?? UNIT.days);
    return until <= clock.now() ? { handle: 'timeout' } : { wait: { kind: 'reply', key: c.id, until } };
  },
  'logic.duplicate': (x) => {
    const c = need(x);
    const d = db.get("SELECT id FROM contacts WHERE workspace_id=? AND id<>? AND ((phone IS NOT NULL AND phone=?) OR (first_name IS NOT NULL AND company IS NOT NULL AND first_name=? COLLATE NOCASE AND COALESCE(last_name,'')=? COLLATE NOCASE AND company=? COLLATE NOCASE)) LIMIT 1", x.ws, c.id, c.phone, c.first_name, c.last_name ?? '', c.company);
    return { handle: d ? 'duplicate' : 'unique', output: { duplicateId: d?.id ?? null } };
  },
  'logic.stop': (x) => ({ end: true, output: { reason: x.config.reason ?? null } }),

  'ai.email': ai('email', (x) => ({ instructions: x.t('instructions'), lead: lead(need(x)), conversation: convo(x.contact!), business: x.data.business }), (_, r) => ({ output: { subject: r.subject, html: r.body.split(/\n{2,}/).map((p: string) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('') } })),
  'ai.classify': ai('classify', (x) => ({ conversation: convo(need(x)) }), (x, r) => {
    const t = db.get('SELECT id FROM threads WHERE contact_id=? AND has_inbound=1 ORDER BY last_message_at DESC LIMIT 1', x.contact!.id);
    return { handle: ['interested', 'info_request', 'quotation'].includes(r.classification) ? 'positive' : ['not_interested', 'unsubscribe'].includes(r.classification) ? 'negative' : 'other', output: r, commit: () => { if (t) reclassify(x.ws, t.id, r.classification, 'AI', x.actor); } };
  }),
  'ai.summarize': ai('summarize', (x) => ({ lead: lead(need(x)), conversation: convo(x.contact!) }), (x, r) => ({ output: r, commit: () => { db.insert('notes', { id: newId('note'), workspace_id: x.ws, contact_id: x.contact!.id, body: `Summary: ${r.summary}`, actor: 'AI', created_at: iso() }); } })),
  'ai.qualify': ai('qualify', (x) => ({ criteria: x.config.criteria || workspace(x.ws).settings.qualification, lead: lead(need(x)), conversation: convo(x.contact!) }), (x, r) => ({ handle: r.qualified ? 'qualified' : 'not_qualified', output: r, commit: () => activity(x.ws, x.contact!.id, 'ai', r.qualified ? 'AI considers this lead qualified' : 'AI considers this lead not yet qualified', { reason: r.reason }) })),
  'ai.content': ai('content', (x) => ({ brief: x.t('brief'), business: x.data.business }), (_, r) => ({ output: r })),
  'ai.next_action': ai('next_action', (x) => ({ lead: lead(need(x)), conversation: convo(x.contact!) }), (x, r) => ({ output: r, commit: () => { createTask(x.ws, { title: r.action, body: r.reason, contactId: x.contact!.id, due_at: iso(clock.now() + 864e5), dedupeKey: x.key }, { type: 'system', name: 'AI' }); } })),
  'ai.workflow': ai('workflow', (x) => ({ description: x.t('description') }), (x, r) => ({ commit: () => ({ output: { workflowId: createWorkflow(x.ws, r.workflow, { type: 'system', name: 'AI' }).id } }) })),
};
/** Values inserted into a JSON body must not be able to break out of their string. */
function jsonSafe(o: any): any {
  if (typeof o === 'string') return JSON.stringify(o).slice(1, -1);
  if (Array.isArray(o)) return o.map(jsonSafe);
  if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, jsonSafe(v)]));
  return o;
}
