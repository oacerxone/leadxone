import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { boot, db, run, time, workspace, type Env } from './helper.ts';
import { parseMime } from '../src/server/providers/email.ts';
import { processIncoming } from '../src/server/services/inbox.ts';
import { classifyText } from '../src/server/services/classify.ts';
import { cleanIncoming, reconcileUnknown } from '../src/server/services/email.ts';

let env: Env;
const t = time();
beforeAll(async () => { env = await boot(); });
afterAll(async () => { t.reset(); await env.stop(); });
afterEach(() => { for (const c of db.all("SELECT id FROM campaigns WHERE status='active'")) db.run("UPDATE campaigns SET status='paused' WHERE id=?", c.id); });

const contacts = async (ws: string, n: number, extra = {}) => { for (let i = 0; i < n; i++) await env.api('POST', `/w/${ws}/contacts`, { email: `p${i}@people.test`, first_name: `P${i}`, tags: ['all'], ...extra }); };
async function campaign(ws: string, account: string, o: any = {}) {
  const c = (await env.api('POST', `/w/${ws}/campaigns`, { name: 'Hello', account_id: account, audience: { tag: 'all' }, steps: [{ subject: 'Hi {{contact.first_name|there}}', html: '<p>For {{contact.first_name|you}}</p>', delay_hours: 0 }, { subject: 'x', html: '<p>Second</p>', delay_hours: 48 }], ...o })).body;
  return c.id as string;
}
async function approve(ws: string, id: string, extra = {}) { const p = (await env.api('GET', `/w/${ws}/campaigns/${id}/preflight`)).body; return env.api('POST', `/w/${ws}/campaigns/${id}/approve`, { hash: p.hash, ...extra }); }
const outbox = (ws: string, where = '1=1') => db.all(`SELECT * FROM messages WHERE workspace_id=? AND direction='out' AND ${where} ORDER BY created_at, rowid`, ws);

describe('campaign approval', () => {
  it('sends nothing until a person approves exactly what they saw', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 2);
    const id = await campaign(ws, account), { token } = (await env.api('POST', '/tokens', { name: 'Agent', scopes: ['read', 'leads', 'draft', 'execute'], workspaces: [ws] })).body, agent = env.as(token);
    const p = (await agent('GET', `/w/${ws}/campaigns/${id}/preflight`)).body;
    expect((await agent('POST', `/w/${ws}/campaigns/${id}/approve`, { hash: p.hash })).status).toBe(403);
    expect((await agent('POST', `/w/${ws}/campaigns/${id}/request-approval`)).status).toBe(200);
    await run(20);
    expect(outbox(ws)).toHaveLength(0);
    expect((await env.api('GET', `/w/${ws}/approvals`)).body).toHaveLength(1);
    // The agent edits it after the person looked: the old approval must not fit.
    await agent('PUT', `/w/${ws}/campaigns/${id}`, { steps: [{ subject: 'Changed', html: '<p>Other</p>', delay_hours: 0 }] });
    expect((await env.api('POST', `/w/${ws}/campaigns/${id}/approve`, { hash: p.hash })).status).toBe(409);
    expect((await env.api('GET', `/w/${ws}/approvals`)).body).toHaveLength(0);
    expect((await approve(ws, id)).status).toBe(200);
    expect((await agent('PUT', `/w/${ws}/campaigns/${id}`, { name: 'x' })).status).toBe(400);
  });
  it('puts the first account into open template drafts, and only there', async () => {
    const ws = (await env.api('POST', '/workspaces', { name: 'Drafts', industry: 'general' })).body.id;
    const add = async () => (await env.api('POST', `/w/${ws}/email-accounts`, { provider: 'sandbox', name: 'Box', from_email: 'box@out.test' })).body.id;
    const first = await add(), used = () => db.all('SELECT draft FROM workflows WHERE workspace_id=?', ws).flatMap((w) => w.draft.nodes.map((n: any) => n.config?.accountId).filter(Boolean));
    expect(new Set(used())).toEqual(new Set([first]));
    expect(db.scalar('SELECT account_id FROM campaigns WHERE workspace_id=?', ws)).toBe(first);
    await add();
    expect(new Set(used())).toEqual(new Set([first]));
  });
  it('asks for the passcode when one is set', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 1);
    const id = await campaign(ws, account), { hash } = (await env.api('GET', `/w/${ws}/campaigns/${id}/preflight`)).body;
    await env.api('PUT', '/system/passcode', { next: 'open sesame' });
    expect((await env.api('POST', `/w/${ws}/campaigns/${id}/approve`, { hash })).body.code).toBe('passcode_required');
    expect((await env.api('POST', `/w/${ws}/campaigns/${id}/approve`, { hash }, { 'x-passcode': 'wrong' })).status).toBe(403);
    expect((await env.api('POST', `/w/${ws}/campaigns/${id}/approve`, { hash }, { 'x-passcode': 'open sesame' })).status).toBe(200);
    expect((await env.api('PUT', '/system/passcode', { next: null })).status).toBe(403);
    await env.api('PUT', '/system/passcode', { current: 'open sesame', next: null });
  });
  it('blocks incomplete campaigns and enforces extra review for regulated industries', async () => {
    const { ws, account } = await workspace(env, { industry: 'pharma', profile: { timezone: 'UTC' } }); await contacts(ws, 1);
    const id = await campaign(ws, account);
    expect((await env.api('GET', `/w/${ws}/campaigns/${id}/preflight`)).body.issues.some((i: any) => /postal address/.test(i.message))).toBe(true);
    await env.api('PATCH', `/w/${ws}`, { profile: { address: 'Plot 9' } });
    const consent = db.get('SELECT compliance FROM workspaces WHERE id=?', ws)!.compliance;
    if (consent.consentMode === 'opt_in') for (const c of db.all('SELECT id FROM contacts WHERE workspace_id=?', ws)) await env.api('POST', `/w/${ws}/contacts/${c.id}/consent`, { status: 'granted', basis: 'Signed form' });
    expect((await approve(ws, id)).body.error).toMatch(/regulated/);
    expect((await approve(ws, id, { reviewer: 'Dr. Iyer', audienceConfirmed: true })).status).toBe(200);
  });
});

describe('sending', () => {
  it('delivers a sequence once, in order and in one conversation', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 3);
    await approve(ws, await campaign(ws, account));
    await t.advance(10 * 60_000);
    expect(outbox(ws).map((m) => [m.subject, m.status])).toEqual([['Hi P0', 'sent'], ['Hi P1', 'sent'], ['Hi P2', 'sent']]);
    await t.advance(47 * 36e5, 36e5);
    expect(outbox(ws)).toHaveLength(3);
    await t.advance(2 * 36e5, 10 * 60_000);
    const all = outbox(ws);
    expect(all).toHaveLength(6);
    const [first, second] = all.filter((m) => m.to_email === 'p1@people.test');
    expect(second).toMatchObject({ thread_id: first.thread_id, in_reply_to: first.rfc_id, subject: 'Re: Hi P1' });
    await run(10);
    expect(db.get('SELECT status FROM campaigns WHERE workspace_id=?', ws)!.status).toBe('completed');
  });
  it('respects the daily limit and the gap, also after a long pause', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 12);
    await env.api('PUT', `/w/${ws}/email-accounts/${account}`, { provider: 'sandbox', name: 'S', from_email: 'me@acme.test', daily_limit: 5, min_gap_seconds: 120 });
    await approve(ws, await campaign(ws, account, { steps: [{ subject: 'One', html: '<p>x</p>', delay_hours: 0 }] }));
    t.jump(40 * 36e5); // the computer was off
    await run(40);
    expect(outbox(ws, "status='sent'")).toHaveLength(1);
    await t.advance(60 * 60_000);
    const sent = outbox(ws, "status='sent'").map((m) => Date.parse(m.sent_at)).sort();
    expect(sent).toHaveLength(5);
    for (let i = 1; i < sent.length; i++) expect(sent[i] - sent[i - 1]).toBeGreaterThanOrEqual(120_000);
    // Nothing is allowed for most of a day, so that part passes in larger steps.
    await t.advance(22 * 36e5, 60 * 60_000); expect(outbox(ws, "status='sent'").length).toBe(5);
    await t.advance(3 * 36e5, 5 * 60_000);
    expect(outbox(ws, "status='sent'").length).toBe(10);
  });
  it('waits for the sending window in the recipient’s time zone', async () => {
    const { ws, account } = await workspace(env);
    t.set('2027-03-03T12:00:00Z'); // Wednesday
    await env.api('POST', `/w/${ws}/contacts`, { email: 'ny@people.test', tags: ['all'], timezone: 'America/New_York' });
    await env.api('POST', `/w/${ws}/contacts`, { email: 'in@people.test', tags: ['all'], timezone: 'Asia/Kolkata' });
    await approve(ws, await campaign(ws, account, { schedule: { recipientZone: true, window: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' } }, steps: [{ subject: 'a', html: '<p>b</p>', delay_hours: 0 }] }));
    await t.advance(60 * 60_000, 5 * 60_000);
    expect(outbox(ws).map((m) => m.to_email)).toEqual(['in@people.test']);
    await t.advance(70 * 60_000, 5 * 60_000);
    const ny = outbox(ws).find((m) => m.to_email === 'ny@people.test');
    expect(ny!.sent_at >= '2027-03-03T14:00').toBe(true);
  });
  it('uses the workspace hours when a campaign has none, and follows a change of those hours', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 1);
    t.set('2027-03-03T03:00:00Z'); // 03:00, before the window opens
    const hours = (start: string, end: string) => env.api('PATCH', `/w/${ws}`, { limits: { window: { days: [1, 2, 3, 4, 5, 6, 7], start, end } } });
    await hours('09:00', '18:00');
    await approve(ws, await campaign(ws, account, { schedule: { window: null } }));
    await t.advance(60 * 60_000, 5 * 60_000);
    expect(outbox(ws).length).toBe(0);
    await hours('00:00', '23:59');
    await t.advance(20 * 60_000, 5 * 60_000);
    expect(outbox(ws).length).toBe(1);
  });
  it('checks suppression again at the moment of sending', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 2);
    await env.api('PUT', `/w/${ws}/email-accounts/${account}`, { provider: 'sandbox', name: 'S', from_email: 'me@acme.test', min_gap_seconds: 3600 });
    await approve(ws, await campaign(ws, account));
    await run(5);
    // Queue directly, as if it had passed every earlier check.
    const c = db.get("SELECT * FROM contacts WHERE workspace_id=? AND email='p1@people.test'", ws)!;
    const { queueMessage } = await import('../src/server/services/email.ts');
    const m = queueMessage(ws, { kind: 'workflow', account: db.get('SELECT * FROM email_accounts WHERE id=?', account)!, contact: c, subject: 's', html: '<p>h</p>', idempotencyKey: `race-${ws}` });
    db.run("INSERT INTO suppressions VALUES('sup_race',?,'email','p1@people.test','unsubscribe','test','now')", ws);
    await t.advance(3 * 36e5, 30 * 60_000);
    expect(db.get('SELECT status,error FROM messages WHERE id=?', m.id)).toEqual({ status: 'cancelled', error: 'On the do-not-email list' });
    expect(outbox(ws, "to_email='p1@people.test' AND status='sent'")).toHaveLength(0);
  });
  it('retries temporary failures but never resends when the outcome is unknown', async () => {
    const { ws, account } = await workspace(env);
    for (const e of ['retry+a@x.test', 'ambiguous+b@x.test', 'reject+c@x.test']) await env.api('POST', `/w/${ws}/contacts`, { email: e, tags: ['all'] });
    await approve(ws, await campaign(ws, account, { steps: [{ subject: 'a', html: '<p>b</p>', delay_hours: 0 }] }));
    await t.advance(5 * 60_000, 20_000);
    const by = Object.fromEntries(outbox(ws).map((m) => [m.to_email.split('+')[0], m]));
    expect(by.reject.status).toBe('failed');
    expect(by.retry).toMatchObject({ status: 'queued' }); expect(by.retry.attempts).toBeGreaterThan(1);
    // The sandbox knows it was not sent. With a provider that cannot tell, it stays for a person.
    db.run("UPDATE email_accounts SET provider='resend' WHERE id=?", account);
    db.run("UPDATE messages SET status='unknown', sent_at=created_at WHERE id=?", by.ambiguous.id);
    await reconcileUnknown();
    expect(db.get('SELECT status FROM messages WHERE id=?', by.ambiguous.id)!.status).toBe('unknown');
    expect(db.scalar("SELECT count(*) FROM notifications WHERE dedupe_key=?", `unk:${by.ambiguous.id}`)).toBe(1);
    expect((await env.api('POST', `/w/${ws}/messages/${by.ambiguous.id}/resolve`, { wasSent: true })).status).toBe(200);
    db.run("UPDATE messages SET status='cancelled' WHERE workspace_id=? AND status='queued'", ws);
    db.run("UPDATE email_accounts SET status='needs_credentials' WHERE id=?", account);
  });
  it('stops everything with the emergency stop, and only a person can lift it', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 2);
    const { token } = (await env.api('POST', '/tokens', { name: 'A', scopes: ['execute'], workspaces: null })).body, agent = env.as(token);
    expect((await agent('POST', '/system/stop')).status).toBe(200);
    await approve(ws, await campaign(ws, account)); await run(10);
    expect(outbox(ws)).toHaveLength(0);
    expect((await agent('POST', '/system/resume')).status).toBe(403);
    await env.api('POST', '/system/resume'); await t.advance(60_000, 5000);
    expect(outbox(ws, "status='sent'")).toHaveLength(2);
  });
});

describe('replies', () => {
  it('stops the sequence, classifies and updates the lead', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 3);
    await approve(ws, await campaign(ws, account)); await t.advance(60_000, 5000);
    const [a, b, c] = outbox(ws, "status='sent'");
    const r = (await env.api('POST', `/w/${ws}/messages/${a.id}/simulate`, { text: 'Sounds good, please call me tomorrow.' })).body;
    await env.api('POST', `/w/${ws}/messages/${b.id}/simulate`, { text: 'unsubscribe' });
    await env.api('POST', `/w/${ws}/messages/${c.id}/simulate`, { text: 'user unknown', kind: 'bounce' });
    const th = (await env.api('GET', `/w/${ws}/threads/${r.threadId}`)).body;
    expect(th).toMatchObject({ classification: 'interested', unread: 1, contact: { lifecycle: 'interested' } });
    const state = Object.fromEntries(db.all('SELECT c.email, e.status, c.consent, c.email_status FROM enrollments e JOIN contacts c ON c.id=e.contact_id WHERE e.workspace_id=?', ws).map((x) => [x.email.slice(0, 2), x]));
    expect(state.p0.status).toBe('replied');
    expect(state.p1).toMatchObject({ status: 'unsubscribed', consent: 'withdrawn' });
    expect(state.p2).toMatchObject({ status: 'bounced', email_status: 'bounced' });
    await t.advance(72 * 36e5, 2 * 36e5);
    expect(outbox(ws)).toHaveLength(3);
    const s = (await env.api('GET', `/w/${ws}/campaigns`)).body[0].stats;
    expect(s).toMatchObject({ contacted: 3, replied: 2, positive: 1, unsubscribed: 1, bounced: 1, simulated: true });
    // Sandbox traffic never counts as results.
    const now = Date.now() + 400 * 864e5, an = (await env.api('GET', `/w/${ws}/analytics?from=2020-01-01T00:00:00Z&to=${new Date(now).toISOString()}`)).body;
    expect(an.metrics.find((m: any) => m.key === 'sent').value).toBe(0);
    expect(an.sandbox).toBe(3);
  });
  it('turns an agent’s reply into a draft that waits for approval', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 1);
    await approve(ws, await campaign(ws, account)); await t.advance(30_000, 5000);
    const { threadId } = (await env.api('POST', `/w/${ws}/messages/${outbox(ws)[0].id}/simulate`, { text: 'What does it cost?' })).body;
    const { token } = (await env.api('POST', '/tokens', { name: 'Codex', scopes: ['read', 'leads', 'draft', 'execute'], workspaces: null })).body, agent = env.as(token);
    const d = (await agent('POST', `/w/${ws}/threads/${threadId}/reply`, { html: '<p>It costs 10.</p>', key: 'agent-key-1' })).body;
    expect(d.status).toBe('draft');
    expect((await agent('POST', `/w/${ws}/messages/${d.id}/decide`, { approve: true })).status).toBe(403);
    await t.advance(60_000, 5000);
    expect(db.get('SELECT status FROM messages WHERE id=?', d.id)!.status).toBe('draft');
    await env.api('POST', `/w/${ws}/messages/${d.id}/decide`, { approve: true, html: '<p>It costs 12.</p>' });
    await t.advance(30_000, 5000);
    const m = db.get('SELECT status,text,ai_generated FROM messages WHERE id=?', d.id)!;
    expect(m).toMatchObject({ status: 'sent', ai_generated: 1 }); expect(m.text).toContain('12');
    // The same key twice is one email.
    const one = await env.api('POST', `/w/${ws}/threads/${threadId}/reply`, { html: '<p>a</p>', key: 'same-key-1' }), two = await env.api('POST', `/w/${ws}/threads/${threadId}/reply`, { html: '<p>a</p>', key: 'same-key-1' });
    expect(one.body.id).toBe(two.body.id);
  });
  it('classifies common answers cautiously', () => {
    const cases: [string, string][] = [['Yes please, tell me when we can talk', 'interested'], ['Can you send the price list?', 'quotation'], ['Please share more details and a brochure', 'info_request'], ['Not interested, thanks', 'not_interested'], ['please remove me', 'unsubscribe'], ['STOP', 'unsubscribe'], ['I am out of office until Monday', 'out_of_office'], ['Forwarding to Ravi', 'manual_review'],
      ['Hmm.\n\nOn Mon, Jan 1 2027 at 9:00, Me <me@x.test> wrote:\n> Interested in a quote? unsubscribe', 'manual_review']];
    for (const [text, c] of cases) expect([text, classifyText('Re: Hi', text)]).toEqual([text, c]);
  });
  it('matches a reply by its headers even from another address, and reads bounce reports', async () => {
    const { ws, account } = await workspace(env); await contacts(ws, 2);
    await approve(ws, await campaign(ws, account)); await t.advance(60_000, 5000);
    const a = db.get('SELECT * FROM email_accounts WHERE id=?', account)!, [m, n] = outbox(ws, "status='sent'");
    const mail = (await parseMime(Buffer.from(`From: Personal <other@home.test>\r\nTo: me@acme.test\r\nSubject: Re: Hi\r\nMessage-ID: <r1@home.test>\r\nIn-Reply-To: ${m.rfc_id}\r\nContent-Type: text/html\r\n\r\n<p>Interested!</p><script>alert(1)</script><img src="https://t.test/p.gif">`)))!;
    const saved = processIncoming(a, mail)!;
    expect(saved.contact_id).toBe(m.contact_id);
    expect(saved.html).not.toMatch(/script|t\.test/);
    expect(processIncoming(a, mail)).toBeNull();
    const dsn = (await parseMime(Buffer.from(`From: MAILER-DAEMON@mx.test\r\nTo: me@acme.test\r\nSubject: Undelivered\r\nMessage-ID: <d1@mx.test>\r\nContent-Type: multipart/report; report-type=delivery-status; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nFailed\r\n--b\r\nContent-Type: message/delivery-status\r\n\r\nReporting-MTA: dns; mx.test\r\n\r\nFinal-Recipient: rfc822; ${n.to_email}\r\nAction: failed\r\nStatus: 5.1.1\r\n\r\n--b\r\nContent-Type: message/rfc822\r\n\r\nMessage-ID: ${n.rfc_id}\r\nSubject: Hi\r\n\r\nx\r\n--b--\r\n`)))!;
    expect(dsn.bounce).toMatchObject({ permanent: true, recipient: n.to_email, originalId: n.rfc_id });
    processIncoming(a, dsn);
    expect(db.get('SELECT status FROM messages WHERE id=?', n.id)!.status).toBe('bounced');
  });
  it('strips active content from received mail', () => {
    const h = cleanIncoming('<a href="javascript:alert(1)" onclick="x()">a</a><form action="https://e"><input></form><style>*{}</style><iframe src="x"></iframe><b>ok</b>');
    expect(h).not.toMatch(/javascript|onclick|<form|<iframe|<style|<input/); expect(h).toContain('<b>ok</b>');
  });
});

describe('a real SMTP server', () => {
  it('receives well-formed mail with unsubscribe headers and no invented recipients', async () => {
    const got: { to: string[]; mail: any }[] = [];
    const server = new SMTPServer({ authOptional: true, disabledCommands: ['STARTTLS'], allowInsecureAuth: true, onAuth: (a, _s, cb) => (a.password === 'pw' ? cb(null, { user: 'u' }) : cb(new Error('bad login'))),
      onRcptTo: (r, _s, cb) => (r.address.startsWith('nobody') ? cb(Object.assign(new Error('550 5.1.1 user unknown mailbox'), { responseCode: 550 })) : cb()),
      onData: (s, ses, cb) => { simpleParser(s as any).then((mail) => { got.push({ to: ses.envelope.rcptTo.map((r) => r.address), mail }); cb(); }, cb as any); } });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.server.address() as any).port, { ws } = await workspace(env);
    const save = (password: string, id?: string) => env.api(id ? 'PUT' : 'POST', `/w/${ws}/email-accounts${id ? `/${id}` : ''}`, { provider: 'smtp', name: 'Local', from_name: 'Acme', from_email: 'me@acme.test', min_gap_seconds: 1, config: { smtpHost: '127.0.0.1', smtpPort: port, smtpSecurity: 'none', username: 'u' }, secrets: { password } });
    const a = (await save('nope')).body;
    expect((await env.api('POST', `/w/${ws}/email-accounts/${a.id}/test`)).body).toMatchObject({ ok: false });
    await save('pw', a.id);
    expect((await env.api('POST', `/w/${ws}/email-accounts/${a.id}/test`)).body).toMatchObject({ ok: true });
    await env.api('POST', `/w/${ws}/contacts`, { email: 'real@people.test', first_name: 'Réa\r\nBcc: x@y.test', tags: ['all'] });
    await env.api('POST', `/w/${ws}/contacts`, { email: 'nobody@people.test', tags: ['all'] });
    await approve(ws, await campaign(ws, a.id, { steps: [{ subject: 'Hi {{contact.first_name}}', html: '<p>Hello {{contact.first_name|friend}}</p>', delay_hours: 0 }] }));
    for (let i = 0; i < 20; i++) { t.jump(3000); await run(5); await new Promise((r) => setTimeout(r, 30)); }
    expect(got).toHaveLength(1);
    expect(got[0].to).toEqual(['real@people.test']);
    expect(got[0].mail.headers.get('list')?.unsubscribe?.mail).toContain('me@acme.test');
    expect(got[0].mail.headers.has('bcc')).toBe(false);
    expect(got[0].mail.text).toContain('1 Main Street');
    expect(db.get("SELECT email_status FROM contacts WHERE workspace_id=? AND email='nobody@people.test'", ws)!.email_status).toBe('invalid');
    const m = db.get("SELECT rfc_id,simulated FROM messages WHERE workspace_id=? AND status='sent'", ws)!;
    expect(got[0].mail.messageId).toBe(m.rfc_id); expect(m.simulated).toBe(0);
    await env.api('POST', `/w/${ws}/email-test`, { to: 'me@acme.test', accountId: a.id, subject: 'Try', html: '<p>Dear {{contact.first_name}}</p>' });
    for (let i = 0; i < 10 && got.length < 2; i++) { t.jump(3000); await run(5); await new Promise((r) => setTimeout(r, 30)); }
    expect(got[1].mail.subject).toBe('[Test] Try'); expect(got[1].mail.text).toContain('Dear Sam');
    await new Promise<void>((r) => server.close(() => r()));
  });
});
