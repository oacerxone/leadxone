import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { boot, clock, db, run, time, workspace, type Env } from './helper.ts';
import { detectHost, lookup, spfCheck } from '../src/server/services/domain.ts';
import { SEQUENCES, buildSequence, sequenceByKey } from '../src/shared/sequences.ts';
import { hostByKey } from '../src/shared/mailhosts.ts';

let env: Env, dns: Record<string, any> = {};
const t = time();
const none = () => Object.assign(new Error('none'), { code: 'ENODATA' });
beforeAll(async () => { env = await boot(); for (const k of ['txt', 'mx', 'ns'] as const) lookup[k] = async (n: string) => { const v = dns[`${k}:${n}`]; if (v === 'down') throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }); if (!v) throw none(); return v; }; });
afterAll(async () => { t.reset(); await env.stop(); });
beforeEach(() => { dns = { 'ns:firm.test': ['ada.ns.cloudflare.com'], 'mx:firm.test': ['aspmx.l.google.com'] }; });
const smtp = async (ws: string, email = 'anna@firm.test') => { const a = (await env.api('POST', `/w/${ws}/email-accounts`, { provider: 'smtp', name: 'Anna', from_email: email, config: { smtpHost: 'smtp.gmail.com', smtpPort: 587, host: 'google' }, secrets: { password: 'pw' } })).body; db.run("UPDATE email_accounts SET status='ready' WHERE id=?", a.id); return a.id as string; };

describe('finding the mail host', () => {
  it('recognises personal and business addresses', async () => {
    expect(await detectHost('me@gmail.com')).toMatchObject({ host: 'gmail', free: true, found: true });
    expect(await detectHost('anna@firm.test')).toMatchObject({ host: 'google', free: false, found: true });
    dns['mx:ms.test'] = ['ms-test.mail.protection.outlook.com']; expect(await detectHost('a@ms.test')).toMatchObject({ host: 'microsoft', provider: 'microsoft' });
    dns['mx:own.test'] = ['mx-in1.own.test']; expect(await detectHost('a@own.test')).toMatchObject({ host: 'other', found: false, smtp: { host: 'mail.own.test' } });
    // A look-alike must not be taken for Google.
    dns['mx:fake.test'] = ['notgoogle.com']; expect((await detectHost('a@fake.test')).host).toBe('other');
    expect(await detectHost('a@typo.test')).toMatchObject({ noMail: true });
    dns['mx:slow.test'] = 'down'; expect(await detectHost('a@slow.test')).toMatchObject({ offline: true, noMail: false });
    await expect(detectHost('nonsense')).rejects.toThrow('complete email address');
  });
});
describe('domain check', () => {
  it('suggests one SPF record that keeps what was there', () => {
    const g = hostByKey('google');
    expect(spfCheck([], g, '@').record).toMatchObject({ host: '@', value: 'v=spf1 include:_spf.google.com ~all' });
    expect(spfCheck(['v=spf1 include:mailgun.org -all'], g, '@')).toMatchObject({ status: 'warn', record: { value: 'v=spf1 include:mailgun.org include:_spf.google.com -all', replace: true } });
    expect(spfCheck(['v=spf1 include:_spf.google.com ~all'], g, '@').status).toBe('ok');
    expect(spfCheck(['v=spf1 a ~all', 'v=spf1 mx ~all'], g, '@').record!.value).toBe('v=spf1 a mx include:_spf.google.com ~all');
    expect(spfCheck(['v=spf1 include:_spf.google.com +all'], g, '@').record!.value).toBe('v=spf1 include:_spf.google.com ~all');
  });
  it('blocks a campaign from an unverified domain and allows it once verified', async () => {
    const { ws } = await workspace(env), account = await smtp(ws), check = async (b = {}) => (await env.api('POST', `/w/${ws}/email-accounts/${account}/domain`, b)).body;
    const c = (await env.api('POST', `/w/${ws}/campaigns`, { name: 'C', account_id: account, steps: [{ subject: 'a', html: '<p>b</p>', delay_hours: 0 }] })).body.id, issues = async () => (await env.api('GET', `/w/${ws}/campaigns/${c}/preflight`)).body.issues.filter((i: any) => /firm\.test/.test(i.message));
    expect(await issues()).toMatchObject([{ level: 'warning' }]);
    const bad = await check(); expect(bad.status).toBe('failed'); expect(bad.dns.name).toBe('Cloudflare'); expect(bad.checks.find((x: any) => x.key === 'dmarc').record).toMatchObject({ host: '_dmarc', value: 'v=DMARC1; p=none' });
    expect(await issues()).toMatchObject([{ level: 'error' }]);
    dns['txt:s9._domainkey.firm.test'] = ['v=DKIM1; k=rsa; p=MIIB'];
    expect((await check()).status).toBe('failed'); expect((await check({ selector: 's9' })).status).toBe('attention');
    dns['txt:firm.test'] = ['v=spf1 include:_spf.google.com ~all']; dns['txt:_dmarc.firm.test'] = ['v=DMARC1; p=none'];
    expect((await check()).status).toBe('ready'); expect(await issues()).toEqual([]);
    // A new domain needs its own check.
    await env.api('PUT', `/w/${ws}/email-accounts/${account}`, { provider: 'smtp', name: 'Anna', from_email: 'anna@other.test' });
    expect(db.get('SELECT domain_check FROM email_accounts WHERE id=?', account)!.domain_check).toBeNull();
  });
  it('does not call a record missing when the lookup failed, and handles subdomains', async () => {
    const { ws } = await workspace(env); let id = await smtp(ws);
    for (const n of ['firm.test', 'google._domainkey.firm.test', '_dmarc.firm.test']) dns[`txt:${n}`] = 'down';
    expect((await env.api('POST', `/w/${ws}/email-accounts/${id}/domain`, {})).body.status).toBe('unknown');
    dns = { 'ns:firm.test': ['x.test'], 'txt:_dmarc.firm.test': ['v=DMARC1; p=reject'] }; id = await smtp(ws, 'a@news.firm.test');
    const r = (await env.api('POST', `/w/${ws}/email-accounts/${id}/domain`, {})).body;
    expect(r.checks.find((x: any) => x.key === 'spf').record.host).toBe('news'); expect(r.checks.find((x: any) => x.key === 'dmarc').status).toBe('ok');
  });
  it('warns when replies cannot be noticed', async () => {
    const { ws, account } = await workspace(env), id = await smtp(ws), steps = [0, 24].map((delay_hours) => ({ subject: 'a', html: '<p>b</p>', delay_hours }));
    const warned = async (account_id: string) => { const c = (await env.api('POST', `/w/${ws}/campaigns`, { name: 'C', account_id, steps })).body.id; return (await env.api('GET', `/w/${ws}/campaigns/${c}/preflight`)).body.issues.some((i: any) => /cannot read replies/.test(i.message)); };
    expect(await warned(account)).toBe(false); expect(await warned(id)).toBe(true);
    await env.api('PUT', `/w/${ws}/email-accounts/${id}`, { provider: 'smtp', name: 'A', from_email: 'anna@firm.test', config: { imapHost: 'imap.gmail.com' } });
    expect(await warned(id)).toBe(false);
  });
  it('keeps workspaces apart', async () => {
    const a = await workspace(env), b = await workspace(env), id = await smtp(a.ws);
    expect((await env.api('POST', `/w/${b.ws}/email-accounts/${id}/domain`, {})).status).toBe(404);
  });
});
describe('ready-made sequences', () => {
  it('fills every sequence without leftovers', async () => {
    for (const s of SEQUENCES) for (const all of [true, false]) {
      const r = buildSequence(s, Object.fromEntries(s.questions.filter((q) => all || !q.optional).map((q) => [q.key, q.example])));
      expect(r.missing).toEqual([]); expect(JSON.stringify(r.steps)).not.toMatch(/\[\[|undefined|\.\.</); expect(r.steps.every((x) => x.subject && x.html.length > 60)).toBe(true);
    }
  });
  it('treats answers as plain text', () => {
    const s = sequenceByKey('quote')!, r = buildSequence(s, { offer: '<script>x</script>{{contact.email}}', benefit: 'b' });
    expect(r.steps[0].html).toContain('&lt;script&gt;'); expect(r.steps[0].html).not.toContain('{{contact.email}}');
    expect(buildSequence(sequenceByKey('welcome')!, { offer: 'a', benefit: 'b', question: 'c', link: 'javascript:alert(1)' }).missing).toHaveLength(1);
  });
  it('creates a draft and says what is missing', async () => {
    const { ws, account } = await workspace(env);
    expect((await env.api('POST', `/w/${ws}/campaigns/from-sequence`, { sequence: 'quote', answers: {} })).status).toBe(400);
    const c = (await env.api('POST', `/w/${ws}/campaigns/from-sequence`, { sequence: 'quote', account_id: account, answers: { offer: 'the roof', benefit: 'we tidy up' } })).body;
    expect(c.status).toBe('draft'); expect(c.steps).toHaveLength(3); expect(c.steps[2].html).not.toContain('valid until');
  });
  it('runs from draft to last email, stops for replies and lets later enquiries join', async () => {
    const { ws, account } = await workspace(env), day = 24 * 36e5;
    for (const n of ['a', 'b']) await env.api('POST', `/w/${ws}/contacts`, { email: `${n}@x.test`, first_name: n, tags: ['enquiry'] });
    const form = (await env.api('POST', `/w/${ws}/forms`, { name: 'Contact', fields: [{ key: 'email', label: 'Email', type: 'email', required: true }] })).body;
    const enquire = (email: string) => env.as('')('POST', `/public/forms/${form.key}`, JSON.stringify({ data: { email }, elapsed: 9000 }), { 'content-type': 'text/plain', origin: 'https://site.example' });
    const c = (await env.api('POST', `/w/${ws}/campaigns/from-sequence`, { sequence: 'welcome', account_id: account, audience: { tag: 'enquiry' }, join: { on: 'form', formId: form.id }, answers: { offer: 'kitchens', benefit: 'one price', question: 'When?' } })).body, url = `/w/${ws}/campaigns/${c.id}`;
    expect(c.feeders).toMatchObject([{ status: 'draft' }]);
    const sent = (email: string) => db.all("SELECT m.id FROM messages m JOIN contacts k ON k.id=m.contact_id WHERE m.campaign_id=? AND m.direction='out' AND m.status='sent' AND k.email=? ORDER BY m.created_at", c.id, email);
    const pre = (await env.api('GET', `${url}/preflight`)).body; expect(pre.ready, JSON.stringify(pre.issues)).toBe(true);
    await run(10); expect(sent('a@x.test')).toHaveLength(0);
    expect((await env.api('POST', `${url}/approve`, { hash: pre.hash })).status).toBe(200);
    await t.advance(60_000, 5000); expect(sent('a@x.test')).toHaveLength(1);
    // Not published yet, so nobody is added behind the user's back.
    expect((await enquire('early@x.test')).body.ok).toBe(true); await run(10); expect(sent('early@x.test')).toHaveLength(0);
    const w = (await env.api('GET', `/w/${ws}/workflows/${c.feeders[0].id}`)).body, live = await env.api('POST', `/w/${ws}/workflows/${w.id}/publish`, { expectUpdatedAt: w.updated_at });
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    await enquire('late@x.test'); await run(10); await t.advance(60_000, 5000); expect(sent('late@x.test')).toHaveLength(1);
    await env.api('POST', `/w/${ws}/messages/${sent('b@x.test')[0].id}/simulate`, { text: 'Please call me tomorrow.' });
    await t.advance(8 * day, 2 * 36e5);
    expect(sent('a@x.test')).toHaveLength(3); expect(sent('late@x.test')).toHaveLength(3); expect(sent('b@x.test')).toHaveLength(1);
    // It stays open for the next enquiry.
    expect((await env.api('GET', url)).body.status).toBe('active');
  }, 30_000);
  it('can start with nobody when new enquiries join', async () => {
    const { ws, account } = await workspace(env), make = async (join?: object) => (await env.api('POST', `/w/${ws}/campaigns/from-sequence`, { sequence: 'welcome', account_id: account, join, answers: { offer: 'a', benefit: 'b', question: 'c' } })).body.id, pre = async (id: string) => (await env.api('GET', `/w/${ws}/campaigns/${id}/preflight`)).body;
    expect((await pre(await make())).ready).toBe(false);
    const id = await make({ on: 'form' }), p = await pre(id); expect(p.ready, JSON.stringify(p.issues)).toBe(true);
    expect(p.firstAt).toBeNull();
    await env.api('PATCH', `/w/${ws}`, { limits: { window: { days: [new Date(clock.now() + 2 * 864e5).getUTCDay() || 7], start: '09:00', end: '17:00' } } });
    expect((await pre(id)).firstAt).toMatch(/T09:00/); await env.api('PATCH', `/w/${ws}`, { limits: { window: null } });
    await env.api('POST', `/w/${ws}/campaigns/${id}/approve`, { hash: p.hash }); await run(10);
    expect((await env.api('GET', `/w/${ws}/campaigns/${id}`)).body.status).toBe('active');
    const b = await workspace(env); expect((await env.api('POST', `/w/${b.ws}/campaigns/from-sequence`, { sequence: 'welcome', join: { on: 'form', formId: 'form_other' }, answers: { offer: 'a', benefit: 'b', question: 'c' } })).status).toBe(404);
  });
});
