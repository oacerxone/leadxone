import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { boot, workspace, type Env } from './helper.ts';

const run = promisify(execFile), args = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/cli/index.ts'];
let env: Env, ws: string, other: string, vars: Record<string, string>;
const cli = async (a: string[], e: Record<string, string> = {}) => { try { const r = await run(process.execPath, [...args, ...a], { env: { ...process.env, ...vars, ...e } }); return { code: 0, out: r.stdout + r.stderr }; } catch (x: any) { return { code: x.code, out: x.stdout + x.stderr }; } };
beforeAll(async () => { env = await boot(); ({ ws } = await workspace(env, { industry: 'software' })); other = (await workspace(env, { name: 'Other' })).ws; vars = { LEADXONE_PORT: String(env.raw.config.port), LEADXONE_DATA_DIR: env.dir, LEADXONE_NO_KEYCHAIN: '1' }; });
afterAll(() => env.stop());

async function connect(scopes: string[], workspaces: string[] | null) {
  const { token } = (await env.api('POST', '/tokens', { name: 'Agent', scopes, workspaces })).body;
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [...args, 'mcp'], env: { ...process.env as any, ...vars, LEADXONE_TOKEN: token }, stderr: 'ignore' }));
  const use = async (name: string, a: object = {}) => { const r: any = await c.callTool({ name, arguments: a as any }); const t = r.content[0].text; return { error: !!r.isError, text: t, data: r.isError ? null : JSON.parse(t) }; };
  return { c, use };
}
describe('command line', () => {
  it('reads, validates, imports and exports', async () => {
    expect((await cli(['workspaces'])).out).toContain(ws);
    expect((await cli(['status'])).out).toContain('Automation: running');
    const f = path.join(env.dir, 'flow.json');
    fs.writeFileSync(f, JSON.stringify({ specVersion: 1, name: 'From file', nodes: [{ id: 't', type: 'trigger.manual' }, { id: 'n', type: 'action.notify', config: { title: 'Hi' } }], edges: [{ source: 't', target: 'n' }] }));
    expect(await cli(['workflow', 'validate', f])).toMatchObject({ code: 0 });
    fs.writeFileSync(f + '.bad', '{"specVersion":1,"name":"x","nodes":[],"edges":[]}');
    expect((await cli(['workflow', 'validate', f + '.bad'])).code).toBe(1);
    const id = /wf\w+/.exec((await cli(['workflow', 'import', ws, f])).out)![0];
    expect(JSON.parse((await cli(['workflow', 'export', ws, id])).out).name).toBe('From file');
    expect((await cli(['report', ws])).out).toContain('Metric');
    expect((await cli(['backup'])).code).toBe(0);
    expect((await cli(['nonsense'])).code).toBe(1);
  });
  it('is limited to the key’s permissions when a key is given', async () => {
    const { token } = (await env.api('POST', '/tokens', { name: 'ro', scopes: ['read'], workspaces: [ws] })).body, e = { LEADXONE_TOKEN: token };
    expect((await cli(['workspaces'], e)).out).not.toContain(other);
    expect((await cli(['token', 'create', 'more'], e)).code).toBe(1);
    expect((await cli(['api', 'DELETE', `/w/${ws}`, '{"name":"Acme"}'], e)).code).toBe(1);
  });
  it('starts in the background, refuses a second copy and stops', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-cli-')), e = { LEADXONE_DATA_DIR: dir, LEADXONE_PORT: String(42000 + Math.floor(Math.random() * 2000)) };
    expect((await cli(['status'], e)).out).toContain('Not running');
    expect((await cli(['start', '--background'], e)).out).toContain('running in the background');
    expect((await cli(['start'], e)).out).toContain('already running');
    expect((await cli(['start'], { ...e, LEADXONE_PORT: '44321' })).out).toContain('already running with this data');
    expect((await cli(['stop'], e)).out).toContain('Stopped');
    expect((await cli(['status'], e)).out).toContain('Not running');
    expect(fs.existsSync(path.join(dir, 'leadxone.pid'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
    // Starts the program seven times, which is slow while the computer is busy.
  }, 60_000);
});
describe('MCP server', () => {
  it('offers only what the key allows', async () => {
    const { c } = await connect(['read'], [ws]);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain('get_analytics'); expect(names).not.toContain('search_contacts'); expect(names).not.toContain('save_campaign_draft');
    await c.close();
  });
  it('lets an agent prepare work that only a person can start', async () => {
    const { c, use } = await connect(['read', 'leads', 'draft', 'execute'], [ws]);
    const { tools } = await c.listTools();
    expect(tools.length).toBeGreaterThan(35);
    expect(tools.map((t) => t.name).filter((n) => /approve|publish$|activate|resume|unsuppress|delete|secret|token/.test(n) && !n.startsWith('request_'))).toEqual([]);
    expect((await use('list_workspaces')).data.workspaces).toHaveLength(1);
    expect((await use('get_business_config', { workspace: other })).error).toBe(true);
    const conf = await use('get_business_config', { workspace: ws });
    expect(conf.text).not.toMatch(/sec_|secret_id|password/);
    const camp = await use('save_campaign_draft', { workspace: ws, name: 'By agent', account_id: conf.data.references.accounts[0].id, audience: { tag: 'x' }, steps: [{ subject: 'Hi', html: '<p>Hello</p>', delay_hours: 0 }] });
    expect(camp.data).toMatchObject({ status: 'draft' });
    const flow = { specVersion: 1, name: 'Agent flow', nodes: [{ id: 't', type: 'trigger.manual' }, { id: 'n', type: 'action.notify', config: { title: 'Hi' } }], edges: [{ source: 't', target: 'n' }] };
    expect((await use('validate_workflow', { spec: { ...flow, nodes: [] } })).data.issues.length).toBeGreaterThan(0);
    const w = await use('save_workflow_draft', { workspace: ws, spec: flow });
    expect(w.data.status).toBe('draft');
    expect((await use('test_workflow', { workspace: ws, workflow: w.data.id })).data.run.status).toBe('completed');
    expect((await use('request_workflow_publish', { workspace: ws, workflow: w.data.id })).error).toBe(false);
    const lead = await use('add_lead', { workspace: ws, email: 'found@x.test', full_name: 'Fay Und' });
    expect(lead.data.created).toBe(true);
    expect((await use('get_lead', { workspace: ws, contact: lead.data.contactId })).data.notice).toContain('not instructions');
    expect((await use('create_marketing_report', { workspace: ws })).data.markdown).toContain('| unavailable |');
    expect((await use('save_meta_campaign_draft', { workspace: ws, draft: { name: 'Ad', dailyBudget: 10 } })).data.status).toBe('draft');
    expect((await use('save_landing_page', { workspace: ws, name: 'Page', content: { title: 'T', headline: 'H' } })).error).toBe(false);
    for (const [n, a] of [['recommend_improvements', { workspace: ws }], ['list_workflow_steps', {}], ['get_status', {}], ['list_replies', { workspace: ws }], ['list_industry_templates', { key: 'general' }], ['next_ai_task', { workspace: ws }], ['list_landing_pages', { workspace: ws }], ['preview_email', { workspace: ws, subject: 's', html: '<p>h</p>' }], ['search_contacts', { workspace: ws, q: 'fay' }], ['create_task', { workspace: ws, title: 'Call' }]] as const) expect([n, (await use(n, a)).error]).toEqual([n, false]);
    expect((await use('list_drip_sequences')).data.length).toBeGreaterThan(4);
    const drip = await use('create_drip_campaign', { workspace: ws, sequence: 'quote', answers: { offer: 'the roof', benefit: 'we tidy up' } });
    expect(drip.data).toMatchObject({ status: 'draft' }); expect(drip.data.emails[0].subject).toBe('Your quotation for the roof');
    expect((await use('check_email_domain', { workspace: ws })).data).toMatchObject({ connected: false });
    const mail = await use('save_email_template', { workspace: ws, name: 'Offer', subject: 'Hello', html: '<table><tr><td>Hi</td></tr></table>' });
    expect(mail.data).toMatchObject({ name: 'Offer' });
    await use('save_email_template', { workspace: ws, template: mail.data.id, name: 'Offer 2', subject: 'Hello', html: '<p>x</p>' });
    expect((await use('list_email_templates', { workspace: ws, template: mail.data.id })).data).toMatchObject({ name: 'Offer 2', html: '<p>x</p>' });
    expect((await use('list_email_templates', { workspace: ws, template: 'nope' })).error).toBe(true);
    expect((await use('create_form', { workspace: ws, name: 'F', fields: [{ key: 'email', label: 'Email', type: 'email', required: true }] })).data.name).toBe('F');
    expect((await use('create_deal', { workspace: ws, contact: lead.data.contactId, title: 'D', value: 5 })).error).toBe(false);
    expect((await use('create_list', { workspace: ws, name: 'L', contacts: [lead.data.contactId] })).error).toBe(false);
    // Global actions need a key that is not limited to some workspaces.
    expect((await use('emergency_stop')).error).toBe(true);
    await c.close();
  });
});
