import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../server/config.ts';

export const base = () => process.env.LEADXONE_URL ?? `http://127.0.0.1:${process.env.LEADXONE_PORT ?? 4700}`;
export class CliError extends Error {}
export async function call(method: string, p: string, body?: unknown, auth: Record<string, string> = {}): Promise<any> {
  let r: Response;
  const form = body instanceof FormData;
  try { r = await fetch(`${base()}/api${p}`, { method, headers: { ...auth, ...(body === undefined || form ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : form ? body as FormData : JSON.stringify(body) }); }
  catch { throw new CliError('Leadxone is not running. Start it with: leadxone start'); }
  const type = r.headers.get('content-type') ?? '';
  const out = type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
  if (!r.ok) throw new CliError([(out as any).error ?? `The request failed (${r.status}).`, ...[(out as any).details ?? []].flat().map((d: any) => `  - ${d.message ?? JSON.stringify(d)}`)].join('\n'));
  return out;
}
export const running = async () => { try { const h = await call('GET', '/health'); return h.app === 'leadxone' ? h : null; } catch { return null; } };
export async function loginCode(): Promise<string> {
  const f = path.join(loadConfig().dataDir, 'launcher.key');
  if (!fs.existsSync(f)) throw new CliError(`No launcher key in ${path.dirname(f)}. Start Leadxone once on this computer first.`);
  return (await call('POST', '/auth/code', { key: fs.readFileSync(f, 'utf8').trim() })).code;
}
/** The owner of the data directory acts as the person. With LEADXONE_TOKEN the command has only that key's permissions. */
export async function session(): Promise<(m: string, p: string, b?: unknown) => Promise<any>> {
  if (process.env.LEADXONE_TOKEN) { const auth = { authorization: `Bearer ${process.env.LEADXONE_TOKEN}` }; return (m, p, b) => call(m, p, b, auth); }
  const code = await loginCode();
  const r = await fetch(`${base()}/api/auth/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  const cookie = r.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new CliError('Could not sign in.');
  const auth = { cookie, ...(process.env.LEADXONE_PASSCODE ? { 'x-passcode': process.env.LEADXONE_PASSCODE } : {}) };
  return (m, p, b) => call(m, p, b, auth);
}
