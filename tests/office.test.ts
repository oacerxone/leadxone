import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { boot, db, run, time, workspace, type Env } from './helper.ts';
import { docx, fromMarkdown, picture, xlsx } from '../src/server/office.ts';
import { parseFile } from '../src/server/services/import.ts';
import { net, resolveSheet } from '../src/server/services/sheets.ts';
import { safeDownload } from '../src/server/engine/http.ts';
import { endpoints } from '../src/server/services/google.ts';
import { brandedEmail, textOn } from '../src/shared/brand.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const part = (b: Buffer, name: string) => strFromU8(unzipSync(b)[name]);
const form = (name: string, data: Buffer) => { const b = 'xxbound'; return { payload: Buffer.concat([Buffer.from(`--${b}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]), headers: { 'content-type': `multipart/form-data; boundary=${b}` } }; };
let env: Env, t: ReturnType<typeof time>;
beforeAll(async () => { env = await boot(); t = time(); });
afterEach(() => { net.download = safeDownload; });
afterAll(async () => { t.reset(); await env.stop(); });
const agent = async (ws: string, scopes: string[]) => env.as((await env.api('POST', '/tokens', { name: 'Agent', scopes, workspaces: [ws] })).body.token);

describe('Office files', () => {
  it('writes a workbook that reads back the same, with safe names and characters', async () => {
    const b = xlsx([{ name: 'Leads: 2026/27 [a very long name here]', columns: ['Name', 'Amount'], rows: [['=1+1 & <b>"é😀"\u0001', 12.5], [null, 3], [' spaced ', true]] }, { name: 'leads  2026 27  a very long name here', columns: ['A'], rows: [] }]);
    const p = await parseFile('x.xlsx', b);
    expect(p.headers).toEqual(['Name', 'Amount']);
    expect(p.rows[0]).toEqual(['=1+1 & <b>"é😀"', '12.5']);
    const names = [...part(b, 'xl/workbook.xml').matchAll(/<sheet name="([^"]*)"/g)].map((m) => m[1]);
    expect(names.every((n) => n.length <= 31 && !/[[\]:*?/\\]/.test(n))).toBe(true);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(2);
    expect(part(b, 'xl/worksheets/sheet1.xml')).not.toContain('<f>');
  });
  it('writes a document with tables, numbered lists and a logo', () => {
    const blocks = fromMarkdown('# Plan\n\nHello **you** and [site](https://a.test)\n\n1. one\n2. two\n\ntext\n\n1. again\n\n| A | B |\n|---|---|\n| 1 | x \\| y |\n\n- a\n- b');
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'text', 'bullets', 'text', 'bullets', 'table', 'bullets']);
    const b = docx({ title: 'T & <x>', blocks, logo: picture(PNG) }), xml = part(b, 'word/document.xml');
    expect(xml).toContain('T &amp; &lt;x&gt;'); expect(xml).toContain('site (https://a.test)'); expect(xml).toContain('x | y');
    expect(xml.match(/<w:tbl>/g)).toHaveLength(1); expect(xml).toMatch(/<w:tblGrid>/); expect(xml).not.toMatch(/<\/w:tbl><\/w:tc>/);
    expect(part(b, 'word/numbering.xml').match(/<w:num /g)).toHaveLength(3);
    expect(unzipSync(b)['word/media/logo.png']).toHaveLength(PNG.length);
    expect(picture(Buffer.from('<svg/>'))).toBeNull();
  });
  it('recognises files by their content', async () => {
    await expect(parseFile('a.xls', Buffer.from('d0cf11e0a1b11ae1', 'hex'))).rejects.toThrow(/old .xls/);
    await expect(parseFile('a.csv', Buffer.from('<!DOCTYPE html><html>'))).rejects.toThrow(/web page/);
    expect((await parseFile('wrong.csv', xlsx([{ name: 'a', columns: ['Email'], rows: [['a@b.test']] }]))).rows).toEqual([['a@b.test']]);
    expect((await parseFile('text.xls', Buffer.from('Email\na@b.test'))).rows).toEqual([['a@b.test']]);
  });
  it('exports contacts and reports, and keeps generated files for the person only', async () => {
    const { ws } = await workspace(env), a = await agent(ws, ['read', 'leads', 'draft', 'execute']);
    await env.api('POST', `/w/${ws}/contacts`, { email: 'x@y.test', first_name: 'Xi' });
    expect((await env.api('GET', `/w/${ws}/contacts.xlsx`)).status).toBe(200);
    expect((await a('GET', `/w/${ws}/contacts.xlsx`)).status).toBe(403);
    for (const format of ['docx', 'xlsx']) { const r = await a('POST', `/w/${ws}/files/report`, { format, days: 30, comments: 'Leads **rose**.' }); expect(r.status).toBe(200); expect(fs.existsSync(r.body.file)).toBe(true); }
    const list = (await env.api('GET', `/w/${ws}/files`)).body.files;
    expect(list).toHaveLength(2);
    const doc = part(fs.readFileSync(path.join(env.dir, 'exports', ws, list.find((f: any) => f.name.endsWith('docx')).name)), 'word/document.xml');
    expect(doc).toContain('An AI assistant wrote this section'); expect(doc).toContain('Not available');
    expect((await a('GET', `/w/${ws}/files`)).status).toBe(403);
    expect((await a('DELETE', `/w/${ws}/files/${encodeURIComponent(list[0].name)}`)).status).toBe(403);
    expect((await env.api('GET', `/w/${ws}/files/${encodeURIComponent('../../leadxone.db')}`)).status).toBe(404);
    await env.api('PATCH', `/w/${ws}`, { profile: { timezone: 'Asia/Kolkata' } });
    const late = await env.api('GET', `/w/${ws}/analytics.docx?from=2026-12-01T18:30:00.000Z&to=2026-12-25T18:30:00.000Z`);
    expect(late.headers['content-disposition']).toContain('2026-12-25'); // midnight in India
    const d = [1, 2].map(() => a('POST', `/w/${ws}/files/document`, { title: '../../Offer: May', markdown: '# Hi' }));
    const names = (await Promise.all(d)).map((r) => r.body.file); expect(new Set(names).size).toBe(2);
    expect(names.every((n) => path.dirname(n) === path.join(env.dir, 'exports', ws))).toBe(true);
    expect((await env.api('DELETE', `/w/${ws}/files/${encodeURIComponent(list[0].name)}`)).status).toBeLessThan(300);
  });
  it('makes a report on a schedule without anybody present', async () => {
    const { ws } = await workspace(env);
    const spec = { nodes: [{ id: 'a', type: 'trigger.schedule', config: { cron: '0 8 * * *' } }, { id: 'b', type: 'action.report', config: { format: 'docx', days: 7 } }], edges: [{ source: 'a', sourceHandle: 'out', target: 'b' }] };
    const w = await env.api('POST', `/w/${ws}/workflows`, { spec: { specVersion: 1, name: 'Weekly report', settings: {}, ...spec } });
    const pub = await env.api('POST', `/w/${ws}/workflows/${w.body.id}/publish`, { expectUpdatedAt: w.body.updated_at });
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    await t.advance(25 * 36e5, 60 * 60_000); await run(10);
    expect((await env.api('GET', `/w/${ws}/files`)).body.files.length).toBeGreaterThanOrEqual(1);
    expect((await env.api('POST', `/w/${ws}/workflows/${w.body.id}/pause`, {})).status).toBeLessThan(500);
  });
});

describe('Online sheets', () => {
  const url = 'https://docs.google.com/spreadsheets/d/1abcdefghijklmnopqrstuvwxyz/edit#gid=7';
  let csv = '';
  const serve = () => { net.download = async (o) => ({ status: 200, type: 'text/csv', url: o.url, data: Buffer.from(csv) }); };
  const body = { name: 'Fair', url, every_minutes: 15, mapping: { Email: 'email', Name: 'first_name', Company: 'company' }, options: { mode: 'fill', tags: ['fair'], consent: { basis: 'Signed at the stand', evidence: 'Paper forms, box 4' } } };
  it('turns shared links into file addresses', () => {
    expect(resolveSheet(url).url).toBe('https://docs.google.com/spreadsheets/d/1abcdefghijklmnopqrstuvwxyz/export?format=csv&gid=7');
    expect(resolveSheet('https://docs.google.com/spreadsheets/d/e/2PACX-1v/pubhtml').url).toContain('/d/e/2PACX-1v/pub?output=csv');
    expect(resolveSheet('https://www.dropbox.com/s/x/a.csv?dl=0').url).toContain('dl=1');
    for (const bad of ['http://a.test/a.csv', 'https://u:p@a.test/a.csv', 'https://1drv.ms/x/s!abc', 'https://docs.google.com/forms/d/x/edit']) expect(() => resolveSheet(bad)).toThrow();
  });
  it('checks every redirect and refuses private or foreign hosts', async () => {
    const hop = (to: string) => async () => ({ status: 302, location: to, type: '', data: Buffer.alloc(0) });
    const go = (to: string, url = 'https://docs.google.com/x') => safeDownload({ url, allow: (h) => h === 'docs.google.com', hop: hop(to) as any });
    await expect(go('https://accounts.google.com/signin')).rejects.toThrow(/accounts.google.com/);
    await expect(go('http://docs.google.com/x')).rejects.toThrow(/https/);
    await expect(go('https://docs.google.com/x')).rejects.toThrow(/redirecting/);
    await expect(safeDownload({ url: 'https://127.0.0.1/a', allow: () => true })).rejects.toThrow(/Private/);
    await expect(safeDownload({ url: 'https://a.test/a', allow: () => true, hop: hop('https://169.254.169.254/x') as any })).rejects.toThrow(/Private/);
  });
  it('adds new rows once, respects deletion and the do-not-email list, and writes nothing when nothing changed', async () => {
    const { ws } = await workspace(env); serve();
    await env.api('POST', `/w/${ws}/suppressions`, { values: ['stop@a.test'], value: 'stop@a.test', reason: 'manual' });
    csv = 'Email,Name,Company\na@a.test,Ann,\nb@a.test,Bo,B Ltd\nstop@a.test,Sam,\nnot-an-email,Bad,';
    const r = await env.api('POST', `/w/${ws}/sheets`, body);
    expect(r.status, JSON.stringify(r.body)).toBe(200); expect(r.body.created).toBe(3); expect(r.body.invalid).toBe(1);
    const all = async () => (await env.api('GET', `/w/${ws}/contacts`)).body.rows as any[], one = async (e: string) => (await all()).find((c) => c.email === e);
    expect((await one('a@a.test')).source).toBe('online_sheet'); expect((await one('a@a.test')).consent).toBe('granted'); expect((await one('stop@a.test')).consent).toBe('withdrawn');
    const count = () => ['contacts', 'imports', 'audit_log', 'activities', 'consent_records', 'events'].map((x) => { try { return db.scalar(`SELECT count(*) FROM ${x}`); } catch { return 0; } });
    const before = count();
    await env.api('POST', `/w/${ws}/sheets/${r.body.id}/sync`);
    expect(count()).toEqual(before);
    expect((await env.api('POST', `/w/${ws}/contacts/bulk`, { action: 'delete', filter: { ids: [(await one('b@a.test')).id] } })).status).toBeLessThan(300);
    expect(await one('b@a.test')).toBeUndefined();
    csv = 'Email,Name,Company\na@a.test,Ann,A Ltd\nb@a.test,Bobby,B Ltd\nstop@a.test,Sam,S Ltd\nc@a.test,Cy,';
    const s = await env.api('POST', `/w/${ws}/sheets/${r.body.id}/sync`);
    expect(s.body.created).toBe(1);
    expect(await one('b@a.test')).toBeUndefined(); expect((await one('a@a.test')).company).toBe('A Ltd'); expect((await one('stop@a.test')).consent).toBe('withdrawn');
  });
  it('reads on its own schedule, explains problems, and lets agents look but not connect', async () => {
    const { ws } = await workspace(env), a = await agent(ws, ['read', 'leads', 'draft', 'execute']); serve(); csv = 'Email\nq@a.test';
    const b = { ...body, mapping: { Email: 'email' } };
    expect((await a('POST', `/w/${ws}/sheets`, b)).status).toBe(403);
    const id = (await env.api('POST', `/w/${ws}/sheets`, b)).body.id;
    csv = 'Email\nq@a.test\nr@a.test'; await t.advance(16 * 60_000, 4 * 60_000); await run(5);
    expect((await env.api('GET', `/w/${ws}/contacts`)).body.rows).toHaveLength(2);
    const seen = (await a('GET', `/w/${ws}/sheets`)).body; expect(seen[0].url).toBeUndefined(); expect(seen[0].rows).toBe(2);
    csv = 'E-mail\nq@a.test'; expect((await env.api('POST', `/w/${ws}/sheets/${id}/sync`)).body.error).toMatch(/"Email" is no longer/);
    net.download = async () => { throw new Error('The address leads on to accounts.google.com, which was not approved.'); };
    expect((await env.api('POST', `/w/${ws}/sheets/${id}/sync`)).body.error).toMatch(/Anyone with the link/);
    expect((await env.api('GET', `/w/${ws}/sheets`)).body[0].status).toBe('error');
    await env.api('POST', `/w/${ws}/sheets/${id}/status`, { status: 'paused' });
    expect((await a('POST', `/w/${ws}/sheets/${id}/sync`)).status).toBeGreaterThanOrEqual(400);
    const tried = async () => (await env.api('GET', `/w/${ws}/sheets`)).body[0].last_try_at, n = await tried(); serve(); await t.advance(30 * 60_000, 5 * 60_000); expect(await tried()).toBe(n);
    const other = await workspace(env); expect((await env.api('POST', `/w/${other.ws}/sheets/${id}/sync`)).status).toBe(404);
  });
});

describe('Copies of a workspace with a sheet', () => {
  const url = 'https://docs.google.com/spreadsheets/d/1abcdefghijklmnopqrstuvwxyz/edit#gid=0';
  it('starts workflows for new rows, and carries on correctly in every kind of copy', async () => {
    const { ws } = await workspace(env); let csv = 'Email\na@s.test\nb@s.test';
    net.download = async (o) => ({ status: 200, type: 'text/csv', url: o.url, data: Buffer.from(csv) });
    const w = (await env.api('POST', `/w/${ws}/workflows`, { spec: { specVersion: 1, name: 'Hello', settings: {}, nodes: [{ id: 'a', type: 'trigger.contact_created' }, { id: 'b', type: 'action.tags', config: { add: ['greeted'] } }], edges: [{ source: 'a', sourceHandle: 'out', target: 'b' }] } })).body;
    expect((await env.api('POST', `/w/${ws}/workflows/${w.id}/publish`, { expectUpdatedAt: w.updated_at })).status).toBe(200);
    const id = (await env.api('POST', `/w/${ws}/sheets`, { name: 'S', url, every_minutes: 1440, mapping: { Email: 'email' }, options: { mode: 'fill', tags: [] } })).body.id; await run(20);
    const rows = async (x: string) => (await env.api('GET', `/w/${x}/contacts`)).body.rows as any[];
    expect((await rows(ws)).map((c) => c.tags)).toEqual([['greeted'], ['greeted']]);
    const a = await agent(ws, ['read', 'execute']); expect((await a('POST', `/w/${ws}/sheets/${id}/sync`)).body.created).toBe(0);
    const f = form('logo.png', PNG); await env.api('POST', `/w/${ws}/brand/logo`, f.payload, f.headers);
    const bare = (await env.api('POST', `/w/${ws}/duplicate`, { name: 'Bare', contacts: false })).body.id;
    expect((await env.api('GET', `/w/${bare}/sheets`)).body).toEqual([]);
    const full = (await env.api('POST', `/w/${ws}/duplicate`, { name: 'Full', contacts: true })).body.id;
    const exported = await env.raw.app.inject({ method: 'GET', url: `/api/w/${ws}/export`, headers: { host: env.host, cookie: await env.cookie() } }), g = form('x.zip', exported.rawPayload);
    const imported = await env.api('POST', '/workspaces/import', g.payload, g.headers); expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(fs.existsSync(path.join(env.dir, 'files', imported.body.branding.logoFile))).toBe(true);
    csv += '\nc@s.test';
    for (const x of [full, imported.body.id]) {
      const [s] = (await env.api('GET', `/w/${x}/sheets`)).body; expect(s.status).toBe('paused'); expect(await rows(x)).toHaveLength(2);
      await env.api('POST', `/w/${x}/sheets/${s.id}/status`, { status: 'active' }); expect((await env.api('POST', `/w/${x}/sheets/${s.id}/sync`)).body).toMatchObject({ created: 1 }); expect(await rows(x)).toHaveLength(3);
    }
  });
  it('ignores a file path hidden in an imported workspace', async () => {
    const { ws } = await workspace(env), entry = Object.entries(unzipSync((await env.raw.app.inject({ method: 'GET', url: `/api/w/${ws}/export`, headers: { host: env.host, cookie: await env.cookie() } })).rawPayload)).find(([n]) => n.endsWith('.json'))!;
    const data = JSON.parse(strFromU8(entry[1])); data.workspace.branding.logoFile = '../victim.txt'; const victim = path.join(env.dir, 'victim.txt'); fs.writeFileSync(victim, 'x');
    const f = form('w.zip', Buffer.from(zipSync({ [entry[0]]: strToU8(JSON.stringify(data)) }))), r = await env.api('POST', '/workspaces/import', f.payload, f.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200); expect(r.body.branding.logoFile).toBeUndefined();
    db.run("UPDATE workspaces SET branding=? WHERE id=?", JSON.stringify({ logoFile: '../victim.txt' }), r.body.id);
    await env.api('DELETE', `/w/${r.body.id}/brand/logo`); expect(fs.existsSync(victim)).toBe(true);
  });
});

describe('Brand kit', () => {
  it('is filled in by people, read by agents, and moves with the workspace', async () => {
    const { ws } = await workspace(env), a = await agent(ws, ['read', 'leads', 'draft', 'execute']);
    expect((await a('PATCH', `/w/${ws}`, { settings: { brand: { facts: 'We are the best' } } })).status).toBe(403);
    await env.api('PATCH', `/w/${ws}`, { branding: { color: '#ffcc00' }, settings: { brand: { facts: '10-year guarantee', avoid: ['cure'], audience: 'Owners' } } });
    const f = form('logo.png', PNG), up = await env.api('POST', `/w/${ws}/brand/logo`, f.payload, f.headers);
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    const g = form('logo.png', Buffer.from('<svg onload="x"/>')); expect((await env.api('POST', `/w/${ws}/brand/logo`, g.payload, g.headers)).status).toBe(400);
    await env.api('PATCH', `/w/${ws}`, { branding: { color: '#112233' } });
    const k = (await a('GET', `/w/${ws}/brand`)).body;
    expect(k.writing.facts).toBe('10-year guarantee'); expect(k.look.hasLogo).toBe(true); expect(k.missing.map((m: any) => m.key)).toContain('tone'); expect(k.starterEmail).toContain('#112233');
    const copy = (await env.api('POST', `/w/${ws}/duplicate`, { name: 'Copy', contacts: false })).body;
    expect(copy.branding.logoFile).toMatch(/^brd_/); expect(copy.branding.logoFile).not.toBe(up.body.logoFile); expect(fs.existsSync(path.join(env.dir, 'files', copy.branding.logoFile))).toBe(true);
    await env.api('DELETE', `/w/${copy.id}`, { name: 'Copy' }); expect(fs.existsSync(path.join(env.dir, 'files', copy.branding.logoFile))).toBe(false); expect(fs.existsSync(path.join(env.dir, 'files', up.body.logoFile))).toBe(true);
    const prev = await env.api('POST', `/w/${ws}/email-preview`, { subject: 'A cure', html: '<p>We secure it</p>' });
    expect(prev.status, JSON.stringify(prev.body)).toBe(200); expect(JSON.stringify(prev.body)).toMatch(/avoid \\"cure\\"/);
  });
  it('shows and sends a designed email with its styles', async () => {
    const { ws, account } = await workspace(env), k = (await env.api('GET', `/w/${ws}/brand`)).body;
    const p = await env.api('POST', `/w/${ws}/email-preview`, { subject: 'Hi', html: k.starterEmail });
    expect(p.status, JSON.stringify(p.body)).toBe(200); expect(p.body.html).toContain('border-bottom:3px solid #'); expect(p.body.html).toContain('Hello '); expect(JSON.stringify(p.body.issues)).toContain('starter text');
    const evil = await env.api('POST', `/w/${ws}/email-preview`, { subject: 'Hi', html: '<p style="color:red" onclick="x()">a</p><script>alert(1)</script>' });
    expect(evil.body.html).toContain('color:red'); expect(evil.body.html).not.toMatch(/onclick|alert\(1\)/);
    expect((await env.api('POST', `/w/${ws}/email-test`, { to: 'me@acme.test', accountId: account, subject: 'Hi', html: k.starterEmail, preheader: '' })).status).toBeLessThan(300);
    await t.advance(3 * 60_000); expect(db.get('SELECT status, html FROM messages WHERE workspace_id=?', ws)).toMatchObject({ status: 'sent', html: expect.stringContaining('style=') });
  });
  it('builds a safe starter email with readable buttons', () => {
    const h = brandedEmail({ name: '<b>X', color: '#ffcc00', logoUrl: 'javascript:x', website: 'x.test' });
    expect(h).not.toContain('<b>X'); expect(h).not.toContain('javascript'); expect(h).toContain('https://x.test');
    expect(textOn('#ffcc00')).toBe('#111111'); expect(textOn('#112233')).toBe('#ffffff');
  });
});

describe('Google Drive', () => {
  it('creates a file once, replaces it later, and recreates it when it was deleted', async () => {
    const { ws } = await workspace(env), a = await agent(ws, ['read', 'leads', 'draft', 'execute']), log: string[] = []; let gone = false, scope = 'openid https://www.googleapis.com/auth/drive.file', refresh = true;
    const s = http.createServer((q, r) => { const c: Buffer[] = []; q.on('data', (x) => c.push(x)); q.on('end', () => {
      const b = Buffer.concat(c).toString('latin1'), send = (o: object, code = 200) => { r.writeHead(code, { 'content-type': 'application/json' }); r.end(JSON.stringify(o)); };
      if (q.url === '/token') { if (b.includes('refresh_token&') && !refresh) return send({ error: 'invalid_grant' }, 400); return send({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope, id_token: `x.${Buffer.from('{"email":"me@x.test"}').toString('base64url')}.y` }); }
      log.push(`${q.method} ${q.url!.split('?')[0]}`);
      if (q.method === 'GET') return gone ? send({ error: { message: 'nope' } }, 404) : send({ trashed: false });
      if (q.method === 'POST') { gone = false; expect(b).toContain('application/vnd.google-apps.spreadsheet'); }
      send({ id: 'f1', webViewLink: 'https://docs.google.com/spreadsheets/d/f1/edit' });
    }); });
    await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
    const real = { ...endpoints }, base = `http://127.0.0.1:${(s.address() as any).port}`; Object.assign(endpoints, { token: `${base}/token`, api: base });
    try {
      const login = async () => { const u = new URL((await env.api('POST', `/w/${ws}/google/login`, { clientId: '1-a.apps.googleusercontent.com', clientSecret: 'sec' })).body.url); return env.api('GET', `/oauth/callback?state=${u.searchParams.get('state')}&code=c`); };
      expect((await env.api('POST', `/w/${ws}/google/push`, { kind: 'contacts' })).status).toBe(400);
      scope = 'openid'; expect(JSON.stringify((await login()).body)).toMatch(/not allowed to create files/);
      scope = 'openid https://www.googleapis.com/auth/drive.file'; expect((await login()).status).toBe(200);
      expect((await a('POST', `/w/${ws}/google/push`, { kind: 'contacts' })).status).toBe(403);
      const push = () => env.api('POST', `/w/${ws}/google/push`, { kind: 'contacts' });
      const first = await push(); expect(first.body.url, JSON.stringify(first.body)).toContain('docs.google.com'); await push(); gone = true; await push();
      expect(log).toEqual(['POST /upload/drive/v3/files', 'GET /drive/v3/files/f1', 'PATCH /upload/drive/v3/files/f1', 'GET /drive/v3/files/f1', 'POST /upload/drive/v3/files']);
      const shown = JSON.stringify((await env.api('GET', `/w/${ws}/google`)).body); expect(shown).not.toContain('"rt"'); expect(shown).not.toContain('sec"');
      await env.api('PUT', `/w/${ws}/google/auto`, { auto: ['contacts'] }); const n = log.length; await t.advance(25 * 36e5, 60 * 60_000); await new Promise((r) => setTimeout(r, 100)); await run(5); expect(log.length).toBeGreaterThan(n); expect(log.length).toBeLessThan(n + 5);
      const copy = (await env.api('POST', `/w/${ws}/duplicate`, { name: 'Copy', contacts: false })).body; expect((await env.api('GET', `/w/${copy.id}/google`)).body?.config?.files ?? {}).toEqual({});
      expect((await a('GET', `/w/${ws}/integrations`)).body.google).toBeUndefined(); expect((await env.api('GET', `/w/${ws}/integrations`)).body.google.config.email).toBe('me@x.test');
      refresh = false; t.jump(2 * 36e5); expect((await push()).body.error).toMatch(/Sign in again/);
      const sid = db.scalar("SELECT secret_id FROM integrations WHERE workspace_id=? AND provider='google'", ws); expect((await a('DELETE', `/w/${ws}/integrations/google`)).status).toBe(403);
      expect((await env.api('DELETE', `/w/${ws}/integrations/google`)).status).toBeLessThan(300); expect(db.scalar('SELECT count(*) FROM integrations WHERE secret_id=?', sid)).toBe(0); expect(db.scalar('SELECT count(*) FROM secrets WHERE id=?', sid)).toBe(0);
    } finally { Object.assign(endpoints, real); await new Promise((r) => s.close(r)); }
  });
});
