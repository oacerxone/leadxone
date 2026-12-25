import { db, owned, activity, audit, bad, notify, type Actor } from '../ctx.ts';
import { iso, newId, clock, type Row } from '../db.ts';
import { adapterFor, SendError, type Incoming } from '../providers/email.ts';
import { classifyText } from './classify.ts';
import { cleanIncoming, queueMessage, renderEmail } from './email.ts';
import { suppress, stopEnrollments, scoreEvent, raiseLifecycle, upsertContact, setLifecycle, contactName } from './contacts.ts';
import { stripQuoted, htmlToText, escapeHtml } from '../util.ts';
import { emit, wakeReply } from '../engine/events.ts';
import { runAi } from './ai.ts';
import { CLASSIFICATIONS, type Classification } from '../../shared/constants.ts';

/** Fetch and process new mail. The cursor is saved with the messages, so a crash re-reads rather than loses. */
export async function syncAccount(accountId: string): Promise<number> {
  const a = db.get('SELECT * FROM email_accounts WHERE id=?', accountId);
  if (!a || a.status === 'needs_credentials') return 0;
  const ad = adapterFor(a);
  if (!ad.canReceive) return 0;
  try {
    const r = await ad.fetch(a.sync_state);
    let n = 0;
    db.tx(() => {
      for (const m of r.messages) if (processIncoming(a, m)) n++;
      db.update('email_accounts', a.id, { sync_state: a.provider === 'sandbox' ? { queue: (db.get('SELECT sync_state FROM email_accounts WHERE id=?', a.id)!.sync_state.queue ?? []).slice(r.messages.length) } : r.state, last_sync_at: iso(), ...(a.status === 'ready' ? { last_error: null } : {}) });
    });
    return n;
  } catch (e) {
    const auth = e instanceof SendError && e.kind === 'auth' || /AUTHENTICATIONFAILED|authentication failed/i.test(String((e as any).responseText ?? (e as Error).message));
    db.update('email_accounts', a.id, { last_error: `Receiving failed: ${(e as Error).message}`.slice(0, 400), ...(auth ? { status: 'error' } : {}) });
    if (auth) notify(a.workspace_id, 'error', `${a.name} cannot receive replies`, 'Follow-ups could reach people who already answered, so sending from this account is on hold until it reconnects.', '/integrations', `acct:${a.id}:${iso().slice(0, 10)}`);
    throw e;
  }
}

export function processIncoming(a: Row, m: Incoming): Row | null {
  const ws = a.workspace_id;
  if (m.from === a.from_email) return null;
  if (db.get("SELECT 1 FROM messages WHERE account_id=? AND rfc_id=? AND direction='in'", a.id, m.rfcId)) return null;
  const ids = [m.inReplyTo, ...m.references.toReversed()].filter(Boolean) as string[];
  if (m.bounce) return processBounce(a, m);

  // Identify the conversation by message ids first, then provider thread, then sender address.
  let origin: Row | undefined;
  for (const id of ids) { origin = db.get("SELECT * FROM messages WHERE workspace_id=? AND rfc_id=? AND direction='out'", ws, id); if (origin) break; }
  if (!origin && m.providerThreadId) origin = db.get("SELECT * FROM messages WHERE account_id=? AND provider_thread_id=? AND direction='out' ORDER BY created_at DESC LIMIT 1", a.id, m.providerThreadId);
  let contact = origin?.contact_id ? db.get('SELECT * FROM contacts WHERE id=? AND workspace_id=?', origin.contact_id, ws) : db.get('SELECT * FROM contacts WHERE workspace_id=? AND email=?', ws, m.from);
  let matchedBy = origin ? 'thread' : 'address';
  if (!contact) {
    if (!a.config.captureNew || m.autoSubmitted) return null;
    contact = upsertContact(ws, { email: m.from, full_name: m.fromName }, { source: 'email_reply', sourceDetail: { account: a.name, subject: m.subject } }).contact;
    matchedBy = 'new';
  }
  if (!origin) origin = db.get("SELECT * FROM messages WHERE contact_id=? AND account_id=? AND direction='out' AND status='sent' AND sent_at>? ORDER BY sent_at DESC LIMIT 1", contact.id, a.id, iso(clock.now() - 45 * 864e5));

  const text = m.text || htmlToText(m.html);
  const cls = classifyText(m.subject, text, m.autoSubmitted);
  const now = iso();
  let threadId = origin?.thread_id as string | undefined;
  if (!threadId) { threadId = newId('thr'); db.insert('threads', { id: threadId, workspace_id: ws, account_id: a.id, contact_id: contact.id, subject: m.subject, last_message_at: now }); }
  const id = newId('msg');
  db.insert('messages', { id, workspace_id: ws, direction: 'in', kind: 'reply', status: 'received', account_id: a.id, contact_id: contact.id, thread_id: threadId, campaign_id: origin?.campaign_id, enrollment_id: origin?.enrollment_id, run_id: origin?.run_id,
    from_email: m.from, to_email: a.from_email, subject: m.subject.slice(0, 500), text: text.slice(0, 200_000), html: cleanIncoming(m.html.slice(0, 1_000_000)), rfc_id: m.rfcId, in_reply_to: m.inReplyTo, refs: m.references.slice(-20), provider_id: m.providerId, provider_thread_id: m.providerThreadId, classification: cls, simulated: a.provider === 'sandbox', created_at: m.date, sent_at: now });
  db.run('UPDATE threads SET unread=unread+1, has_inbound=1, status=\'open\', last_message_at=?, classification=?, classified_by=\'rules\', campaign_id=COALESCE(campaign_id,?) WHERE id=?', now, cls, origin?.campaign_id, threadId);
  activity(ws, contact.id, 'reply', `Replied: ${m.subject || '(no subject)'}`, { classification: cls, matchedBy, threadId, ...(m.from !== contact.email ? { from: m.from } : {}) });
  applyClassification(ws, contact, cls, { messageId: id, text: stripQuoted(text), subject: m.subject, campaignId: origin?.campaign_id, first: true });
  return db.get('SELECT * FROM messages WHERE id=?', id)!;
}
function processBounce(a: Row, m: Incoming): Row | null {
  const ws = a.workspace_id, b = m.bounce!;
  const orig = (b.originalId && db.get("SELECT * FROM messages WHERE workspace_id=? AND rfc_id=? AND direction='out'", ws, b.originalId)) || (b.recipient && db.get("SELECT * FROM messages WHERE account_id=? AND to_email=? AND direction='out' ORDER BY created_at DESC LIMIT 1", a.id, b.recipient));
  if (!orig || orig.bounced_at) return null;
  db.update('messages', orig.id, { status: 'bounced', bounced_at: iso(), error: (b.permanent ? 'Permanent: ' : 'Temporary: ') + m.subject });
  if (orig.contact_id && b.permanent) {
    db.run("UPDATE contacts SET email_status='bounced' WHERE id=? AND email=?", orig.contact_id, orig.to_email);
    suppress(ws, orig.to_email, 'bounce', `message:${orig.id}`);
  } else if (orig.contact_id) activity(ws, orig.contact_id, 'bounced', 'Temporary delivery problem', { subject: m.subject });
  return orig;
}
/** The consequences of a reply. Also runs when a person or AI corrects the classification. */
export function applyClassification(ws: string, contact: Row, cls: Classification, o: { messageId: string; text: string; subject: string; campaignId?: string | null; first: boolean }) {
  if (cls === 'out_of_office' || cls === 'bounce') return;
  if (cls === 'unsubscribe') { suppress(ws, contact.email, 'unsubscribe', `reply:${o.messageId}`); if (o.first) wakeReply(ws, contact.id, o); return; }
  if (o.first) {
    for (const e of db.all("SELECT e.id, c.settings FROM enrollments e JOIN campaigns c ON c.id=e.campaign_id WHERE e.contact_id=? AND e.workspace_id=? AND c.workspace_id=e.workspace_id AND e.status='active'", contact.id, ws)) if (e.settings.stopOnReply !== false) {
      db.update('enrollments', e.id, { status: 'replied', stop_reason: 'Replied', next_at: null, updated_at: iso() });
      db.run("UPDATE messages SET status='cancelled', error='Contact replied' WHERE enrollment_id=? AND status='queued'", e.id);
    }
    raiseLifecycle(ws, contact.id, 'engaged');
  }
  scoreEvent(ws, contact.id, `reply_${cls}`);
  if (cls === 'interested' || cls === 'quotation') raiseLifecycle(ws, contact.id, 'interested');
  if (cls === 'not_interested') { stopEnrollments(ws, contact.id, 'replied', 'Not interested'); if (['new', 'engaged'].includes(db.get('SELECT lifecycle FROM contacts WHERE id=?', contact.id)!.lifecycle)) setLifecycle(ws, contact.id, 'lost'); }
  if (o.first) {
    wakeReply(ws, contact.id, { ...o, classification: cls });
    emit(ws, 'email_reply', { contactId: contact.id, messageId: o.messageId, campaignId: o.campaignId, subject: o.subject, text: o.text, classification: cls });
    if (cls === 'interested' || cls === 'quotation') notify(ws, 'success', `${contactName(contact)} is interested`, o.text.slice(0, 160), '/inbox', `hot:${o.messageId}`);
  }
}
export function reclassify(ws: string, threadId: string, cls: string, by: string, actor: Actor) {
  if (!(CLASSIFICATIONS as readonly string[]).includes(cls)) throw bad('Unknown classification.');
  return db.tx(() => {
    const t = owned('threads', ws, threadId, 'Conversation');
    const m = db.get("SELECT * FROM messages WHERE thread_id=? AND direction='in' ORDER BY created_at DESC LIMIT 1", threadId);
    if (!m) throw bad('This conversation has no reply yet.');
    if (t.classification === cls) { db.update('threads', threadId, { classified_by: by }); return t; }
    db.update('threads', threadId, { classification: cls, classified_by: by });
    db.update('messages', m.id, { classification: cls });
    const c = db.get('SELECT * FROM contacts WHERE id=?', t.contact_id)!;
    applyClassification(ws, c, cls as Classification, { messageId: m.id, text: stripQuoted(m.text), subject: m.subject, first: false });
    activity(ws, c.id, 'classified', `Reply marked as ${cls.replaceAll('_', ' ')}`, { by }, actor);
    return owned('threads', ws, threadId, 'Conversation');
  });
}

/** Replies the rules could not place go to AI, when the workspace asks for it. The result changes the label, never sends anything. */
export async function classifyUnclear() {
  for (const t of db.all("SELECT t.id, t.workspace_id ws, w.ai FROM threads t JOIN workspaces w ON w.id=t.workspace_id WHERE t.classification='manual_review' AND t.classified_by='rules' AND t.status='open' AND t.last_message_at>? ORDER BY t.last_message_at LIMIT 20", iso(clock.now() - 3 * 864e5))) {
    if (!t.ai.autoClassify || t.ai.provider === 'none') continue;
    db.update('threads', t.id, { classified_by: 'waiting for AI' });
    const conversation = db.all("SELECT direction,text,created_at FROM messages WHERE thread_id=? AND status IN ('sent','received') ORDER BY created_at DESC LIMIT 6", t.id).reverse().map((m) => ({ from: m.direction === 'in' ? 'contact' : 'us', at: m.created_at, text: stripQuoted(m.text ?? '').slice(0, 4000) }));
    const r = await runAi(t.ws, 'classify', { threadId: t.id, conversation }).catch(() => null);
    if (r?.result) reclassify(t.ws, t.id, r.result.classification, 'AI', { type: 'system', name: 'AI' });
  }
}

/* ---------- reading ---------- */
export function listThreads(ws: string, f: { filter?: string; q?: string; accountId?: string; classification?: string; limit?: number; offset?: number }) {
  const where = ['t.workspace_id=?'], args: any[] = [ws];
  const add = (s: string, ...a: any[]) => { where.push(s); args.push(...a); };
  if (f.filter === 'sent') add('t.has_inbound=0'); else add('t.has_inbound=1');
  if (f.filter === 'unread') add('t.unread>0');
  if (f.filter === 'archived') add("t.status='archived'"); else if (f.filter !== 'sent') add("t.status='open'");
  if (f.accountId) add('t.account_id=?', f.accountId);
  if (f.classification) add('t.classification=?', f.classification);
  if (f.q) { const l = `%${f.q.replace(/[%_\\]/g, '\\$&')}%`; add("(t.subject LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\' OR c.first_name LIKE ? ESCAPE '\\' OR c.last_name LIKE ? ESCAPE '\\' OR c.company LIKE ? ESCAPE '\\')", l, l, l, l, l); }
  const sql = `FROM threads t JOIN contacts c ON c.id=t.contact_id LEFT JOIN campaigns k ON k.id=t.campaign_id WHERE ${where.join(' AND ')}`;
  return { total: db.scalar(`SELECT count(*) ${sql}`, ...args), rows: db.all(`SELECT t.*, c.first_name, c.last_name, c.email, c.company, k.name campaign_name,
    (SELECT substr(text,1,160) FROM messages m WHERE m.thread_id=t.id AND m.status<>'cancelled' ORDER BY m.created_at DESC LIMIT 1) preview ${sql} ORDER BY t.last_message_at DESC LIMIT ? OFFSET ?`, ...args, Math.min(f.limit ?? 50, 200), f.offset ?? 0) };
}
export function getThread(ws: string, id: string) {
  const t = owned('threads', ws, id, 'Conversation');
  return { ...t, contact: db.get('SELECT * FROM contacts WHERE id=?', t.contact_id), account: db.get('SELECT id,name,from_email,provider,status FROM email_accounts WHERE id=?', t.account_id) ?? null, campaign: db.get('SELECT id,name FROM campaigns WHERE id=?', t.campaign_id) ?? null,
    messages: db.all("SELECT id,direction,kind,status,from_email,to_email,subject,html,text,classification,ai_generated,simulated,error,opened_at,created_at,sent_at FROM messages WHERE thread_id=? AND status<>'cancelled' ORDER BY created_at", id) };
}
export const markRead = (ws: string, id: string, unread = false) => { owned('threads', ws, id, 'Conversation'); db.run('UPDATE threads SET unread=? WHERE id=?', unread ? 1 : 0, id); };

/** A reply written or approved by a person. AI drafts become a held message instead. */
export function replyToThread(ws: string, threadId: string, html: string, key: string, actor: Actor) {
  const t = owned('threads', ws, threadId, 'Conversation');
  const account = t.account_id && db.get('SELECT * FROM email_accounts WHERE id=?', t.account_id);
  if (!account) throw bad('The account this conversation used has been removed.');
  const contact = db.get('SELECT * FROM contacts WHERE id=?', t.contact_id)!;
  const draft = actor.type !== 'user';
  const m = queueMessage(ws, { kind: 'reply', account, contact, subject: t.subject ?? '', html, threadId, idempotencyKey: `r:${threadId}:${key}`, aiGenerated: draft, hold: draft });
  if (!draft) { markRead(ws, threadId); if (contact.lifecycle === 'new') raiseLifecycle(ws, contact.id, 'engaged'); }
  audit(ws, actor, draft ? 'reply.drafted' : 'reply.sent', 'message', m.id);
  return m;
}
export function decideMessage(ws: string, messageId: string, approve: boolean, edited: string | undefined, actor: Actor) {
  const m = owned('messages', ws, messageId, 'Message');
  if (m.status !== 'draft') throw bad('This message has already been decided.');
  if (approve && edited !== undefined) {
    const account = owned('email_accounts', ws, m.account_id, 'Email account'), contact = owned('contacts', ws, m.contact_id, 'Contact');
    const r = renderEmail(ws, { subject: m.subject, html: edited, contact, account, commercial: m.kind !== 'reply', trackToken: m.track_token });
    db.update('messages', messageId, { html: r.html, text: r.text });
  }
  db.update('messages', messageId, approve ? { status: 'queued' } : { status: 'cancelled', error: 'Rejected by you' });
  db.run("UPDATE approvals SET status=?, decided_at=? WHERE subject_id=? AND status='pending'", approve ? 'approved' : 'rejected', iso(), messageId);
  audit(ws, actor, approve ? 'message.approved' : 'message.rejected', 'message', messageId);
}

/* ---------- sandbox simulation ---------- */
export function simulateReply(ws: string, messageId: string, text: string, kind: 'reply' | 'bounce') {
  const m = owned('messages', ws, messageId, 'Message');
  if (!m.simulated || m.direction !== 'out' || m.status !== 'sent') throw bad('Only delivered sandbox messages can be answered this way.');
  const a = owned('email_accounts', ws, m.account_id, 'Email account');
  const msg: Incoming = { rfcId: `<${newId('sim')}@sandbox.local>`, inReplyTo: m.rfc_id, references: [m.rfc_id], from: kind === 'bounce' ? 'mailer-daemon@sandbox.local' : m.to_email, to: a.from_email, subject: kind === 'bounce' ? 'Undeliverable' : `Re: ${String(m.subject).replace(/^Re: /, '')}`, text, html: `<p>${escapeHtml(text)}</p>`, date: iso(), autoSubmitted: false, ...(kind === 'bounce' ? { bounce: { recipient: m.to_email, permanent: true, originalId: m.rfc_id } } : {}) };
  return db.tx(() => processIncoming(a, msg));
}
export const unreadCount = (ws: string) => db.scalar("SELECT count(*) FROM threads WHERE workspace_id=? AND unread>0 AND has_inbound=1 AND status='open'", ws);
