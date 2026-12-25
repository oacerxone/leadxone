import { createHmac } from 'node:crypto';

/** Official Graph / Marketing API only. The version is configurable because Meta retires them. */
export const DEFAULT_VERSION = 'v26.0';
export class MetaError extends Error { constructor(message: string, public code: number, public kind: 'auth' | 'permission' | 'rate' | 'invalid' | 'retry', public ambiguous = false) { super(message); } }
export interface MetaConfig { base?: string; version?: string }
export class Meta {
  constructor(private token: string, private cfg: MetaConfig, private appSecret?: string) {}
  private async request(method: string, path: string, params: Record<string, unknown> = {}): Promise<any> {
    const base = `${this.cfg.base ?? 'https://graph.facebook.com'}/${this.cfg.version || DEFAULT_VERSION}`;
    const u = new URL(path.startsWith('http') ? path : `${base}/${path.replace(/^\//, '')}`);
    if (u.origin !== new URL(base).origin) throw new MetaError('Unexpected paging address.', 0, 'invalid');
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    if (this.appSecret) p.set('appsecret_proof', createHmac('sha256', this.appSecret).update(this.token).digest('hex'));
    if (method === 'GET') { p.forEach((v, k) => u.searchParams.set(k, v)); u.searchParams.delete('access_token'); }
    let r: Response;
    try { r = await fetch(u, { method, redirect: 'error', headers: { authorization: `Bearer ${this.token}` }, ...(method === 'POST' ? { body: p } : {}), signal: AbortSignal.timeout(45_000) }); } catch (e: any) { throw new MetaError(`Meta could not be reached (${e.cause?.code ?? e.message}).`, 0, 'retry', method === 'POST'); }
    const j: any = await r.json().catch(() => null);
    if (r.ok && !j?.error) return j;
    const e = j?.error ?? {}, code = Number(e.code ?? r.status), msg = e.error_user_msg || e.message || `Meta answered ${r.status}`;
    const kind = code === 190 || code === 102 ? 'auth' : code === 10 || (code >= 200 && code < 300) ? 'permission' : [4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014) ? 'rate' : r.status >= 500 || e.is_transient ? 'retry' : 'invalid';
    throw new MetaError(msg, code, kind, method === 'POST' && kind === 'retry');
  }
  get(path: string, params?: Record<string, unknown>) { return this.request('GET', path, params); }
  post(path: string, params?: Record<string, unknown>) { return this.request('POST', path, params); }
  async all(path: string, params: Record<string, unknown> = {}, max = 2000): Promise<any[]> {
    const out: any[] = [];
    let r = await this.get(path, { limit: 100, ...params });
    for (;;) { out.push(...(r.data ?? [])); if (!r.paging?.next || out.length >= max) return out; r = await this.get(r.paging.next); }
  }
}
