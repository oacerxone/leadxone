import { randomBytes } from 'node:crypto';
import sanitizeHtml from 'sanitize-html';
import { avoided } from './brand.ts';
import { PLACEHOLDERS } from '../../shared/brand.ts';
import { db, vault, owned, workspace, bad, audit, notify, activity, getSetting, type Actor } from '../ctx.ts';
import { iso, newId, clock, type Row } from '../db.ts';
import { fill, htmlToText, escapeHtml, normEmail, variablesIn } from '../util.ts';
import { adapterFor, SendError, EMAIL_PROVIDERS, type Outgoing } from '../providers/email.ts';
import { isSuppressed, contactName, scoreEvent } from './contacts.ts';
import { collectorUrl } from './collector.ts';
import { nodeDef } from '../../shared/nodes.ts';

/* ---------- accounts ---------- */
export interface AccountInput { provider: string; name: string; from_name?: string; from_email: string; reply_to?: string; config?: Row; secrets?: Row; daily_limit?: number; min_gap_seconds?: number }
const CAPS: Record<string, number> = { gmail: 2000, microsoft: 10000 };
export function saveAccount(ws: string, id: string | null, i: AccountInput, actor: Actor) {
  const cur = id ? owned('email_accounts', ws, id, 'Email account') : null;
  if (!cur && !EMAIL_PROVIDERS.includes(i.provider)) throw bad('Choose an email provider.');
  const provider = cur?.provider ?? i.provider;
  const from = normEmail(i.from_email);
  if (!from) throw bad('Enter a valid sender address.');
  if (i.reply_to && !normEmail(i.reply_to)) throw bad('Enter a valid reply-to address.');
  const limit = i.daily_limit ?? cur?.daily_limit ?? (provider === 'sandbox' ? 1000 : 50);
  if (limit > (CAPS[provider] ?? 100_000)) throw bad(`This provider allows at most ${CAPS[provider]} messages a day.`);
  const secrets = Object.fromEntries(Object.entries(i.secrets ?? {}).filter(([, v]) => v));
  const secret_id = Object.keys(secrets).length ? vault.put(ws, { ...(cur ? safeSecrets(cur) : {}), ...secrets }, cur?.secret_id) : cur?.secret_id ?? null;
  const values = { name: i.name, from_name: i.from_name ?? null, from_email: from, reply_to: normEmail(i.reply_to), config: { ...(cur?.config ?? {}), ...(i.config ?? {}) }, secret_id, daily_limit: limit, min_gap_seconds: i.min_gap_seconds ?? cur?.min_gap_seconds ?? (provider === 'sandbox' ? 1 : 45) };
  const aid = id ?? newId('eac');
  if (cur && cur.from_email.split('@')[1] !== from.split('@')[1]) db.run('UPDATE email_accounts SET domain_check=NULL WHERE id=?', aid);
  if (cur) db.update('email_accounts', aid, { ...values, status: provider === 'sandbox' ? 'ready' : 'untested' });
  else db.insert('email_accounts', { id: aid, workspace_id: ws, provider, ...values, status: provider === 'sandbox' ? 'ready' : 'untested', created_at: iso() });
  if (!cur) useInDrafts(ws, aid);
  audit(ws, actor, cur ? 'email_account.updated' : 'email_account.created', 'email_account', aid, { provider, from });
  return publicAccount(owned('email_accounts', ws, aid, 'Email account'));
}
/** The first account fills the sender that template drafts left open. Nothing that was approved or published changes. */
function useInDrafts(ws: string, aid: string) {
  if (db.scalar('SELECT count(*) FROM email_accounts WHERE workspace_id=?', ws) !== 1) return;
  db.run("UPDATE campaigns SET account_id=? WHERE workspace_id=? AND account_id IS NULL AND status='draft'", aid, ws);
  for (const w of db.all("SELECT id,draft FROM workflows WHERE workspace_id=? AND status='draft'", ws)) {
    const nodes = w.draft.nodes.map((n: Row) => (nodeDef(n.type)?.fields.some((f) => f.type === 'account') && !n.config?.accountId ? { ...n, config: { ...n.config, accountId: aid } } : n));
    db.update('workflows', w.id, { draft: { ...w.draft, nodes } });
  }
}
const safeSecrets = (a: Row) => { try { return vault.get(a.workspace_id, a.secret_id); } catch { return {}; } };
/** Credentials are never returned, only whether they exist. */
export function publicAccount({ secret_id, sync_state, ...a }: Row) {
  return { ...a, has_credentials: !!secret_id, can_receive: a.provider === 'sandbox' || ['gmail', 'microsoft'].includes(a.provider) || !!a.config.imapHost, sent_24h: sentLastDay(a.id) };
}
export const listAccounts = (ws: string) => db.all('SELECT * FROM email_accounts WHERE workspace_id=? ORDER BY created_at', ws).map(publicAccount);
export async function testAccount(ws: string, id: string) {
  const a = owned('email_accounts', ws, id, 'Email account');
  try {
    const message = await adapterFor(a.status === 'needs_credentials' && a.secret_id ? { ...a, status: 'untested' } : a).test();
    db.update('email_accounts', id, { status: 'ready', last_error: null, cooldown_until: null });
    return { ok: true, message };
  } catch (e) {
    db.update('email_accounts', id, { status: 'error', last_error: (e as Error).message });
    return { ok: false, message: (e as Error).message };
  }
}
export function removeAccount(ws: string, id: string, actor: Actor) {
  const a = owned('email_accounts', ws, id, 'Email account');
  if (db.scalar("SELECT count(*) FROM campaigns WHERE account_id=? AND status='active'", id)) throw bad('Pause the campaigns that send from this account first.');
  db.tx(() => { db.run("UPDATE messages SET status='cancelled', error='Account removed' WHERE account_id=? AND status='queued'", id); db.run('DELETE FROM email_accounts WHERE id=?', id); vault.remove(ws, a.secret_id); audit(ws, actor, 'email_account.removed', 'email_account', id); });
}
export const sentLastDay = (accountId: string) => db.scalar("SELECT count(*) FROM messages WHERE account_id=? AND direction='out' AND sent_at>? AND status IN ('sent','bounced','unknown')", accountId, iso(clock.now() - 864e5));

/* ---------- rendering ---------- */
export function cleanOutgoing(html: string) {
  return sanitizeHtml(html, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, 'img', 'html', 'head', 'body', 'title', 'style', 'meta', 'center', 'font', 'u', 's', 'del'], allowVulnerableTags: true,
    allowedAttributes: { '*': ['style', 'class', 'align', 'valign', 'width', 'height', 'bgcolor', 'dir', 'lang', 'role', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan'], a: ['href', 'name', 'target', 'title'], img: ['src', 'alt', 'title', 'width', 'height'], meta: ['charset', 'name', 'content'], font: ['color', 'face', 'size'] },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'], allowedSchemesByTag: { img: ['http', 'https', 'cid', 'data'] }, // Styles stay as the author wrote them. The value is escaped, and previews run in a frame without scripts.
    parseStyleAttributes: false,
  });
}
/** Received mail: no remote requests, no forms, no styles that could cover the interface. */
export function cleanIncoming(html: string, showImages = false) {
  return sanitizeHtml(html, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, 'img', 'center', 'font', 'u', 's'], allowedAttributes: { '*': ['align', 'valign', 'width', 'height', 'bgcolor', 'colspan', 'rowspan', 'dir', 'style'], a: ['href'], img: ['src', 'alt', 'width', 'height'], font: ['color', 'size'] },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'], allowedSchemesByTag: { img: showImages ? ['https', 'data'] : ['data'] },
    allowedStyles: { '*': { color: [/^[#\w(),.% ]+$/], 'background-color': [/^[#\w(),.% ]+$/], 'font-weight': [/^\w+$/], 'font-style': [/^\w+$/], 'text-align': [/^\w+$/], 'text-decoration': [/^[\w ]+$/], 'font-size': [/^[\d.]+(px|pt|em|%)$/], padding: [/^[\d.px em%]+$/], margin: [/^[\d.px em%]+$/] } },
    transformTags: { a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer' } }) },
  });
}
export function templateData(ws: string, contact: Row | null, account: Row | null, extra: object = {}) {
  const w = workspace(ws), p = w.profile;
  return { ...extra, contact: named(contact ?? (extra as { contact?: Row }).contact), business: { name: p.legalName || w.name, website: p.website ?? '', phone: p.phone ?? '', address: p.address ?? '', email: p.contactEmail ?? '' }, sender: { name: account?.from_name || p.legalName || w.name, email: account?.from_email ?? '' } };
}
const named = (c?: Row | null) => (c ? { ...c, name: contactName(c) } : {});
export interface RenderInput { subject: string; html: string; preheader?: string | null; contact: Row | null; account: Row | null; extra?: object; commercial: boolean; trackToken?: string | null; preview?: boolean }
export function renderEmail(ws: string, i: RenderInput) {
  const w = workspace(ws), data = templateData(ws, i.contact, i.account, i.extra);
  const subject = fill(i.subject, data).replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
  let body = cleanOutgoing(fill(i.html, data, true));
  const replyAddr = i.account?.reply_to || i.account?.from_email || 'you@example.com';
  const hosted = i.trackToken ? collectorUrl(ws, 'u', i.trackToken) : null;
  const mailto = `mailto:${replyAddr}?subject=Unsubscribe`;
  const unsub = hosted ?? mailto;
  const t = w.settings.tracking ?? {};
  if (i.trackToken && i.commercial && t.clicks) body = body.replace(/(<a\b[^>]*\bhref=")(https?:\/\/[^"]+)"/gi, (m, pre, url) => { const u = collectorUrl(ws, 'c', i.trackToken!, url.replace(/&amp;/g, '&')); return u ? `${pre}${escapeHtml(u)}"` : m; });
  const brand = /^#[0-9a-f]{6}$/i.test(w.branding.color ?? '') ? w.branding.color : '#1f4fd8';
  const footer = i.commercial ? `<p style="margin:0 0 6px">${escapeHtml(data.business.name)}${data.business.address ? `, ${escapeHtml(data.business.address)}` : ''}</p><p style="margin:0">Not relevant? <a href="${escapeHtml(unsub)}" style="color:#5b6472">Unsubscribe</a>${hosted ? '' : ' or reply with the word unsubscribe'}.</p>` : '';
  const pixel = i.trackToken && i.commercial && t.opens ? collectorUrl(ws, 'o', i.trackToken) : null;
  const tail = `${footer ? `<div style="margin-top:32px;padding-top:14px;border-top:1px solid #e3e6ea;font-size:12px;line-height:18px;color:#5b6472">${footer}</div>` : ''}${pixel ? `<img src="${escapeHtml(pixel)}" width="1" height="1" alt="" style="display:none">` : ''}`;
  const pre = i.preheader ? `<div style="display:none;max-height:0;overflow:hidden">${escapeHtml(fill(i.preheader, data))}</div>` : '';
  const html = /<html[\s>]/i.test(body)
    ? (/<\/body>/i.test(body) ? body.replace(/<\/body>/i, () => `${tail}</body>`) : body + tail)
    : `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#fff}a{color:${brand}}img{max-width:100%;height:auto}p{margin:0 0 14px}h1,h2,h3{line-height:1.3;margin:0 0 12px}@media(max-width:600px){.lx{padding:18px!important}}</style></head><body>${pre}<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td><div class="lx" style="max-width:600px;padding:24px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:23px;color:#1c2430">${body}${tail}</div></td></tr></table></body></html>`;
  const headers: Record<string, string> = {};
  if (i.commercial) {
    headers['List-Unsubscribe'] = hosted ? `<${hosted}>, <${mailto}>` : `<${mailto}>`;
    if (hosted) headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }
  return { subject, html, text: htmlToText(body) + (footer ? `\n\n--\n${htmlToText(footer)}` : ''), headers };
}
export function contentIssues(ws: string, subject: string, html: string): { level: 'error' | 'warning'; message: string }[] {
  const out: { level: 'error' | 'warning'; message: string }[] = [];
  const text = `${subject}\n${htmlToText(html)}`.slice(0, 50_000);
  if (!subject.trim()) out.push({ level: 'error', message: 'The subject is empty.' });
  if (!htmlToText(html).trim()) out.push({ level: 'error', message: 'The message is empty.' });
  for (const r of workspace(ws).compliance.contentRules ?? []) {
    const m = new RegExp(r.pattern, 'i').exec(text);
    if (m) out.push({ level: r.block ? 'error' : 'warning', message: `"${m[0]}": ${r.message}` });
  }
  if (/^re:|^fwd?:/i.test(subject.trim())) out.push({ level: 'warning', message: 'A subject that starts with "Re:" or "Fwd:" on a first message is misleading and may be unlawful.' });
  if (PLACEHOLDERS.some((p) => text.includes(p))) out.push({ level: 'error', message: 'The starter text is still in the message. Replace it with your own.' });
  const no = avoided(ws, text);
  if (no.length) out.push({ level: 'warning', message: `Your brand kit says to avoid ${no.slice(0, 5).map((a) => `"${a}"`).join(', ')}.` });
  const known = new Set(['contact', 'business', 'sender', 'nodes', 'trigger']);
  for (const v of variablesIn(subject + html)) if (!known.has(v.path.split('.')[0])) out.push({ level: 'error', message: `{{${v.path}}} is not a known variable.` });
  return out;
}

/* ---------- permission to send ---------- */
/** The reason this person must not be emailed, or null. Checked on enrolment and again right before every send. */
export function blockReason(ws: string, contact: Row, commercial: boolean): string | null {
  if (!contact.email) return 'No email address';
  if (isSuppressed(ws, contact.email)) return 'On the do-not-email list';
  if (['bounced', 'invalid'].includes(contact.email_status)) return 'Address does not accept mail';
  if (!commercial) return null;
  if (contact.consent === 'withdrawn') return 'Consent withdrawn';
  if (workspace(ws).compliance.consentMode === 'opt_in' && contact.consent !== 'granted') return 'No recorded opt-in';
  return null;
}
export const stopped = (ws?: string | null) => getSetting('emergencyStop', false) || (ws ? !!workspace(ws).settings.paused : false);
function assertSendable(m: Row): { contact: Row | null } {
  const contact = m.contact_id ? db.get('SELECT * FROM contacts WHERE id=? AND workspace_id=?', m.contact_id, m.workspace_id) ?? null : null;
  if (m.kind === 'test') return { contact };
  if (!contact) throw new SendError('reject', 'The contact no longer exists.');
  if (contact.email !== m.to_email) throw new SendError('reject', 'The contact’s address changed after this message was prepared.');
  const why = blockReason(m.workspace_id, contact, m.kind !== 'reply');
  if (why) throw new SendError('reject', why);
  return { contact };
}

/* ---------- queue ---------- */
export interface QueueInput {
  kind: 'campaign' | 'workflow' | 'reply' | 'test'; account: Row; contact: Row | null; to?: string; subject: string; html: string; preheader?: string | null; extra?: object;
  threadId?: string | null; campaignId?: string; stepId?: string; enrollmentId?: string; runId?: string; idempotencyKey: string; aiGenerated?: boolean; hold?: boolean;
}
/** Creates the message row. Idempotent: the same key returns the existing message. */
export function queueMessage(ws: string, i: QueueInput): Row {
  return db.tx(() => {
    const dup = db.get('SELECT * FROM messages WHERE idempotency_key=?', i.idempotencyKey);
    if (dup) return dup;
    const commercial = i.kind === 'campaign' || i.kind === 'workflow';
    const now = iso(), id = newId('msg');
    const trackToken = commercial ? randomBytes(16).toString('hex') : null;
    const r = renderEmail(ws, { subject: i.subject, html: i.html, preheader: i.preheader, contact: i.contact, account: i.account, extra: i.extra, commercial, trackToken });
    let threadId = i.threadId ?? null, inReplyTo: string | undefined, refs: string[] = [], providerThread: string | undefined, subject = r.subject;
    if (threadId) {
      const prev = db.all("SELECT rfc_id,provider_thread_id,subject FROM messages WHERE thread_id=? AND rfc_id IS NOT NULL AND status IN ('sent','received','unknown') ORDER BY created_at", threadId);
      if (prev.length) { inReplyTo = prev.at(-1)!.rfc_id; refs = prev.map((p) => p.rfc_id).slice(-20); providerThread = prev.findLast((p) => p.provider_thread_id)?.provider_thread_id; subject = `Re: ${String(prev[0].subject ?? r.subject).replace(/^(re:\s*)+/i, '')}`; }
    } else if (i.contact) {
      threadId = newId('thr');
      db.insert('threads', { id: threadId, workspace_id: ws, account_id: i.account.id, contact_id: i.contact.id, campaign_id: i.campaignId, subject, last_message_at: now });
    }
    db.insert('messages', { id, workspace_id: ws, direction: 'out', kind: i.kind, status: i.hold ? 'draft' : 'queued', account_id: i.account.id, contact_id: i.contact?.id ?? null, thread_id: threadId, campaign_id: i.campaignId, step_id: i.stepId, enrollment_id: i.enrollmentId, run_id: i.runId,
      from_email: i.account.from_email, to_email: i.to ?? i.contact?.email, subject, html: r.html, text: r.text, rfc_id: `<${id}.${randomBytes(6).toString('hex')}@${i.account.from_email.split('@')[1]}>`, in_reply_to: inReplyTo, refs, provider_thread_id: providerThread,
      idempotency_key: i.idempotencyKey, ai_generated: !!i.aiGenerated, simulated: i.account.provider === 'sandbox', track_token: trackToken, created_at: now });
    if (i.hold) requestMessageApproval(ws, id, i.aiGenerated ? 'AI-written email' : 'Email held for review', i.contact);
    return db.get('SELECT * FROM messages WHERE id=?', id)!;
  });
}
function requestMessageApproval(ws: string, id: string, what: string, contact: Row | null) {
  const m = db.get('SELECT subject,text FROM messages WHERE id=?', id)!;
  db.insert('approvals', { id: newId('apr'), workspace_id: ws, kind: 'message', subject_id: id, summary: `${what} to ${contact ? contactName(contact) : 'a contact'}`, detail: { subject: m.subject, text: m.text }, hash: id, requested_by: 'Workflow', created_at: iso() });
  notify(ws, 'info', 'An email is waiting for your approval', m.subject, '/approvals', `apr:${id}`);
}

/* ---------- delivery ---------- */
const inFlight = new Set<string>();
const MAX_ATTEMPTS = 5;
/** Called every second. At most one message per account is in flight, which is what makes pacing exact. */
export function pickNext(a: Row): Row | null {
  const now = iso();
  if (a.cooldown_until && a.cooldown_until > now) return null;
  if (!['ready', 'untested'].includes(a.status) || stopped(a.workspace_id)) return null;
  const human = db.get("SELECT * FROM messages WHERE account_id=? AND status='queued' AND kind IN ('reply','test') AND (not_before IS NULL OR not_before<=?) ORDER BY created_at LIMIT 1", a.id, now);
  if (human) return human;
  if (a.status !== 'ready' || !hasCapacity(a)) return null;
  return db.get("SELECT m.* FROM messages m LEFT JOIN campaigns c ON c.id=m.campaign_id WHERE m.account_id=? AND m.status='queued' AND (m.not_before IS NULL OR m.not_before<=?) AND (m.kind<>'campaign' OR c.status='active') ORDER BY m.kind DESC, m.created_at, m.rowid LIMIT 1", a.id, now) ?? null;
}
export function hasCapacity(a: Row): boolean {
  if (sentLastDay(a.id) >= a.daily_limit) return false;
  const wsCap = workspace(a.workspace_id).limits.workspaceDailyEmails;
  if (wsCap && a.provider !== 'sandbox' && db.scalar("SELECT count(*) FROM messages WHERE workspace_id=? AND direction='out' AND simulated=0 AND sent_at>? AND kind IN ('campaign','workflow')", a.workspace_id, iso(clock.now() - 864e5)) >= wsCap) return false;
  const last = db.scalar<string | null>("SELECT MAX(sent_at) FROM messages WHERE account_id=? AND direction='out'", a.id);
  return !last || clock.now() - Date.parse(last) >= a.min_gap_seconds * 1000;
}
export const busy = (accountId: string) => inFlight.has(accountId);
export async function deliver(m: Row): Promise<void> {
  const a = db.get('SELECT * FROM email_accounts WHERE id=? AND workspace_id=?', m.account_id, m.workspace_id);
  if (!a || inFlight.has(a.id)) return;
  inFlight.add(a.id);
  try {
    let out: Outgoing;
    try {
      assertSendable(m);
      const headers = renderHeaders(m);
      out = { messageId: m.rfc_id, from: { name: a.from_name || workspace(m.workspace_id).name, address: a.from_email }, to: m.to_email, replyTo: a.reply_to || undefined, subject: m.subject, html: m.html, text: m.text, inReplyTo: m.in_reply_to || undefined, references: m.refs?.length ? m.refs : undefined, headers, providerThreadId: m.provider_thread_id || undefined, idempotencyKey: m.id };
    } catch (e) { return finishFailed(m, e as Error, true); }
    // From here until the provider answers, a crash leaves "sending", which is reconciled and never blindly resent.
    if (!db.run("UPDATE messages SET status='sending', attempts=attempts+1 WHERE id=? AND status='queued'", m.id)) return;
    try {
      const r = await adapterFor(a).send(out);
      markSent(m, r);
    } catch (e) {
      const err = e instanceof SendError ? e : new SendError('ambiguous', (e as Error).message);
      if (err.kind === 'ambiguous') { db.update('messages', m.id, { status: 'unknown', error: err.message, sent_at: iso() }); }
      else if ((err.kind === 'retry' || err.kind === 'rate') && m.attempts + 1 < MAX_ATTEMPTS) {
        const wait = err.retryAfter ? err.retryAfter * 1000 : Math.min(6 * 36e5, 60_000 * 4 ** m.attempts) * (0.8 + Math.random() * 0.4);
        db.update('messages', m.id, { status: 'queued', not_before: iso(clock.now() + wait), error: err.message });
        if (err.kind === 'rate') db.update('email_accounts', a.id, { cooldown_until: iso(clock.now() + Math.max(wait, 5 * 60_000)), last_error: err.message });
      } else if (err.kind === 'auth') {
        // The account is the problem, not the message: keep it queued and ask for help once.
        db.update('messages', m.id, { status: 'queued', error: err.message });
        db.run('UPDATE messages SET attempts=attempts-1 WHERE id=?', m.id);
        db.update('email_accounts', a.id, { status: 'error', last_error: err.message });
        notify(m.workspace_id, 'error', `${a.name} cannot send`, err.message, '/integrations', `acct:${a.id}:${iso().slice(0, 10)}`);
      } else finishFailed(m, err);
    }
  } finally { inFlight.delete(a.id); }
}
function renderHeaders(m: Row): Record<string, string> {
  if (!['campaign', 'workflow'].includes(m.kind)) return {};
  const a = db.get('SELECT * FROM email_accounts WHERE id=?', m.account_id)!;
  return renderEmail(m.workspace_id, { subject: '', html: '', contact: null, account: a, commercial: true, trackToken: m.track_token }).headers;
}
export function markSent(m: Row, r: { providerId?: string; providerThreadId?: string; rfcId?: string } = {}) {
  db.tx(() => {
    db.update('messages', m.id, { status: 'sent', sent_at: iso(), error: null, provider_id: r.providerId, provider_thread_id: r.providerThreadId, rfc_id: r.rfcId });
    if (m.thread_id) db.update('threads', m.thread_id, { last_message_at: iso() });
    if (m.contact_id) db.run('UPDATE contacts SET last_activity_at=? WHERE id=?', iso(), m.contact_id);
  });
}
/** `refused` means our own checks stopped it, as opposed to the provider rejecting it. */
function finishFailed(m: Row, e: Error, refused = false) {
  db.tx(() => {
    db.update('messages', m.id, { status: refused ? 'cancelled' : 'failed', error: e.message });
    if (m.enrollment_id) db.run("UPDATE enrollments SET status='failed', stop_reason=?, next_at=NULL, updated_at=? WHERE id=? AND status='active'", e.message.slice(0, 200), iso(), m.enrollment_id);
    if (/^5[05]\d.*(user|mailbox|recipient|address)/i.test(e.message) && m.contact_id) { db.run("UPDATE contacts SET email_status='invalid' WHERE id=?", m.contact_id); activity(m.workspace_id, m.contact_id, 'bounced', 'Address rejected by the mail server', { error: e.message }); }
  });
}
/** Settles messages whose outcome is not known, by asking the provider. */
export async function reconcileUnknown() {
  db.run("UPDATE messages SET status='unknown', sent_at=COALESCE(sent_at,?), error='Interrupted while sending' WHERE status='sending' AND account_id NOT IN (SELECT value FROM json_each(?))", iso(), JSON.stringify([...inFlight]));
  for (const m of db.all("SELECT m.* FROM messages m JOIN email_accounts a ON a.id=m.account_id WHERE m.status='unknown' AND m.attempts<20 AND a.status='ready' LIMIT 20")) {
    const a = db.get('SELECT * FROM email_accounts WHERE id=?', m.account_id)!;
    let found: boolean | null = null;
    try { found = await adapterFor(a).reconcile(m.rfc_id); } catch { found = null; }
    if (found) markSent(m, {});
    else if (found === false) db.update('messages', m.id, { status: 'queued', sent_at: null, not_before: iso(clock.now() + 60_000), error: 'Confirmed not sent; trying again' });
    else if (m.attempts < 20) { db.update('messages', m.id, { attempts: 20 }); notify(m.workspace_id, 'warning', 'Check whether an email was sent', `"${m.subject}" to ${m.to_email}. The connection broke and the provider cannot confirm it.`, '/monitor', `unk:${m.id}`); }
  }
}
export function resolveUnknown(ws: string, id: string, wasSent: boolean, actor: Actor) {
  const m = owned('messages', ws, id, 'Message');
  if (m.status !== 'unknown') throw bad('This message is already settled.');
  if (wasSent) markSent(m, {}); else db.update('messages', id, { status: 'queued', attempts: 0, sent_at: null, not_before: null, error: null });
  audit(ws, actor, 'message.resolved', 'message', id, { wasSent });
}
/** Open, click and unsubscribe signals that arrive through the collector. */
export function trackEvent(ws: string, token: string, type: 'open' | 'click' | 'unsubscribe') {
  const m = db.get('SELECT * FROM messages WHERE track_token=? AND workspace_id=?', token, ws);
  if (!m) return null;
  if (type === 'open') db.run('UPDATE messages SET opened_at=COALESCE(opened_at,?) WHERE id=?', iso(), m.id);
  if (type === 'click') { db.run('UPDATE messages SET clicked_at=COALESCE(clicked_at,?) WHERE id=?', iso(), m.id); if (!m.clicked_at && m.contact_id) { activity(ws, m.contact_id, 'click', `Clicked a link in "${m.subject}"`); scoreEvent(ws, m.contact_id, 'email_clicked'); } }
  return m;
}
