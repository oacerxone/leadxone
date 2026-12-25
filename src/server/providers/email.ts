import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { ImapFlow } from 'imapflow';
import { simpleParser, type ParsedMail } from 'mailparser';
import { db, vault, cfg, bad } from '../ctx.ts';
import { iso, clock, newId, type Row } from '../db.ts';
import { normEmail } from '../util.ts';

export interface Outgoing {
  messageId: string; from: { name: string; address: string }; to: string; replyTo?: string; subject: string; html: string; text: string;
  inReplyTo?: string; references?: string[]; headers: Record<string, string>; providerThreadId?: string; idempotencyKey: string;
}
export interface Incoming {
  rfcId: string; inReplyTo?: string; references: string[]; from: string; fromName?: string; to: string; subject: string; text: string; html: string; date: string;
  providerId?: string; providerThreadId?: string; autoSubmitted: boolean; bounce?: { recipient: string | null; permanent: boolean; originalId?: string };
}
export type SendErrorKind = 'retry' | 'rate' | 'auth' | 'reject' | 'ambiguous';
/** `ambiguous` means the provider may have accepted the message, so it must not be sent again blindly. */
export class SendError extends Error { constructor(public kind: SendErrorKind, message: string, public retryAfter?: number) { super(message); } }
export interface EmailAdapter {
  canReceive: boolean;
  test(): Promise<string>;
  send(m: Outgoing): Promise<{ providerId?: string; providerThreadId?: string; rfcId?: string }>;
  fetch(state: Row): Promise<{ messages: Incoming[]; state: Row }>;
  /** true = found, false = certainly not sent, null = cannot tell. */
  reconcile(rfcId: string): Promise<boolean | null>;
}

const TIMEOUT = 45_000;
async function http(url: string, init: RequestInit, sending = false): Promise<any> {
  let res: Response;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT), redirect: 'error' }); } catch (e: any) {
    const code = e.cause?.code ?? '';
    const before = ['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code);
    throw new SendError(sending && !before ? 'ambiguous' : 'retry', `Could not reach the provider (${code || e.message}).`);
  }
  const text = await res.text();
  let body: any = text; try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (res.ok) return body;
  const msg = `${res.status}: ${body?.error?.message ?? body?.error_description ?? body?.message ?? body?.Message ?? String(text).slice(0, 200)}`;
  const reason = body?.error?.errors?.[0]?.reason ?? '';
  if (res.status === 429 || /rateLimit|quota/i.test(reason)) throw new SendError('rate', msg, Number(res.headers.get('retry-after')) || undefined);
  if (res.status === 401 || (res.status === 400 && body?.error === 'invalid_grant') || res.status === 403) throw new SendError('auth', msg);
  if (res.status >= 500) throw new SendError(sending ? 'ambiguous' : 'retry', msg);
  throw new SendError('reject', msg);
}
function mime(m: Outgoing): Promise<Buffer> {
  return new Promise((ok, no) => new (MailComposer as any)({ from: m.from, to: m.to, replyTo: m.replyTo, subject: m.subject, html: m.html, text: m.text, messageId: m.messageId, inReplyTo: m.inReplyTo, references: m.references, headers: m.headers }).compile().build((e: Error | null, b: Buffer) => (e ? no(e) : ok(b))));
}

export async function parseMime(source: Buffer, extra: Partial<Incoming> = {}): Promise<Incoming | null> {
  const p = (await simpleParser(source, { skipImageLinks: true, maxHtmlLengthToParse: 2_000_000 } as any)) as unknown as ParsedMail;
  const from = normEmail(p.from?.value?.[0]?.address);
  if (!from) return null;
  const header = (k: string) => { const v = p.headers.get(k); return typeof v === 'string' ? v : v ? JSON.stringify(v) : ''; };
  const raw = source.toString('latin1');
  const text = p.text ?? '';
  let bounce: Incoming['bounce'];
  const report = /report-type="?delivery-status/i.test(raw.slice(0, 20_000));
  if (report || /^(mailer-daemon|postmaster)@/.test(from)) {
    const status = /^Status:\s*(\d)\.\d+\.\d+/im.exec(raw)?.[1], action = /^Action:\s*(\w+)/im.exec(raw)?.[1]?.toLowerCase();
    const rcpt = /^(?:Final|Original)-Recipient:\s*[^;]*;\s*<?([^\s>]+)/im.exec(raw)?.[1] ?? header('x-failed-recipients') ?? /<?([\w.+-]+@[\w.-]+\.\w+)>?/.exec(text.slice(0, 3000))?.[1];
    const ids = [...raw.matchAll(/^Message-ID:\s*(<[^>]+>)/gim)].map((x) => x[1]).filter((x) => x !== p.messageId);
    if (action !== 'delayed' && action !== 'delivered') bounce = { recipient: normEmail(rcpt), permanent: status ? status === '5' : action === 'failed' || report, originalId: ids.at(-1) };
  }
  const refs = Array.isArray(p.references) ? p.references : p.references ? [p.references] : [];
  return {
    rfcId: p.messageId ?? `<${newId('noid')}@local>`, inReplyTo: p.inReplyTo, references: refs, from, fromName: p.from?.value?.[0]?.name, to: (Array.isArray(p.to) ? p.to[0] : p.to)?.text ?? '',
    subject: p.subject ?? '', text, html: p.html || '', date: (p.date ?? new Date()).toISOString(),
    autoSubmitted: (header('auto-submitted') !== '' && header('auto-submitted') !== 'no') || !!header('x-autoreply') || /^(bulk|auto_reply|junk)$/i.test(header('precedence')), bounce, ...extra,
  };
}

/* ---------- SMTP + IMAP ---------- */
function smtp(a: Row): EmailAdapter {
  const c = a.config, secret = vault.get(a.workspace_id, a.secret_id);
  const transport = () => nodemailer.createTransport({ host: c.smtpHost, port: Number(c.smtpPort), secure: c.smtpSecurity === 'tls', requireTLS: c.smtpSecurity === 'starttls', ignoreTLS: c.smtpSecurity === 'none',
    auth: c.username ? { user: c.username, pass: secret.password } : undefined, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: TIMEOUT, disableFileAccess: true, disableUrlAccess: true } as any);
  const imap = () => new ImapFlow({ host: c.imapHost, port: Number(c.imapPort ?? 993), secure: c.imapSecurity !== 'starttls' && c.imapSecurity !== 'none', auth: { user: c.imapUsername || c.username, pass: secret.imapPassword || secret.password }, logger: false, connectionTimeout: 15_000, socketTimeout: 60_000 } as any);
  const withImap = async <T>(fn: (x: ImapFlow) => Promise<T>) => {
    const client = imap();
    client.on('error', () => {});
    try { await client.connect(); return await fn(client); } finally { try { await client.logout(); } catch { client.close(); } }
  };
  const explain = (e: any): SendError => {
    const code = String(e.code ?? ''), rc = Number(e.responseCode ?? 0), msg = String(e.response ?? e.message).slice(0, 300);
    if (code === 'EAUTH' || rc === 535 || rc === 534) return new SendError('auth', `The mail server refused the sign-in: ${msg}`);
    if (rc === 421 || rc === 450 || rc === 451 || rc === 452 || rc === 454) return new SendError('rate', msg);
    if (rc >= 500) return new SendError('reject', msg);
    if (rc >= 400) return new SendError('retry', msg);
    if (['EDNS', 'ENOTFOUND', 'ECONNREFUSED', 'ETLS'].includes(code) || e.command === 'CONN') return new SendError('retry', `Could not connect to ${c.smtpHost}: ${msg}`);
    return new SendError('ambiguous', `The connection broke while sending: ${msg}`);
  };
  return {
    canReceive: !!c.imapHost,
    async test() {
      try { await transport().verify(); } catch (e) { throw explain(e); }
      if (!c.imapHost) return 'Sending works. Add IMAP settings to receive replies.';
      try { await withImap(async (x) => { await x.status('INBOX', { uidNext: true }); }); } catch (e: any) { throw new SendError('auth', `Sending works, but the inbox could not be opened: ${e.responseText ?? e.message}`); }
      return 'Sending and receiving both work.';
    },
    async send(m) {
      const t = transport();
      try {
        const r = await t.sendMail({ from: m.from, to: m.to, replyTo: m.replyTo, subject: m.subject, html: m.html, text: m.text, messageId: m.messageId, inReplyTo: m.inReplyTo, references: m.references, headers: m.headers });
        return { providerId: r.messageId, rfcId: r.messageId };
      } catch (e) { throw explain(e); } finally { t.close(); }
    },
    fetch: (state) => withImap(async (x) => {
      const lock = await x.getMailboxLock('INBOX');
      try {
        const box = x.mailbox as any, validity = String(box.uidValidity);
        // First sync, or the server renumbered the mailbox: start from now and do not import old mail.
        if (!state.lastUid || state.uidValidity !== validity) return { messages: [], state: { uidValidity: validity, lastUid: box.uidNext - 1 } };
        const out: Incoming[] = [];
        let last = state.lastUid;
        for await (const msg of x.fetch(`${state.lastUid + 1}:*`, { uid: true, source: { maxLength: 5_000_000 } as any }, { uid: true })) {
          if (msg.uid <= state.lastUid) continue;
          last = Math.max(last, msg.uid);
          const p = msg.source && (await parseMime(msg.source, { providerId: String(msg.uid) }).catch(() => null));
          if (p) out.push(p);
          if (out.length >= 200) break;
        }
        return { messages: out, state: { uidValidity: validity, lastUid: last } };
      } finally { lock.release(); }
    }),
    async reconcile(rfcId) {
      if (!c.imapHost) return null;
      try {
        return await withImap(async (x) => {
          const sent = (await x.list()).find((b) => b.specialUse === '\\Sent');
          if (!sent) return null;
          const lock = await x.getMailboxLock(sent.path);
          // Many servers do not copy SMTP mail to Sent, so "absent" proves nothing.
          try { const r = await x.search({ header: { 'message-id': rfcId } }, { uid: true }); return Array.isArray(r) && r.length ? true : null; } finally { lock.release(); }
        });
      } catch { return null; }
    },
  };
}

/* ---------- OAuth (Google, Microsoft) ---------- */
export const OAUTH = {
  gmail: { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', scope: 'openid email https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly', extra: { access_type: 'offline', prompt: 'consent' } },
  microsoft: { auth: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', scope: 'offline_access User.Read Mail.Send Mail.Read', extra: { prompt: 'select_account' } },
} as const;
export const oauthRedirect = () => `${cfg.publicOrigin.replace('127.0.0.1', 'localhost')}/oauth/callback`;
export async function exchangeToken(provider: keyof typeof OAUTH, params: Record<string, string>) {
  const b = new URLSearchParams(Object.entries(params).filter(([, v]) => v));
  return http(OAUTH[provider].token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: b });
}
const refreshing = new Map<string, Promise<string>>();
async function accessToken(a: Row): Promise<string> {
  const s = vault.get(a.workspace_id, a.secret_id);
  if (s.access_token && s.expires_at > clock.now() + 60_000) return s.access_token;
  if (!s.refresh_token) throw new SendError('auth', 'Sign in again to reconnect this account.');
  const running = refreshing.get(a.id);
  if (running) return running;
  const p = (async () => {
    const t = await exchangeToken(a.provider, { grant_type: 'refresh_token', refresh_token: s.refresh_token, client_id: a.config.clientId, client_secret: s.client_secret });
    vault.put(a.workspace_id, { ...s, access_token: t.access_token, refresh_token: t.refresh_token ?? s.refresh_token, expires_at: clock.now() + t.expires_in * 1000 }, a.secret_id);
    return t.access_token as string;
  })().finally(() => refreshing.delete(a.id));
  refreshing.set(a.id, p);
  return p;
}
function gmail(a: Row): EmailAdapter {
  const base = `${a.config.apiBase ?? 'https://gmail.googleapis.com'}/gmail/v1/users/me`;
  const call = async (p: string, init: RequestInit = {}, sending = false) => http(base + p, { ...init, headers: { authorization: `Bearer ${await accessToken(a)}`, 'content-type': 'application/json' } }, sending);
  return {
    canReceive: true,
    async test() { const r = await call('/profile'); return `Connected to ${r.emailAddress}.`; },
    async send(m) {
      const r = await call('/messages/send', { method: 'POST', body: JSON.stringify({ raw: (await mime(m)).toString('base64url'), threadId: m.providerThreadId }) }, true);
      return { providerId: r.id, providerThreadId: r.threadId };
    },
    async fetch(state) {
      if (!state.historyId) return { messages: [], state: { historyId: (await call('/profile')).historyId } };
      const ids = new Set<string>();
      let page = '', last = state.historyId;
      try {
        do {
          const r = await call(`/history?startHistoryId=${state.historyId}&historyTypes=messageAdded&labelId=INBOX${page && `&pageToken=${page}`}`);
          for (const h of r.history ?? []) for (const x of h.messagesAdded ?? []) ids.add(x.message.id);
          last = r.historyId ?? last; page = r.nextPageToken ?? '';
        } while (page);
      } catch (e: any) {
        if (!String(e.message).startsWith('404')) throw e;
        // History expires after about a week offline. Recover from the last seven days instead.
        const r = await call('/messages?q=in:inbox%20newer_than:14d&maxResults=200');
        for (const x of r.messages ?? []) ids.add(x.id);
        last = (await call('/profile')).historyId;
      }
      const out: Incoming[] = [];
      for (const id of ids) {
        const r = await call(`/messages/${id}?format=raw`).catch((e) => { if (String(e.message).startsWith('404')) return null; throw e; });
        const p = r?.raw && (await parseMime(Buffer.from(r.raw, 'base64url'), { providerId: id, providerThreadId: r.threadId }).catch(() => null));
        if (p) out.push(p);
      }
      return { messages: out, state: { historyId: last } };
    },
    async reconcile(rfcId) {
      try { const r = await call(`/messages?q=${encodeURIComponent(`rfc822msgid:${rfcId.replace(/[<>]/g, '')}`)}`); return !!r.messages?.length; } catch { return null; }
    },
  };
}
function microsoft(a: Row): EmailAdapter {
  const base = `${a.config.apiBase ?? 'https://graph.microsoft.com'}/v1.0/me`;
  const call = async (p: string, init: RequestInit = {}, sending = false) => http(p.startsWith('http') ? p : base + p, { ...init, headers: { authorization: `Bearer ${await accessToken(a)}`, 'content-type': 'application/json', ...(init.headers as any) } }, sending);
  return {
    canReceive: true,
    async test() { const r = await call(''); return `Connected to ${r.mail ?? r.userPrincipalName}.`; },
    async send(m) { await call('/sendMail', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: (await mime(m)).toString('base64') }, true); return {}; },
    async fetch(state) {
      const since = state.since;
      if (!since) return { messages: [], state: { since: iso() } };
      const out: Incoming[] = [];
      let last = since, url: string | null = `/mailFolders/inbox/messages?$filter=receivedDateTime gt ${since}&$orderby=receivedDateTime asc&$select=id,conversationId,receivedDateTime&$top=50`;
      while (url && out.length < 200) {
        const r: any = await call(url);
        for (const x of r.value ?? []) {
          const res = await fetch(`${base}/messages/${x.id}/$value`, { headers: { authorization: `Bearer ${await accessToken(a)}` }, signal: AbortSignal.timeout(TIMEOUT) });
          if (res.status === 429 || res.status >= 500) throw new SendError('retry', `Microsoft answered ${res.status}`);
          const p = res.ok ? await parseMime(Buffer.from(await res.arrayBuffer()), { providerId: x.id, providerThreadId: x.conversationId }).catch(() => null) : null;
          if (p) out.push(p);
          last = x.receivedDateTime;
        }
        url = r['@odata.nextLink'] ?? null;
      }
      return { messages: out, state: { since: last } };
    },
    async reconcile(rfcId) {
      try { const r = await call(`/messages?$filter=internetMessageId eq '${encodeURIComponent(rfcId.replace(/'/g, "''"))}'&$select=id`); return !!r.value?.length; } catch { return null; }
    },
  };
}

/* ---------- transactional APIs ---------- */
function resend(a: Row): EmailAdapter {
  const key = vault.get(a.workspace_id, a.secret_id).apiKey, base = a.config.apiBase ?? 'https://api.resend.com';
  const call = (p: string, init: RequestInit = {}, sending = false) => http(base + p, { ...init, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(init.headers as any) } }, sending);
  return {
    canReceive: false,
    async test() { const r = await call('/domains'); const d = a.from_email.split('@')[1]; const ok = r.data?.some((x: any) => x.name === d && x.status === 'verified'); if (!ok) throw new SendError('reject', `${d} is not a verified domain in Resend.`); return `Connected, and ${d} is verified. Replies go to your reply-to address.`; },
    async send(m) {
      // Resend honours this key for 24 hours, so a retry after an ambiguous failure is safe.
      const r = await call('/emails', { method: 'POST', headers: { 'idempotency-key': m.idempotencyKey }, body: JSON.stringify({ from: `${m.from.name} <${m.from.address}>`, to: [m.to], reply_to: m.replyTo, subject: m.subject, html: m.html, text: m.text, headers: { ...m.headers, 'Message-ID': m.messageId, ...(m.inReplyTo ? { 'In-Reply-To': m.inReplyTo, References: m.references?.join(' ') } : {}) } }) }, true);
      return { providerId: r.id };
    },
    fetch: async (state) => ({ messages: [], state }), reconcile: async () => null,
  };
}
function postmark(a: Row): EmailAdapter {
  const key = vault.get(a.workspace_id, a.secret_id).apiKey, base = a.config.apiBase ?? 'https://api.postmarkapp.com';
  const call = (p: string, init: RequestInit = {}, sending = false) => http(base + p, { ...init, headers: { 'x-postmark-server-token': key, accept: 'application/json', 'content-type': 'application/json' } }, sending);
  return {
    canReceive: false,
    async test() { const r = await call('/server'); return `Connected to the Postmark server "${r.Name}". Replies go to your reply-to address.`; },
    async send(m) {
      const r = await call('/email', { method: 'POST', body: JSON.stringify({ From: `${m.from.name} <${m.from.address}>`, To: m.to, ReplyTo: m.replyTo, Subject: m.subject, HtmlBody: m.html, TextBody: m.text, MessageStream: a.config.stream || 'broadcast',
        Headers: Object.entries({ ...m.headers, 'Message-ID': m.messageId, ...(m.inReplyTo ? { 'In-Reply-To': m.inReplyTo } : {}) }).map(([Name, Value]) => ({ Name, Value })) }) }, true);
      return { providerId: r.MessageID };
    },
    fetch: async (state) => ({ messages: [], state }), reconcile: async () => null,
  };
}

/* ---------- sandbox ---------- */
/** Nothing leaves the computer. Replies and bounces are simulated from the inbox screen. */
function sandbox(a: Row): EmailAdapter {
  return {
    canReceive: true, test: async () => 'The sandbox never sends real email. Use it to try campaigns and workflows safely.',
    async send(m) {
      if (/^(retry|rate|auth|reject|ambiguous)\+/.test(m.to)) throw new SendError(m.to.split('+')[0] as SendErrorKind, 'Simulated failure');
      return { providerId: newId('sbx') };
    },
    async fetch(state) {
      const queue = (state.queue ?? []) as Incoming[];
      return { messages: queue, state: { queue: [] } };
    },
    reconcile: async () => db.scalar('SELECT 1 FROM email_accounts WHERE id=?', a.id) ? false : null,
  };
}
const ADAPTERS: Record<string, (a: Row) => EmailAdapter> = { smtp, gmail, microsoft, resend, postmark, sandbox };
export const EMAIL_PROVIDERS = Object.keys(ADAPTERS);
export function adapterFor(a: Row): EmailAdapter {
  const f = ADAPTERS[a.provider];
  if (!f) throw bad('Unknown email provider.');
  if (a.status === 'needs_credentials') throw new SendError('auth', 'Enter the credentials for this account again.');
  return f(a);
}
