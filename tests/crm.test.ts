import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, db, workspace, type Env } from './helper.ts';
import { parseFile } from '../src/server/services/import.ts';

let env: Env, ws: string, account: string;
beforeAll(async () => { env = await boot(); ({ ws, account } = await workspace(env, { industry: 'real_estate' })); });
afterAll(() => env.stop());
const file = (name: string, text: string) => { const b = '----t'; return { payload: `--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/csv\r\n\r\n${text}\r\n--${b}--\r\n`, headers: { 'content-type': `multipart/form-data; boundary=${b}` } }; };
async function importCsv(text: string, extra: object = {}, w = ws) {
  const f = file('leads.csv', text), p = (await env.api('POST', `/w/${w}/import/parse`, f.payload, f.headers)).body;
  return { p, r: (await env.api('POST', `/w/${w}/import`, { key: p.key, mapping: p.mapping, ...extra })).body };
}

describe('access', () => {
  it('refuses requests without identity, from other hosts and from other websites', async () => {
    expect((await env.as('')('GET', '/me')).status).toBe(401);
    expect((await env.as('lx_wrong')('GET', '/me')).status).toBe(401);
    expect((await env.api('GET', '/me', undefined, { host: 'evil.example' })).status).toBe(421);
    expect((await env.api('POST', '/workspaces', { name: 'x' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await env.api('POST', '/workspaces', { name: 'x' }, { origin: 'http://localhost:3000' })).status).toBe(403);
    expect((await env.api('GET', '/me', undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  });
  it('lets a login code work only once', async () => {
    const { launcherKey } = await import('../src/server/auth.ts');
    const anon = env.as(''), { code } = (await anon('POST', '/auth/code', { key: launcherKey() })).body;
    expect((await anon('POST', '/auth/session', { code })).status).toBe(200);
    expect((await anon('POST', '/auth/session', { code })).status).toBe(401);
    expect((await anon('POST', '/auth/code', { key: 'nope' })).status).toBe(401);
  });
  it('keeps workspaces apart', async () => {
    const other = (await workspace(env, { name: 'Other' })).ws;
    const c = (await env.api('POST', `/w/${other}/contacts`, { email: 'secret@other.test' })).body;
    expect((await env.api('GET', `/w/${ws}/contacts/${c.id}`)).status).toBe(404);
    expect((await env.api('PATCH', `/w/${ws}/contacts/${c.id}`, { company: 'x' })).status).toBe(404);
    const { token } = (await env.api('POST', '/tokens', { name: 'one', scopes: ['read', 'leads'], workspaces: [ws] })).body;
    const agent = env.as(token);
    expect((await agent('GET', `/w/${other}/contacts`)).status).toBe(404);
    expect((await agent('GET', `/w/${ws}/contacts`)).status).toBe(200);
    expect((await agent('GET', '/me')).body.workspaces.map((w: any) => w.id)).toEqual([ws]);
    // A filter cannot reach into another workspace's list either.
    const list = (await env.api('POST', `/w/${other}/lists`, { name: 'L', kind: 'static', ids: [c.id] })).body;
    expect((await env.api('GET', `/w/${ws}/contacts?listId=${list.id}`)).status).toBe(404);
  });
});

describe('industry templates', () => {
  it('turns every built-in template into a usable workspace', async () => {
    const list = (await env.api('GET', '/templates')).body;
    expect(list.filter((t: any) => t.builtin)).toHaveLength(7);
    for (const t of list) {
      const w = (await env.api('POST', '/workspaces', { name: t.name, industry: t.key, profile: { address: 'x' } })).body;
      const flows = (await env.api('GET', `/w/${w.id}/workflows`)).body;
      expect(flows.length).toBeGreaterThan(0);
      for (const f of flows) {
        expect(f.status).toBe('draft');
        const d = (await env.api('GET', `/w/${w.id}/workflows/${f.id}`)).body;
        // Only choices that depend on the user's own accounts and forms may be open.
        expect(d.issues.filter((i: any) => i.level === 'error' && !/Send from|Campaign is required/.test(i.message))).toEqual([]);
      }
      expect((await env.api('GET', `/w/${w.id}/campaigns`)).body.every((c: any) => c.status === 'draft')).toBe(true);
    }
  });
  it('accepts a custom template and protects the built-in ones', async () => {
    const t = (await env.api('GET', '/templates/general')).body.definition;
    expect((await env.api('PUT', '/templates', { ...t, name: 'Changed' })).status).toBe(400);
    expect((await env.api('PUT', '/templates', { ...t, key: 'plumbers', name: 'Plumbers' })).status).toBe(200);
    expect((await env.api('PUT', '/templates', { ...t, key: 'slow', compliance: { contentRules: [{ pattern: '(a+)+$', message: 'x' }] } })).status).toBe(400);
    expect((await env.api('POST', '/workspaces', { name: 'P', industry: 'plumbers' })).body.industry_key).toBe('plumbers');
  });
});

describe('contacts and import', () => {
  it('maps columns, removes duplicates and reports invalid rows', async () => {
    const { p, r } = await importCsv('Contact Person,E-mail address,Mobile No,Budget\nAsha Rao,ASHA@x.test,+91 98765 43210,50\nBo Li,asha@x.test,,1\nCy,not-an-email,,\nDi Fu,di@x.test,,9\n', { tags: ['expo'], listName: 'Expo' });
    expect(p.mapping.slice(0, 3)).toEqual(['full_name', 'email', 'phone']);
    expect(r.stats).toMatchObject({ total: 4, created: 2, duplicatesInFile: 1, invalid: 1 });
    expect(r.errors[0].row).toBe(4);
    const { rows } = (await env.api('GET', `/w/${ws}/contacts?tag=expo&sort=name&dir=asc`)).body;
    expect(rows.map((c: any) => [c.first_name, c.last_name, c.email, c.source])).toEqual([['Asha', 'Rao', 'asha@x.test', 'csv_import'], ['Di', 'Fu', 'di@x.test', 'csv_import']]);
  });
  it('reads semicolons, byte order marks and spreadsheets with formulas as text', async () => {
    const p = await parseFile('x.csv', Buffer.from('﻿Name;Email\n=cmd();a@b.test\n'));
    expect(p).toEqual({ headers: ['Name', 'Email'], rows: [['=cmd()', 'a@b.test']] });
    await importCsv('Name,Email\n=HYPERLINK("http://x"),formula@x.test\n');
    const csv = (await env.api('GET', `/w/${ws}/contacts.csv?q=formula@x.test`)).body;
    expect(csv).toContain(`'=HYPERLINK`);
  });
  it('never lets an import undo a suppression', async () => {
    const c = (await env.api('POST', `/w/${ws}/contacts`, { email: 'gone@x.test', first_name: 'Gil' })).body;
    await env.api('POST', `/w/${ws}/suppressions`, { values: ['gone@x.test'], reason: 'unsubscribe' });
    const { r } = await importCsv('Email,Company\ngone@x.test,NewCo\n', { mode: 'overwrite', consent: { basis: 'opt-in', evidence: 'claims a signup sheet' } });
    expect(r.stats.suppressed).toBe(1);
    const after = (await env.api('GET', `/w/${ws}/contacts/${c.id}`)).body;
    expect(after).toMatchObject({ company: 'NewCo', consent: 'withdrawn', sendBlock: 'On the do-not-email list' });
    // Deleting and importing again must not help either.
    await env.api('POST', `/w/${ws}/contacts/bulk`, { filter: { ids: [c.id] }, action: 'delete' });
    await importCsv('Email\ngone@x.test\n', { consent: { basis: 'opt-in', evidence: 'claims a signup sheet' } });
    const again = (await env.api('GET', `/w/${ws}/contacts?q=gone@x.test`)).body.rows[0];
    expect((await env.api('GET', `/w/${ws}/contacts/${again.id}`)).body.sendBlock).toBeTruthy();
    const s = (await env.api('GET', `/w/${ws}/suppressions`)).body.rows[0];
    expect((await env.api('DELETE', `/w/${ws}/suppressions/${s.id}`, { justification: 'short' })).status).toBe(400);
  });
  it('filters by segment, and refuses a filter on unknown columns', async () => {
    await env.api('POST', `/w/${ws}/contacts`, { email: 'vip@x.test', company: "O'Neil; DROP TABLE contacts", custom: { budget: 90 } });
    const seg = (await env.api('POST', `/w/${ws}/lists`, { name: 'VIP', kind: 'segment', filter: { conditions: [{ field: 'custom.budget', op: 'gt', value: 80 }, { field: 'company', op: 'contains', value: "O'Neil; DROP" }] } })).body;
    expect((await env.api('GET', `/w/${ws}/contacts?listId=${seg.id}`)).body.total).toBe(1);
    expect((await env.api('POST', `/w/${ws}/lists`, { name: 'Bad', kind: 'segment', filter: { conditions: [{ field: 'id) OR 1=1 --', op: 'equals', value: 'x' }] } })).status).toBe(400);
  });
  it('merges two records and keeps their history', async () => {
    const a = (await env.api('POST', `/w/${ws}/contacts`, { email: 'm1@x.test', first_name: 'Mo' })).body, b = (await env.api('POST', `/w/${ws}/contacts`, { email: 'm2@x.test', company: 'MCo' })).body;
    await env.api('POST', `/w/${ws}/contacts/${b.id}/notes`, { body: 'Called on Monday' });
    await env.api('POST', `/w/${ws}/contacts/merge`, { keep: a.id, drop: b.id });
    const m = (await env.api('GET', `/w/${ws}/contacts/${a.id}`)).body;
    expect(m).toMatchObject({ company: 'MCo', first_name: 'Mo' });
    expect(m.timeline.some((t: any) => t.title === 'Called on Monday')).toBe(true);
  });
  it('moves a deal and follows through on the contact', async () => {
    const c = (await env.api('POST', `/w/${ws}/contacts`, { email: 'deal@x.test' })).body, stages = (await env.api('GET', `/w/${ws}/refs`)).body.stages;
    const d = (await env.api('POST', `/w/${ws}/deals`, { contactId: c.id, title: 'Flat 3', value: 1000 })).body;
    await env.api('PATCH', `/w/${ws}/deals/${d.id}`, { stageId: stages.find((s: any) => s.kind === 'won').id });
    expect((await env.api('GET', `/w/${ws}/contacts/${c.id}`)).body).toMatchObject({ lifecycle: 'customer' });
    const now = Date.now(), q = `from=${new Date(now - 864e5).toISOString()}&to=${new Date(now + 864e5).toISOString()}`;
    const a = (await env.api('GET', `/w/${ws}/analytics?${q}`)).body, m = Object.fromEntries(a.metrics.map((x: any) => [x.key, x]));
    expect(m.revenue).toMatchObject({ value: 1000, basis: 'measured' });
    expect(m.open_rate).toMatchObject({ value: null, basis: 'unavailable' });
    expect(m.ad_spend).toMatchObject({ value: null, basis: 'unavailable' });
    expect((await env.api('GET', `/w/${ws}/analytics.csv?${q}`)).body).toContain('Revenue won,1000,USD,measured');
  });
});

describe('moving data', () => {
  it('exports and imports a workspace under new ids without credentials', async () => {
    await env.api('POST', `/w/${ws}/email-accounts`, { provider: 'smtp', name: 'Real', from_email: 'a@acme.test', config: { smtpHost: 'localhost', smtpPort: 2 }, secrets: { password: 'hunter2-secret' } });
    const { exportWorkspace, importWorkspace } = await import('../src/server/services/workspaces.ts');
    const zip = exportWorkspace(ws, { type: 'user', name: 'You' });
    expect(zip.includes('hunter2-secret')).toBe(false);
    const w = importWorkspace(zip, 'Copy', { type: 'user', name: 'You' });
    const n = (id: string) => (env.api('GET', `/w/${id}/contacts`)).then((r) => r.body.total);
    expect(await n(w.id)).toBe(await n(ws));
    expect((await env.api('GET', `/w/${w.id}/suppressions`)).body.total).toBe((await env.api('GET', `/w/${ws}/suppressions`)).body.total);
    expect((await env.api('GET', `/w/${w.id}/email-accounts`)).body.find((a: any) => a.name === 'Real')).toMatchObject({ status: 'needs_credentials', has_credentials: false });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.scalar('SELECT count(*) FROM deals d JOIN contacts c ON c.id=d.contact_id WHERE d.workspace_id<>c.workspace_id')).toBe(0);
    expect((await env.api('DELETE', `/w/${w.id}`, { name: 'wrong' })).status).toBe(400);
    expect((await env.api('DELETE', `/w/${w.id}`, { name: 'Copy' })).status).toBe(200);
    const dup = await env.api('POST', `/w/${ws}/duplicate`, { name: 'Twin', contacts: false });
    expect(await n(dup.body.id)).toBe(0);
  });
  it('restores a backup and keeps later opt-outs', async () => {
    const { createBackup, backupPath, restoreBackup } = await import('../src/server/services/workspaces.ts');
    const fs = await import('node:fs');
    await env.api('POST', `/w/${ws}/contacts`, { email: 'late@x.test' });
    const b = await createBackup();
    await env.api('POST', `/w/${ws}/contacts`, { email: 'after@x.test' });
    await env.api('POST', `/w/${ws}/suppressions`, { values: ['late@x.test'] });
    await restoreBackup(fs.readFileSync(backupPath(b.name)));
    expect((await env.api('GET', `/w/${ws}/contacts?q=after@x.test`)).body.total).toBe(0);
    const c = (await env.api('GET', `/w/${ws}/contacts?q=late@x.test`)).body.rows[0];
    expect((await env.api('GET', `/w/${ws}/contacts/${c.id}`)).body).toMatchObject({ consent: 'withdrawn', sendBlock: 'On the do-not-email list' });
    await expect(restoreBackup(Buffer.from('nonsense'))).rejects.toThrow('damaged');
  });
  it('never returns stored secrets', async () => {
    for (const p of [`/w/${ws}`, `/w/${ws}/email-accounts`, `/w/${ws}/integrations`, '/system/diagnostics', `/w/${ws}/audit`]) {
      const t = JSON.stringify((await env.api('GET', p)).body);
      expect(t).not.toMatch(/hunter2|secret_id|sec_[0-9a-z]{20}/);
    }
    expect(account).toBeTruthy();
  });
});
