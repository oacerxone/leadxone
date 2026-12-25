import { arrange } from '../src/shared/workflow.ts';
import https from 'node:https';
import { PassThrough, Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { boot, db, run, time, workspace, type Env } from './helper.ts';
import { NODES } from '../src/shared/nodes.ts';
import { executors } from '../src/server/engine/nodes.ts';
import { isPrivateAddress, safeRequest } from '../src/server/engine/http.ts';
import { recover } from '../src/server/engine/worker.ts';

let env: Env;
const t = time();
beforeAll(async () => { env = await boot(); });
afterAll(async () => { t.reset(); await env.stop(); });
afterEach(() => { db.run("UPDATE workflows SET status='stopped'"); db.run("UPDATE jobs SET status='cancelled' WHERE status='queued'"); });

type N = [id: string, type: string, config?: object];
const spec = (nodes: N[], edges: string[], settings: object = {}) => ({ specVersion: 1, name: 'Flow', settings, nodes: nodes.map(([id, type, config]) => ({ id, type, config: config ?? {} })), edges: edges.map((e) => { const [a, b] = e.split('>'), [source, sourceHandle = 'out'] = a.split(':'); return { source, sourceHandle, target: b }; }) });
async function publish(ws: string, s: object) {
  const w = (await env.api('POST', `/w/${ws}/workflows`, { spec: s })).body;
  const r = await env.api('POST', `/w/${ws}/workflows/${w.id}/publish`, { expectUpdatedAt: w.updated_at });
  expect(r.body.error, JSON.stringify(r.body.details)).toBeUndefined();
  return w.id as string;
}
const add = async (ws: string, email: string, o = {}) => (await env.api('POST', `/w/${ws}/contacts`, { email, ...o })).body;
const runs = (wf: string) => db.all("SELECT * FROM workflow_runs WHERE workflow_id=? AND mode='live' ORDER BY started_at, rowid", wf);
const steps = (id: string) => Object.fromEntries(db.all('SELECT node_id,status,handle FROM workflow_steps WHERE run_id=?', id).map((s) => [s.node_id, s.status + (s.handle && s.handle !== 'out' ? `:${s.handle}` : '')]));

describe('definition', () => {
  it('has an executor for every step type and nothing extra', () => {
    expect(Object.keys(executors).sort()).toEqual(NODES.map((n) => n.type).sort());
  });
  it('rejects loops, unknown steps and missing settings with a clear message', async () => {
    const { ws } = await workspace(env);
    const check = async (s: object) => (await env.api('POST', `/w/${ws}/workflows/validate`, { spec: s })).body.issues.filter((i: any) => i.level === 'error').map((i: any) => i.message).join(' ');
    expect(await check(spec([['t', 'trigger.manual'], ['a', 'action.tags'], ['b', 'action.tags']], ['t>a', 'a>b', 'b>a']))).toMatch(/loop/);
    expect(await check(spec([['t', 'trigger.manual'], ['x', 'action.shell']], ['t>x']))).toMatch(/Unknown step type/);
    expect(await check(spec([['t', 'trigger.manual'], ['x', 'action.notify']], ['t>x']))).toMatch(/Title is required/);
    expect(await check(spec([['a', 'action.tags']], []))).toMatch(/trigger/);
    const other = await workspace(env);
    expect(await check(spec([['t', 'trigger.contact_created'], ['e', 'action.send_email', { accountId: other.account, subject: 's', html: 'h' }]], ['t>e']))).not.toBe('');
  });
});

describe('running', () => {
  it('branches, waits and sends a follow-up only without a reply', async () => {
    const { ws, account } = await workspace(env);
    const id = await publish(ws, spec([['t', 'trigger.contact_created'], ['if', 'logic.if', { conditions: [{ field: 'contact.company', op: 'exists' }] }], ['mail', 'action.send_email', { accountId: account, subject: 'Hi {{contact.first_name}}', html: '<p>Hello</p>' }],
      ['wait', 'logic.wait_reply', { amount: 2, unit: 'days' }], ['fu', 'action.send_followup', { accountId: account, html: '<p>Any thoughts?</p>' }], ['hot', 'action.tags', { add: ['hot'] }], ['none', 'action.tags', { add: ['no-company'] }]],
      ['t>if', 'if:yes>mail', 'if:no>none', 'mail>wait', 'wait:timeout>fu', 'wait:replied>hot']));
    await add(ws, 'a@x.test', { first_name: 'Ana', company: 'A' }); await add(ws, 'b@x.test', { first_name: 'Ben', company: 'B' }); await add(ws, 'c@x.test');
    await t.advance(60_000, 5000);
    expect(runs(id).map((r) => r.status)).toEqual(['waiting', 'waiting', 'completed']);
    const m = db.get("SELECT id FROM messages WHERE workspace_id=? AND to_email='a@x.test'", ws)!;
    await env.api('POST', `/w/${ws}/messages/${m.id}/simulate`, { text: 'Interested, call me' });
    await t.advance(50 * 36e5, 36e5);
    const [a, b, c] = runs(id);
    expect(steps(a.id)).toMatchObject({ wait: 'completed:replied', hot: 'completed' });
    expect(steps(b.id)).toMatchObject({ wait: 'completed:timeout', fu: 'completed' });
    expect(steps(c.id)).toMatchObject({ if: 'completed:no', none: 'completed' });
    const sent = db.all("SELECT to_email,subject FROM messages WHERE workspace_id=? AND direction='out' AND status='sent' ORDER BY sent_at", ws);
    expect(sent).toEqual([{ to_email: 'a@x.test', subject: 'Hi Ana' }, { to_email: 'b@x.test', subject: 'Hi Ben' }, { to_email: 'b@x.test', subject: 'Re: Hi Ben' }]);
  });
  it('survives a restart in the middle of a delay without doing anything twice', async () => {
    const { ws } = await workspace(env);
    const id = await publish(ws, spec([['t', 'trigger.contact_created'], ['one', 'action.score', { amount: 5 }], ['d', 'logic.delay', { amount: 3, unit: 'hours' }], ['two', 'action.score', { amount: 7 }]], ['t>one', 'one>d', 'd>two']));
    const c = await add(ws, 'r@x.test'); await run(10);
    expect(steps(runs(id)[0].id)).toMatchObject({ one: 'completed', d: 'waiting' });
    // As after a crash: a job was left marked as running.
    db.run("UPDATE jobs SET status='running' WHERE type='step' AND status='queued' AND workspace_id=?", ws);
    recover(); await run(10);
    expect(db.get('SELECT score FROM contacts WHERE id=?', c.id)!.score).toBe(5);
    await t.advance(4 * 36e5, 36e5);
    expect(db.get('SELECT score FROM contacts WHERE id=?', c.id)!.score).toBe(12);
    expect(runs(id)[0].status).toBe('completed');
  });
  it('lets a contact in once, joins branches once and stops chains of workflows', async () => {
    const { ws } = await workspace(env);
    const id = await publish(ws, spec([['t', 'trigger.contact_created'], ['b', 'logic.branch'], ['x', 'action.tags', { add: ['x'] }], ['y', 'action.tags', { add: ['y'] }], ['j', 'action.score', { amount: 1 }]], ['t>b', 'b>x', 'b>y', 'x>j', 'y>j']));
    const c = await add(ws, 'j@x.test'); await run(15);
    expect(runs(id)).toHaveLength(1);
    expect(db.get('SELECT score FROM contacts WHERE id=?', c.id)!.score).toBe(1);
    // Two workflows that would trigger each other for ever.
    const loop = await publish(ws, spec([['t', 'trigger.score_reached', { threshold: 10 }], ['down', 'action.score', { mode: 'set', amount: 0 }], ['up', 'action.score', { mode: 'set', amount: 50 }]], ['t>down', 'down>up'], { reentry: 'always' }));
    await env.api('POST', `/w/${ws}/contacts/${c.id}/score`, { delta: 20 }); await run(80);
    expect(runs(loop).length).toBeGreaterThan(0); expect(runs(loop).length).toBeLessThan(12);
  });
  it('tests a workflow without any effect', async () => {
    const { ws, account } = await workspace(env), c = await add(ws, 'test@x.test', { company: 'T' });
    const before = db.scalar('SELECT count(*) FROM messages');
    const w = (await env.api('POST', `/w/${ws}/workflows`, { spec: spec([['t', 'trigger.contact_created'], ['m', 'action.send_email', { accountId: account, subject: 'Hi {{contact.company}}', html: '<p>x</p>' }], ['w', 'logic.wait_reply', { amount: 9, unit: 'days' }], ['s', 'action.score', { amount: 5 }], ['h', 'action.http', { url: 'https://example.com', method: 'POST' }]], ['t>m', 'm>w', 'w:replied>s', 's>h']) })).body;
    const r = (await env.api('POST', `/w/${ws}/workflows/${w.id}/test`, { contactId: c.id, reply: true })).body;
    expect(r.run.status).toBe('completed');
    expect(r.run.steps.map((s: any) => s.node_id)).toEqual(['t', 'm', 'w', 's', 'h']);
    expect(r.run.steps.find((s: any) => s.node_id === 'm').output).toMatchObject({ simulated: true, subject: 'Hi T' });
    expect(db.scalar('SELECT count(*) FROM messages')).toBe(before);
    expect(db.get('SELECT score FROM contacts WHERE id=?', c.id)!.score).toBe(0);
    // Without a contact an invented one stands in, except where a live run would have none.
    const sample = (await env.api('POST', `/w/${ws}/workflows/${w.id}/test`, { reply: true })).body;
    expect(sample.run.status).toBe('completed');
    expect(sample.run.steps.find((s: any) => s.node_id === 'm').output).toMatchObject({ simulated: true, subject: 'Hi Example Ltd' });
    const hook = (await env.api('POST', `/w/${ws}/webhooks`, { name: 'In' })).body.id;
    const bare = (await env.api('POST', `/w/${ws}/workflows`, { spec: spec([['t', 'trigger.webhook', { webhookId: hook }], ['s', 'action.score', { amount: 5 }]], ['t>s']) })).body;
    expect((await env.api('POST', `/w/${ws}/workflows/${bare.id}/test`, {})).body.run.status).toBe('failed');
  });
  it('keeps a running contact on the version it started with, and can pause and cancel', async () => {
    const { ws } = await workspace(env);
    const s = spec([['t', 'trigger.contact_created'], ['d', 'logic.delay', { amount: 1, unit: 'hours' }], ['v', 'action.tags', { add: ['v1'] }]], ['t>d', 'd>v']);
    const id = await publish(ws, s), c = await add(ws, 'v@x.test'); await run(8);
    const s2 = structuredClone(s) as any; s2.nodes[2].config.add = ['v2'];
    const up = (await env.api('PUT', `/w/${ws}/workflows/${id}`, { spec: s2 })).body;
    expect((await env.api('PUT', `/w/${ws}/workflows/${id}`, { spec: s2, expectUpdatedAt: '2000-01-01' })).status).toBe(409);
    await env.api('POST', `/w/${ws}/workflows/${id}/publish`, { expectUpdatedAt: up.updated_at });
    expect((await env.api('GET', `/w/${ws}/workflows/${id}`)).body.versions).toHaveLength(2);
    await env.api('POST', `/w/${ws}/workflows/${id}/pause`); await t.advance(2 * 36e5, 36e5);
    expect(steps(runs(id)[0].id).v).toBeUndefined();
    await env.api('POST', `/w/${ws}/workflows/${id}/resume`); await t.advance(5 * 60_000);
    expect((await env.api('GET', `/w/${ws}/contacts/${c.id}`)).body.tags).toEqual(['v1']);
    await add(ws, 'v3@x.test'); await run(8);
    await env.api('POST', `/w/${ws}/runs/${runs(id)[1].id}/cancel`); await t.advance(2 * 36e5, 36e5);
    expect(runs(id)[1].status).toBe('cancelled'); expect(steps(runs(id)[1].id).v).toBeUndefined();
  });
  it('runs a schedule, and only once after the computer was off', async () => {
    const { ws } = await workspace(env);
    t.set('2027-06-01T08:00:00Z');
    const id = await publish(ws, spec([['t', 'trigger.schedule', { cron: '0 9 * * *', timezone: 'UTC' }], ['n', 'action.notify', { title: 'Morning' }]], ['t>n']));
    await t.advance(2 * 36e5, 10 * 60_000);
    expect(runs(id)).toHaveLength(1);
    t.jump(4 * 864e5); await run(10);
    expect(runs(id)).toHaveLength(2);
  });
});

describe('AI steps', () => {
  it('waits for an agent, then holds the AI-written email for approval', async () => {
    const { ws, account } = await workspace(env);
    await env.api('PUT', `/w/${ws}/ai`, { provider: 'agent' });
    const id = await publish(ws, spec([['t', 'trigger.contact_created'], ['ai', 'ai.email', { instructions: 'Say hello' }], ['m', 'action.send_email', { accountId: account, subject: '{{nodes.ai.subject}}', html: '{{nodes.ai.html}}' }]], ['t>ai', 'ai>m']));
    await add(ws, 'ai@x.test', { first_name: 'Ida' }); await run(10);
    const { token } = (await env.api('POST', '/tokens', { name: 'Claude', scopes: ['read', 'leads', 'execute'], workspaces: [ws] })).body, agent = env.as(token);
    const { task } = (await agent('POST', `/w/${ws}/ai/tasks/claim`, {})).body;
    expect(task.kind).toBe('email');
    expect((await agent('POST', `/w/${ws}/ai/tasks/${task.id}/complete`, { result: { nonsense: 1 } })).status).toBe(400);
    expect((await agent('POST', `/w/${ws}/ai/tasks/${task.id}/complete`, { result: { subject: 'Hello Ida', body: 'Hi Ida,\n\n<script>x</script> {{contact.email}}' } })).status).toBe(200);
    await run(15);
    const m = db.get('SELECT * FROM messages WHERE run_id=?', runs(id)[0].id)!;
    expect(m).toMatchObject({ status: 'draft', ai_generated: 1, subject: 'Hello Ida' });
    expect(m.html).not.toContain('<script'); expect(m.html).not.toContain('ai@x.test');
    await t.advance(60_000, 10_000);
    expect(db.get('SELECT status FROM messages WHERE id=?', m.id)!.status).toBe('draft');
  });
  it('fails clearly when no AI is set up', async () => {
    const { ws } = await workspace(env);
    const id = await publish(ws, spec([['t', 'trigger.contact_created'], ['ai', 'ai.summarize']], ['t>ai'])).catch(() => null);
    if (!id) return; // publishing already refused it
    await add(ws, 'noai@x.test'); await run(10);
    expect(runs(id)[0].status).toBe('failed'); expect(runs(id)[0].error).toMatch(/AI/);
  });
});

describe('HTTP and webhooks', () => {
  it('blocks private addresses unless a person approved the host', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
    for (const ip of ['93.184.216.34', '2606:2800:220:1::1']) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false]);
    const call = (url: string, approvedHosts: string[]) => safeRequest({ url, method: 'GET', headers: {}, approvedHosts, timeoutMs: 2000 });
    await expect(call('https://example.com/', [])).rejects.toThrow('not an approved host');
    await expect(call('http://example.com/', ['example.com'])).rejects.toThrow('https');
    await expect(call('https://127.0.0.1/', ['127.0.0.1'])).rejects.toThrow('Private');
    await expect(call('https://localhost/', ['localhost'])).rejects.toThrow('private address');
    await expect(call('https://2130706433/', ['127.0.0.1'])).rejects.toThrow('Private');
  });
  it('cannot have its JSON body rewritten by contact data', async () => {
    const { ws } = await workspace(env), sent: any[] = [];
    vi.spyOn(https, 'request').mockImplementation(((_u: any, o: any, cb: any) => { const req: any = new PassThrough(); req.end = (b: string) => { sent.push({ body: b, key: o.headers['idempotency-key'] }); const res: any = Readable.from([Buffer.from('{"id":7}')]); res.statusCode = 200; res.headers = {}; cb(res); }; return req; }) as any);
    await env.api('PATCH', `/w/${ws}`, { settings: { approvedHosts: ['api.partner.example'] } });
    const id = await publish(ws, spec([['t', 'trigger.contact_created'], ['h', 'action.http', { url: 'https://api.partner.example/in', method: 'POST', body: '{"name":"{{contact.first_name}}"}' }], ['n', 'action.score', { amount: 1 }]], ['t>h', 'h>n']));
    await add(ws, 'h1@x.test', { first_name: 'Q"},"x":{"' }); await run(20);
    expect(runs(id)[0]).toMatchObject({ status: 'completed', error: null });
    expect(JSON.parse(sent[0].body)).toEqual({ name: 'Q"},"x":{"' }); expect(sent[0].key).toBeTruthy(); expect(sent).toHaveLength(1);
    vi.restoreAllMocks();
  });
  it('starts from a webhook once per delivery', async () => {
    const { ws } = await workspace(env);
    const h = (await env.api('POST', `/w/${ws}/webhooks`, { name: 'Shop' })).body;
    const id = await publish(ws, spec([['t', 'trigger.webhook', { webhookId: h.id, emailPath: 'customer.email' }], ['s', 'action.upsert_contact', { fields: { company: '{{trigger.body.shop}}' } }]], ['t>s'], { reentry: 'always' }));
    const call = (key: string, k = h.key) => env.as('')('POST', `/hooks/${k}`, { customer: { email: 'buyer@x.test' }, shop: 'Corner' }, { 'idempotency-key': key });
    expect((await call('1')).status).toBe(200); await call('1'); await call('2');
    expect((await call('1', 'nope')).status).toBe(404);
    await run(15);
    expect(runs(id)).toHaveLength(2);
    expect((await env.api('GET', `/w/${ws}/contacts?q=buyer`)).body.rows[0].company).toBe('Corner');
  });
  it('turns form submissions into leads, and treats bots as spam', async () => {
    const { ws } = await workspace(env);
    const f = await env.api('POST', `/w/${ws}/forms`, { name: 'Contact', fields: [{ key: 'full_name', label: 'Name', type: 'text', required: true }, { key: 'email', label: 'Email', type: 'email', required: true }] });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
    const id = await publish(ws, spec([['t', 'trigger.form_submitted', { formId: f.body.id }], ['s', 'action.tags', { add: ['web'] }]], ['t>s']));
    const send = (data: object, extra = {}) => env.as('')('POST', `/public/forms/${f.body.key}`, JSON.stringify({ data, elapsed: 9000, attribution: { utm_source: 'google' }, ...extra }), { 'content-type': 'text/plain', origin: 'https://site.example' });
    expect((await send({ full_name: 'Web Lead', email: 'web@x.test' })).body.ok).toBe(true);
    expect((await send({ full_name: 'Bot', email: 'bot@x.test', _hp: 'http://spam' })).body).toEqual({ ok: true });
    expect((await send({ full_name: 'No email' })).status).toBe(400);
    await run(10);
    const { rows } = (await env.api('GET', `/w/${ws}/contacts`)).body;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ first_name: 'Web', last_name: 'Lead', source: 'website_form' });
    expect(JSON.stringify(rows[0].source_detail)).toContain('google');
    expect(runs(id)).toHaveLength(1);
  });
});

it('lays out steps that came without positions and leaves arranged ones alone', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((id) => ({ id, position: { x: 0, y: 0 } })), edges = [['a', 'b'], ['b', 'c'], ['b', 'd']].map(([source, target]) => ({ source, target }));
  const out = arrange(nodes, edges), at = (id: string) => out.find((n) => n.id === id)!.position;
  expect(at('b').x).toBeGreaterThan(at('a').x); expect(at('c').x).toBe(at('d').x); expect(at('c').y).not.toBe(at('d').y);
  const mine = [{ id: 'a', position: { x: 5, y: 9 } }, { id: 'b', position: { x: 0, y: 0 } }]; expect(arrange(mine, [])).toBe(mine);
  expect(arrange(nodes, [{ source: 'a', target: 'b' }, { source: 'b', target: 'a' }])).toHaveLength(4);
});
