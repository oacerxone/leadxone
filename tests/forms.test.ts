import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, workspace, type Env } from './helper.ts';

let env: Env;
beforeAll(async () => { env = await boot(); });
afterAll(() => env.stop());

it('stores a retried enquiry once and records consent only for a clear yes', async () => {
  const { ws } = await workspace(env);
  const made = await env.api('POST', `/w/${ws}/forms`, { name: 'Contact', status: 'active', fields: [{ key: 'email', label: 'Email', type: 'email', required: true }, { key: 'agree', label: 'Send me news', type: 'consent' }], settings: {} });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const send = (data: object, requestId?: string) => env.api('POST', `/public/forms/${made.body.key}`, JSON.stringify({ data, elapsed: 9000, requestId }), { 'content-type': 'text/plain' });
  const id = '0b8f1c1e-7a1e-4d59-9f0e-2f1f5f0a1b2c';
  expect((await send({ email: 'a@x.test', agree: 'yes' }, id)).status).toBeLessThan(300);
  expect((await send({ email: 'a@x.test', agree: 'yes' }, id)).status).toBeLessThan(300);
  expect((await env.api('GET', `/w/${ws}/forms/${made.body.id}/submissions`)).body).toHaveLength(1);
  await send({ email: 'b@x.test', agree: 'no' });
  const rows = (await env.api('GET', `/w/${ws}/contacts`)).body.rows as any[];
  expect(rows.find((c) => c.email === 'a@x.test').consent).toBe('granted'); expect(rows.find((c) => c.email === 'b@x.test').consent).not.toBe('granted');
  expect((await env.api('POST', `/public/forms/${made.body.key}`, '[1]', { 'content-type': 'text/plain' })).status).toBe(400);
});
