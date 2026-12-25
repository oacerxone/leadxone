import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { db, owned, bad, vault, audit } from '../ctx.ts';
import { iso, newId, type Row } from '../db.ts';
import { id, route } from '../http.ts';
import { audience } from './crm.ts';
import * as E from '../services/email.ts';
import * as D from '../services/domain.ts';
import { buildSequence, sequenceByKey } from '../../shared/sequences.ts';
import * as K from '../services/campaigns.ts';
import * as I from '../services/inbox.ts';
import { OAUTH, oauthRedirect, exchangeToken } from '../providers/email.ts';
import { CLASSIFICATIONS, SAMPLE_CONTACT } from '../../shared/constants.ts';
import { runAi } from '../services/ai.ts';
import { escapeHtml, stripQuoted } from '../util.ts';

const states = new Map<string, { ws: string; account: string; provider: 'gmail' | 'microsoft'; verifier: string; at: number }>();
export async function finishMailLogin(state: string, code: string) {
  const s = states.get(state);
  states.delete(state);
  if (!s || Date.now() - s.at > 10 * 60_000) throw bad('This sign-in has expired. Start again from Integrations.');
  const a = owned('email_accounts', s.ws, s.account, 'Email account'), old = vault.get(s.ws, a.secret_id);
  const t = await exchangeToken(s.provider, { grant_type: 'authorization_code', code, client_id: a.config.clientId, client_secret: old.client_secret, redirect_uri: oauthRedirect(), code_verifier: s.verifier });
  const sid = vault.put(s.ws, { ...old, access_token: t.access_token, refresh_token: t.refresh_token ?? old.refresh_token, expires_at: Date.now() + t.expires_in * 1000 }, a.secret_id);
  db.update('email_accounts', a.id, { secret_id: sid, status: 'untested' });
  return E.testAccount(s.ws, a.id);
}
const step = z.object({ subject: z.string().max(500), preheader: z.string().max(300).nullish(), html: z.string().max(500_000), mode: z.enum(['rich', 'html']).optional(), delay_hours: z.number().min(0).max(8760), same_thread: z.boolean().optional() });
const win = z.object({ days: z.array(z.number().int().min(1).max(7)).min(1), start: z.string().regex(/^\d\d:\d\d$/), end: z.string().regex(/^\d\d:\d\d$/) }).refine((w) => w.start < w.end, 'The sending window must end after it starts.');
const campaign = z.object({ name: z.string().trim().min(1).max(150), objective: z.string().max(1000), account_id: id.nullable(), audience, schedule: z.object({ startAt: z.iso.datetime({ offset: true }).nullish(), recipientZone: z.boolean().optional(), window: win.nullish() }), settings: z.object({ stopOnReply: z.boolean().optional() }), steps: z.array(step).max(20) }).partial();
const preview = z.object({ subject: z.string().max(500).default(''), html: z.string().max(500_000).default(''), preheader: z.string().max(300).nullish(), contactId: id.nullish(), accountId: id.nullish(), commercial: z.boolean().default(true) });

export function emailRoutes() {
  route('GET', '/w/:ws/email-accounts', { scope: 'read' }, ({ ws }) => E.listAccounts(ws));
  const account = z.object({ provider: z.string(), name: z.string().trim().min(1).max(100), from_name: z.string().max(100).optional(), from_email: z.string().max(254), reply_to: z.string().max(254).optional(), daily_limit: z.number().int().min(1).max(100_000).optional(), min_gap_seconds: z.number().int().min(1).max(86400).optional(),
    config: z.object({ smtpHost: z.string().max(253), smtpPort: z.number().int(), smtpSecurity: z.enum(['tls', 'starttls', 'none']), imapHost: z.string().max(253), imapPort: z.number().int(), imapSecurity: z.enum(['tls', 'starttls', 'none']), username: z.string().max(254), imapUsername: z.string().max(254), clientId: z.string().max(300), stream: z.string().max(60), host: z.string().max(30), captureNew: z.boolean() }).partial().optional(),
    secrets: z.object({ password: z.string().max(1000), imapPassword: z.string().max(1000), client_secret: z.string().max(1000), apiKey: z.string().max(1000) }).partial().optional() });
  route('POST', '/w/:ws/email-accounts', { scope: 'human', body: account }, ({ ws, body, actor }) => E.saveAccount(ws, null, body, actor));
  route('PUT', '/w/:ws/email-accounts/:id', { scope: 'human', body: account }, ({ ws, p, body, actor }) => E.saveAccount(ws, p.id, body, actor));
  route('POST', '/w/:ws/email-accounts/:id/test', { scope: 'human' }, ({ ws, p }) => E.testAccount(ws, p.id));
  route('POST', '/w/:ws/email-detect', { scope: 'human', body: z.object({ email: z.string().max(254) }) }, ({ body }) => D.detectHost(body.email));
  route('POST', '/w/:ws/email-accounts/:id/domain', { scope: 'execute', body: z.object({ selector: z.string().regex(/^[a-zA-Z0-9._-]{0,100}$/, 'may contain letters, digits, dots and hyphens').optional() }) }, ({ ws, p, body, actor }) => D.checkDomain(ws, p.id, body, actor));
  route('DELETE', '/w/:ws/email-accounts/:id', { scope: 'human' }, ({ ws, p, actor }) => E.removeAccount(ws, p.id, actor));
  route('POST', '/w/:ws/email-accounts/:id/sync', { scope: 'execute' }, async ({ ws, p }) => { owned('email_accounts', ws, p.id, 'Email account'); return { received: await I.syncAccount(p.id) }; });
  route('POST', '/w/:ws/email-accounts/:id/oauth', { scope: 'human' }, ({ ws, p }) => {
    const a = owned('email_accounts', ws, p.id, 'Email account');
    if (a.provider !== 'gmail' && a.provider !== 'microsoft') throw bad('This provider does not use a browser sign-in.');
    if (!a.config.clientId) throw bad('Enter the client id first.');
    for (const [k, v] of states) if (Date.now() - v.at > 10 * 60_000) states.delete(k);
    const o = OAUTH[a.provider as 'gmail'], state = `mail.${randomBytes(24).toString('hex')}`, verifier = randomBytes(48).toString('base64url');
    states.set(state, { ws, account: a.id, provider: a.provider, verifier, at: Date.now() });
    const u = new URL(o.auth);
    u.search = new URLSearchParams({ client_id: a.config.clientId, redirect_uri: oauthRedirect(), response_type: 'code', scope: o.scope, state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', login_hint: a.from_email, ...o.extra }).toString();
    return { url: u.href };
  });

  const tpl = z.object({ name: z.string().trim().min(1).max(100), subject: z.string().max(500).default(''), preheader: z.string().max(300).nullish(), html: z.string().max(500_000).default(''), mode: z.enum(['rich', 'html']).default('rich') });
  route('GET', '/w/:ws/email-templates', { scope: 'read' }, ({ ws }) => db.all('SELECT * FROM email_templates WHERE workspace_id=? ORDER BY updated_at DESC', ws));
  route('POST', '/w/:ws/email-templates', { scope: 'draft', body: tpl }, ({ ws, body }) => { const tid = newId('etp'); db.insert('email_templates', { id: tid, workspace_id: ws, ...body, created_at: iso(), updated_at: iso() }); return owned('email_templates', ws, tid, 'Template'); });
  route('PUT', '/w/:ws/email-templates/:id', { scope: 'draft', body: tpl }, ({ ws, p, body }) => { owned('email_templates', ws, p.id, 'Template'); db.update('email_templates', p.id, { ...body, updated_at: iso() }); return owned('email_templates', ws, p.id, 'Template'); });
  route('DELETE', '/w/:ws/email-templates/:id', { scope: 'human' }, ({ ws, p }) => { owned('email_templates', ws, p.id, 'Template'); db.run('DELETE FROM email_templates WHERE id=?', p.id); });
  route('POST', '/w/:ws/email-preview', { scope: 'read', body: preview }, ({ ws, body, actor }) => {
    const contact = body.contactId && (actor.type === 'user' || actor.scopes?.includes('leads')) ? owned('contacts', ws, body.contactId, 'Contact') : SAMPLE_CONTACT;
    const acc = body.accountId ? owned('email_accounts', ws, body.accountId, 'Email account') : db.get('SELECT * FROM email_accounts WHERE workspace_id=? ORDER BY created_at LIMIT 1', ws) ?? null;
    const { subject, html, text } = E.renderEmail(ws, { ...body, contact, account: acc, preview: true });
    return { subject, html, text, issues: E.contentIssues(ws, body.subject, body.html) };
  });
  route('POST', '/w/:ws/email-test', { scope: 'human', body: preview.extend({ to: z.email(), accountId: id }) }, ({ ws, body }) => {
    const acc = owned('email_accounts', ws, body.accountId, 'Email account');
    const contact = body.contactId ? owned('contacts', ws, body.contactId, 'Contact') : SAMPLE_CONTACT;
    // Rendered with the sample first, so the test shows what a recipient sees but belongs to nobody's history.
    const m = E.queueMessage(ws, { kind: 'test', account: acc, contact: null, to: body.to, subject: `[Test] ${body.subject}`, html: body.html, preheader: body.preheader, extra: { contact }, idempotencyKey: `t:${newId('x')}` });
    return { id: m.id, sandbox: acc.provider === 'sandbox' };
  });

  route('GET', '/w/:ws/email-test/:id', { scope: 'human' }, ({ ws, p }) => { const m = db.get("SELECT status,error FROM messages WHERE id=? AND workspace_id=? AND kind='test'", p.id, ws); if (!m) throw bad('That test email no longer exists.'); return m; });

  const fromSequence = z.object({ sequence: z.string().max(40), answers: z.record(z.string().max(40), z.string().max(1000)).default({}), name: z.string().trim().max(150).optional(), account_id: id.nullish(), audience: audience.optional(), join: z.object({ on: z.enum(['form', 'meta_lead']), formId: id.optional() }).nullish() });
  route('POST', '/w/:ws/campaigns/from-sequence', { scope: 'draft', body: fromSequence }, ({ ws, body, actor }) => {
    const s = sequenceByKey(body.sequence);
    if (!s) throw bad('There is no ready-made sequence with that name.');
    const { steps, missing } = buildSequence(s, body.answers);
    if (missing.length) throw bad(`Fill in: ${missing.join(', ')}.`);
    if (body.join?.formId) owned('forms', ws, body.join.formId, 'Form');
    return db.tx(() => {
      const c = K.saveCampaign(ws, null, { name: body.name || s.name, objective: s.goal, account_id: body.account_id ?? null, audience: body.audience ?? {}, steps } as any, actor);
      if (body.join) K.createJoin(ws, c, body.join, actor);
      return { ...c, feeders: K.feeders(ws, c.id) };
    });
  });
  route('GET', '/w/:ws/campaigns', { scope: 'read' }, ({ ws }) => db.all('SELECT * FROM campaigns WHERE workspace_id=? ORDER BY updated_at DESC', ws).map((c) => ({ ...c, stats: K.campaignStats(ws, c.id), steps: db.scalar('SELECT count(*) FROM campaign_steps WHERE campaign_id=?', c.id) })));
  route('POST', '/w/:ws/campaigns', { scope: 'draft', body: campaign }, ({ ws, body, actor }) => K.saveCampaign(ws, null, body as any, actor));
  route('GET', '/w/:ws/campaigns/:id', { scope: 'read' }, ({ ws, p }) => ({ ...K.getCampaign(ws, p.id), stats: K.campaignStats(ws, p.id), feeders: K.feeders(ws, p.id) }));
  route('PUT', '/w/:ws/campaigns/:id', { scope: 'draft', body: campaign }, ({ ws, p, body, actor }) => {
    // An agent must not silently undo a person's approval or interfere with mail that is going out.
    if (actor.type !== 'user' && !['draft', 'pending_approval'].includes(owned('campaigns', ws, p.id, 'Campaign').status)) throw bad('Only drafts can be changed with an access key.');
    return K.saveCampaign(ws, p.id, body as any, actor);
  });
  route('GET', '/w/:ws/campaigns/:id/preflight', { scope: 'read' }, ({ ws, p }) => K.preflight(ws, p.id));
  route('POST', '/w/:ws/campaigns/:id/request-approval', { scope: 'execute' }, ({ ws, p, actor }) => K.requestApproval(ws, p.id, actor));
  route('POST', '/w/:ws/campaigns/:id/approve', { scope: 'human', passcode: true, body: z.object({ hash: z.string(), reviewer: z.string().max(100).optional(), audienceConfirmed: z.boolean().optional() }) }, ({ ws, p, body, actor }) => K.approveCampaign(ws, p.id, body.hash, body, actor));
  route('POST', '/w/:ws/campaigns/:id/pause', { scope: 'execute' }, ({ ws, p, actor }) => K.controlCampaign(ws, p.id, 'pause', actor));
  route('POST', '/w/:ws/campaigns/:id/resume', { scope: 'human' }, ({ ws, p, actor }) => K.controlCampaign(ws, p.id, 'resume', actor));
  route('POST', '/w/:ws/campaigns/:id/stop', { scope: 'human' }, ({ ws, p, actor }) => K.controlCampaign(ws, p.id, 'stop', actor));
  route('POST', '/w/:ws/campaigns/:id/duplicate', { scope: 'draft' }, ({ ws, p, actor }) => K.duplicateCampaign(ws, p.id, actor));
  route('DELETE', '/w/:ws/campaigns/:id', { scope: 'human' }, ({ ws, p, actor }) => { const c = owned('campaigns', ws, p.id, 'Campaign'); if (['active', 'paused'].includes(c.status)) throw bad('Stop the campaign first.'); db.run('DELETE FROM campaigns WHERE id=?', p.id); audit(ws, actor, 'campaign.deleted', 'campaign', p.id, { name: c.name }); });
  route('GET', '/w/:ws/campaigns/:id/people', { scope: 'leads', query: z.object({ status: z.string().optional(), offset: z.coerce.number().default(0) }) }, ({ ws, p, q }) => { owned('campaigns', ws, p.id, 'Campaign'); return db.all('SELECT e.*, c.first_name,c.last_name,c.email,c.company FROM enrollments e JOIN contacts c ON c.id=e.contact_id WHERE e.campaign_id=? AND (? IS NULL OR e.status=?) ORDER BY e.updated_at DESC LIMIT 100 OFFSET ?', p.id, q.status, q.status, q.offset); });
  route('POST', '/w/:ws/audience', { scope: 'read', body: audience }, ({ ws, body }) => { const { eligible, ...s } = K.audienceStats(ws, body); return { ...s, eligible: eligible.length }; });

  route('GET', '/w/:ws/threads', { scope: 'leads', query: z.object({ filter: z.string().optional(), q: z.string().max(200).optional(), accountId: z.string().optional(), classification: z.string().optional(), limit: z.coerce.number().optional(), offset: z.coerce.number().optional() }) }, ({ ws, q }) => I.listThreads(ws, q));
  route('GET', '/w/:ws/threads/:id', { scope: 'leads' }, ({ ws, p }) => I.getThread(ws, p.id));
  route('POST', '/w/:ws/threads/:id/read', { scope: 'human', body: z.object({ unread: z.boolean().default(false) }) }, ({ ws, p, body }) => I.markRead(ws, p.id, body.unread));
  route('POST', '/w/:ws/threads/:id/archive', { scope: 'human', body: z.object({ archived: z.boolean() }) }, ({ ws, p, body }) => { owned('threads', ws, p.id, 'Conversation'); db.update('threads', p.id, { status: body.archived ? 'archived' : 'open', unread: 0 }); });
  route('POST', '/w/:ws/threads/:id/classify', { scope: 'execute', body: z.object({ classification: z.enum(CLASSIFICATIONS) }) }, ({ ws, p, body, actor }) => I.reclassify(ws, p.id, body.classification, actor.name, actor));
  // From a person this queues the email. From an agent it becomes a draft that waits for approval.
  route('POST', '/w/:ws/threads/:id/reply', { scope: 'draft', body: z.object({ html: z.string().min(1).max(200_000), key: z.string().min(8).max(80) }) }, ({ ws, p, body, actor }) => { const m = I.replyToThread(ws, p.id, body.html, body.key, actor); return { id: m.id, status: m.status }; });
  route('POST', '/w/:ws/threads/:id/ai', { scope: 'human', body: z.object({ kind: z.enum(['reply', 'summarize', 'classify', 'next_action']), instructions: z.string().max(2000).optional() }) }, async ({ ws, p, body, actor }) => {
    const t = I.getThread(ws, p.id), w = db.get('SELECT name,profile FROM workspaces WHERE id=?', ws)!;
    const r = await runAi(ws, body.kind, { business: { name: w.name, description: w.profile.description, services: w.profile.services, tone: w.profile.tone }, instructions: body.instructions, contact: { name: [t.contact?.first_name, t.contact?.last_name].filter(Boolean).join(' '), company: t.contact?.company, lifecycle: t.contact?.lifecycle }, threadId: p.id, conversation: t.messages.slice(-12).map((m: Row) => ({ from: m.direction === 'in' ? 'contact' : 'us', at: m.created_at, text: stripQuoted(m.text ?? '').slice(0, 6000) })) });
    if (!r.result) return r;
    if (body.kind === 'classify') I.reclassify(ws, p.id, r.result.classification, 'AI', actor);
    return { ...r, html: body.kind === 'reply' ? r.result.body.split(/\n{2,}/).map((x: string) => `<p>${escapeHtml(x).replace(/\n/g, '<br>')}</p>`).join('') : undefined };
  });
  route('POST', '/w/:ws/messages/:id/decide', { scope: 'human', passcode: true, body: z.object({ approve: z.boolean(), html: z.string().max(200_000).optional() }) }, ({ ws, p, body, actor }) => I.decideMessage(ws, p.id, body.approve, body.html, actor));
  route('POST', '/w/:ws/messages/:id/resolve', { scope: 'human', body: z.object({ wasSent: z.boolean() }) }, ({ ws, p, body, actor }) => E.resolveUnknown(ws, p.id, body.wasSent, actor));
  route('POST', '/w/:ws/messages/:id/simulate', { scope: 'human', body: z.object({ text: z.string().min(1).max(5000), kind: z.enum(['reply', 'bounce']).default('reply') }) }, ({ ws, p, body }) => { const m = I.simulateReply(ws, p.id, body.text, body.kind); return { threadId: m?.thread_id }; });
  route('GET', '/w/:ws/messages', { scope: 'leads', query: z.object({ status: z.string().optional(), campaignId: z.string().optional(), limit: z.coerce.number().max(500).default(100) }) }, ({ ws, q }) => db.all('SELECT m.id,m.kind,m.status,m.to_email,m.subject,m.error,m.simulated,m.created_at,m.sent_at,m.not_before,m.campaign_id,m.thread_id,m.contact_id,a.name account FROM messages m LEFT JOIN email_accounts a ON a.id=m.account_id WHERE m.workspace_id=? AND m.direction=\'out\' AND (? IS NULL OR m.status=?) AND (? IS NULL OR m.campaign_id=?) ORDER BY m.created_at DESC LIMIT ?', ws, q.status, q.status, q.campaignId, q.campaignId, q.limit));
}
