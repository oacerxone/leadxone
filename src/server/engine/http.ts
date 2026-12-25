import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';

/** Addresses a workflow must never reach: loopback, private, link-local, metadata, multicast and friends. */
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['2002::', 16]] as const) blocked.addSubnet(a, p, 'ipv6');
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped) return isPrivateAddress(mapped);
  if (/^::ffff:/i.test(ip)) return true;
  const v = net.isIP(ip);
  return v === 0 ? true : blocked.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}
/** The check happens in the connection's own DNS lookup, so the address that is checked is the address that is used. */
const guardedLookup = (host: string, opts: any, cb: any) => dns.lookup(host, { ...opts, all: true }, (err, list: any) => {
  if (err) return cb(err);
  const bad = list.find((x: any) => isPrivateAddress(x.address));
  if (bad || !list.length) return cb(new Error(`${host} points to a private address, which workflows may not call.`));
  return opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
});
export interface SafeResponse { status: number; body: unknown; retryAfter?: number }
export function safeRequest(o: { url: string; method: string; headers: Record<string, string>; body?: string; approvedHosts: string[]; timeoutMs: number }): Promise<SafeResponse> {
  return new Promise((ok, no) => {
    let u: URL;
    try { u = new URL(o.url); } catch { return no(new Error('The address is not valid.')); }
    if (u.protocol !== 'https:') return no(new Error('Only https addresses can be called.'));
    if (u.username || u.password) return no(new Error('Do not put credentials in the address.'));
    if (!o.approvedHosts.includes(u.hostname)) return no(new Error(`${u.hostname} is not an approved host.`));
    if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && isPrivateAddress(u.hostname.replace(/^\[|\]$/g, ''))) return no(new Error('Private addresses cannot be called.'));
    const headers = Object.fromEntries(Object.entries(o.headers).filter(([k, v]) => /^[\w-]+$/.test(k) && !/^(host|content-length|connection|transfer-encoding)$/i.test(k) && !/[\r\n]/.test(String(v))).map(([k, v]) => [k, String(v)]));
    const req = https.request(u, { method: o.method, headers: { 'user-agent': 'Leadxone', ...(o.body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(o.body)) } : {}), ...headers }, lookup: guardedLookup as any, timeout: o.timeoutMs }, (res) => {
      // Redirects are not followed: the target would not have been approved.
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => { size += c.length; if (size > 1_000_000) { req.destroy(new Error('The answer is larger than 1 MB.')); return; } chunks.push(c); });
      res.on('end', () => { const t = Buffer.concat(chunks).toString('utf8'); let body: unknown = t; try { body = JSON.parse(t); } catch { /* text */ } ok({ status: res.statusCode ?? 0, body, retryAfter: Number(res.headers['retry-after']) || undefined }); });
      res.on('error', no);
    });
    const kill = setTimeout(() => req.destroy(new Error('The request took too long.')), o.timeoutMs);
    req.on('close', () => clearTimeout(kill));
    req.on('timeout', () => req.destroy(new Error('The request took too long.')));
    req.on('error', no);
    req.end(o.body);
  });
}

/* ---------- downloading a file that a person connected ---------- */
export interface Download { status: number; data: Buffer; type: string; url: string }
interface Hop { status: number; location?: string; type: string; data: Buffer }
const isHttps = (u: URL) => { const host = u.hostname.replace(/^\[|\]$/g, ''); if (u.protocol !== 'https:') throw new Error('Only https addresses can be used.'); if (u.username || u.password) throw new Error('Do not put credentials in the address.'); if (net.isIP(host) && isPrivateAddress(host)) throw new Error('Private addresses cannot be used.'); return u; };
const get = (u: URL, max: number, timeoutMs: number) => new Promise<Hop>((ok, no) => {
  const req = https.request(u, { method: 'GET', headers: { 'user-agent': 'Leadxone', accept: '*/*' }, lookup: guardedLookup as any, timeout: timeoutMs }, (res) => {
    const chunks: Buffer[] = []; let size = 0;
    res.on('data', (c: Buffer) => { size += c.length; if (size > max) { req.destroy(new Error(`The file is larger than ${Math.round(max / 1e6)} MB.`)); return; } chunks.push(c); });
    res.on('end', () => ok({ status: res.statusCode ?? 0, location: res.headers.location, type: String(res.headers['content-type'] ?? ''), data: Buffer.concat(chunks) }));
    res.on('error', no);
  });
  const kill = setTimeout(() => req.destroy(new Error('The download took too long.')), timeoutMs);
  req.on('close', () => clearTimeout(kill)); req.on('timeout', () => req.destroy(new Error('The download took too long.'))); req.on('error', no); req.end();
});
/** Follows redirects only to hosts that `allow` accepts, and checks every step like the first one. */
export async function safeDownload(o: { url: string; allow: (host: string) => boolean; maxBytes?: number; timeoutMs?: number; hop?: typeof get }): Promise<Download> {
  let u: URL;
  try { u = new URL(o.url); } catch { throw new Error('The address is not valid.'); }
  for (let i = 0; i < 6; i++) {
    isHttps(u);
    if (!o.allow(u.hostname)) throw new Error(`The address leads on to ${u.hostname}, which was not approved.`);
    const r = await (o.hop ?? get)(u, o.maxBytes ?? 20_000_000, o.timeoutMs ?? 60_000);
    if (![301, 302, 303, 307, 308].includes(r.status) || !r.location) return { status: r.status, data: r.data, type: r.type, url: u.href };
    u = new URL(r.location, u);
  }
  throw new Error('The address keeps redirecting.');
}
