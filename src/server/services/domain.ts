import { Resolver } from 'node:dns/promises';
import { db, owned, bad, audit, type Actor } from '../ctx.ts';
import { iso, type Row } from '../db.ts';
import { normEmail } from '../util.ts';
import { DNS_HOSTS, MAIL_HOSTS, OTHER_HOST, freeHost, hostByKey, type MailHost } from '../../shared/mailhosts.ts';

const system = new Resolver({ timeout: 4000, tries: 2 });
/** Replaced in tests, which never touch the network. */
export const lookup = {
  txt: async (n: string) => (await system.resolveTxt(n)).map((x) => x.join('')),
  mx: async (n: string) => (await system.resolveMx(n)).sort((a, b) => a.priority - b.priority).map((x) => x.exchange.toLowerCase().replace(/\.$/, '')).filter(Boolean),
  ns: async (n: string) => (await system.resolveNs(n)).map((x) => x.toLowerCase()),
};
/** null = the question could not be answered, which is not the same as "there is no record". */
async function find(kind: 'txt' | 'mx' | 'ns', name: string): Promise<string[] | null> {
  try { return await lookup[kind](name); } catch (e: any) { return ['ENOTFOUND', 'ENODATA'].includes(e.code) ? [] : null; }
}
/** The registered domain is where the name servers are; records are entered relative to it. */
async function zoneOf(domain: string) {
  const parts = domain.split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const zone = parts.slice(i).join('.'), ns = await find('ns', zone);
    if (ns?.length) return { zone, ns };
  }
  return { zone: domain, ns: [] as string[] };
}
const domainOf = (email: string) => { const e = normEmail(email); if (!e) throw bad('Enter a complete email address, such as anna@example.com.'); return e.split('@')[1]; };

/** Works out where a mailbox lives, so that a person does not need to know server names. */
export async function detectHost(email: string) {
  const domain = domainOf(email), free = freeHost(domain);
  // A receiving server is only a good guess for sending when it is the usual all-in-one mail host.
  const own = (mx: string[]) => mx.find((m) => m === domain || m === `mail.${domain}` || m === `smtp.${domain}`) ?? `mail.${domain}`;
  const out = (h: MailHost, found: boolean, mx: string[] = [], offline = false) => ({ domain, host: h.key, name: h.name, provider: h.provider, free: !!h.free, found, offline, noMail: false,
    smtp: h.smtp ? { host: h.smtp[0], port: h.smtp[1], security: h.smtp[2] } : { host: own(mx), port: 465, security: 'tls' },
    imap: h.imap ? { host: h.imap[0], port: h.imap[1] } : { host: own(mx), port: 993 } });
  if (free) return out(free, true);
  const mx = await find('mx', domain);
  if (!mx) return out(OTHER_HOST, false, [], true);
  if (!mx.length) return { ...out(OTHER_HOST, false), noMail: true };
  const h = MAIL_HOSTS.find((x) => x.mx && mx.some((m) => x.mx!.test(m)));
  return out(h ?? OTHER_HOST, !!h, mx);
}

export type CheckStatus = 'ok' | 'warn' | 'missing' | 'unknown';
export interface DomainCheck { key: 'spf' | 'dkim' | 'dmarc'; status: CheckStatus; found: string | null; message: string; record?: { type: 'TXT'; host: string; value: string; replace?: boolean } }
export interface DomainReport { domain: string; host: string; status: 'ready' | 'attention' | 'failed' | 'unknown' | 'personal'; checks: DomainCheck[]; dns: { name: string; url: string } | null; at: string; selector?: string }

export function spfCheck(records: string[], h: MailHost, at: string): DomainCheck {
  const spf = records.filter((r) => /^v=spf1(\s|$)/i.test(r)), c = { key: 'spf' as const };
  const need = h.spf, match = h.spfMatch ?? (need ? new RegExp(need.replace(/[.]/g, '\\.').replace('_spf', '_?spf'), 'i') : null);
  if (!spf.length) return { ...c, status: 'missing', found: null, message: 'No record says which servers may send for your domain.', record: need ? { type: 'TXT', host: at, value: `v=spf1 ${need} ~all` } : undefined };
  const terms = [...new Set(spf.flatMap((r) => r.trim().split(/\s+/).slice(1)))], ends = /^([~?+-]?all|redirect=.*)$/i;
  const body = terms.filter((t) => !ends.test(t)), end = terms.filter((t) => ends.test(t)), join = (b: string[]) => ['v=spf1', ...b, end.find((t) => !/^\+?all$/i.test(t)) ?? '~all'].join(' ');
  const full = need && !body.some((t) => match!.test(t)) ? [...body, need] : body;
  if (spf.length > 1) return { ...c, status: 'warn', found: spf.join('\n'), message: 'There are several SPF records. Only one is allowed, so receivers ignore them all. Delete them and add this single one.', record: { type: 'TXT', host: at, value: join(full), replace: true } };
  if (end.some((t) => /^\+?all$/i.test(t))) return { ...c, status: 'warn', found: spf[0], message: 'The record lets every server in the world send as you. Replace it.', record: { type: 'TXT', host: at, value: join(full), replace: true } };
  if (match && !body.some((t) => match.test(t)) && !end.some((t) => /^redirect=/i.test(t)))
    return { ...c, status: 'warn', found: spf[0], message: `The record does not name ${h.name}. Change the existing record; do not add a second one.`, record: need ? { type: 'TXT', host: at, value: join(full), replace: true } : undefined };
  return { ...c, status: 'ok', found: spf[0], message: need || match ? `${h.name} may send for your domain.` : 'A record is in place, but we do not know your provider, so ask them whether it covers the server you use.' };
}

async function report(email: string, provider: string, hostKey: string | undefined, selector?: string): Promise<DomainReport> {
  const domain = domainOf(email), at = iso(), service = provider === 'resend' || provider === 'postmark';
  if (freeHost(domain)) return { domain, host: freeHost(domain)!.key, status: 'personal', checks: [], dns: null, at };
  const { zone, ns } = await zoneOf(domain), rel = (n: string) => (n === zone ? '@' : n.slice(0, -zone.length - 1));
  const host = service || !hostKey ? OTHER_HOST : hostByKey(hostKey), d = DNS_HOSTS.find(([re]) => ns.some((n) => re.test(n)));
  const checks: DomainCheck[] = [], unknown = (key: DomainCheck['key']): DomainCheck => ({ key, status: 'unknown', found: null, message: 'The lookup did not get an answer. Check your internet connection and try again.' });

  if (!service) { const txt = await find('txt', domain); checks.push(txt ? spfCheck(txt, host, rel(domain)) : unknown('spf')); }

  const names = selector ? [selector] : provider === 'resend' ? ['resend'] : host.selectors ?? [];
  const got = await Promise.all(names.map(async (s) => ({ s, r: await find('txt', `${s}._domainkey.${domain}`) })));
  const key = got.find((g) => g.r?.some((x) => /(^|;)\s*p=[A-Za-z0-9+/]/.test(x)));
  if (key) checks.push({ key: 'dkim', status: 'ok', found: `${key.s}._domainkey.${domain}`, message: 'A signing key is published for your domain. Make sure signing is switched on at your provider.' });
  else if (got.length && got.every((g) => !g.r)) checks.push(unknown('dkim'));
  else if (selector || host.fixedSelector || host.key === 'google' || provider === 'resend') checks.push({ key: 'dkim', status: 'missing', found: null, message: selector ? `Nothing was found at ${selector}._domainkey.${domain}.` : `No signature key was found for ${service ? 'Resend' : host.name}. Turn signing on there, then add the record it gives you.` });
  else checks.push({ key: 'dkim', status: 'unknown', found: null, message: 'No key was found under the usual names. If your provider shows a selector name, enter it below.' });

  let dmarc = await find('txt', `_dmarc.${domain}`);
  if (dmarc && !dmarc.some((x) => /^v=DMARC1/i.test(x)) && zone !== domain) dmarc = await find('txt', `_dmarc.${zone}`);
  const rec = dmarc?.find((x) => /^v=DMARC1/i.test(x));
  if (!dmarc) checks.push(unknown('dmarc'));
  else if (!rec || !/;\s*p=(none|quarantine|reject)/i.test(rec)) checks.push({ key: 'dmarc', status: rec ? 'warn' : 'missing', found: rec ?? null, message: rec ? 'The record has no valid policy.' : 'Nothing tells receivers what to do with email that pretends to be you.', record: { type: 'TXT', host: rel(`_dmarc.${zone}`), value: 'v=DMARC1; p=none', replace: !!rec } });
  else checks.push({ key: 'dmarc', status: 'ok', found: rec, message: 'Receivers know how to treat email that pretends to be you.' });

  const s = (k: string) => checks.find((c) => c.key === k)?.status;
  // Large mailbox providers require at least one of SPF and DKIM. A sending service verifies the domain itself.
  const status = checks.every((c) => c.status === 'ok') ? 'ready' : !service && s('spf') === 'missing' && s('dkim') !== 'ok' ? 'failed' : checks.every((c) => c.status === 'unknown') ? 'unknown' : 'attention';
  return { domain, host: host.key, status, checks, dns: d ? { name: d[1], url: d[2] } : null, at, ...(selector ? { selector } : {}) };
}
export async function checkDomain(ws: string, accountId: string, o: { selector?: string }, actor: Actor): Promise<DomainReport> {
  const a = owned('email_accounts', ws, accountId, 'Email account');
  if (a.provider === 'sandbox') throw bad('The practice account sends nothing, so it has no domain to check.');
  const host = a.provider === 'microsoft' ? 'microsoft' : a.provider === 'gmail' ? 'google' : a.config.host ?? MAIL_HOSTS.find((h) => h.smtp && h.smtp[0] === a.config.smtpHost && !h.free)?.key;
  const selector = o.selector ?? a.domain_check?.selector, r = await report(a.from_email, a.provider, host, selector || undefined);
  // The address may have been changed while the lookups ran.
  if (db.get('SELECT from_email FROM email_accounts WHERE id=?', a.id)?.from_email === a.from_email) db.update('email_accounts', a.id, { domain_check: r });
  audit(ws, actor, 'email_account.domain_checked', 'email_account', a.id, { domain: r.domain, status: r.status });
  return r;
}
/** What a campaign must know about the sender's domain. */
export function domainIssue(a: Row): { level: 'error' | 'warning'; message: string } | null {
  if (a.provider === 'sandbox') return null;
  const domain = a.from_email.split('@')[1], d = a.domain_check as DomainReport | null, where = 'Open Integrations and choose "Check domain".';
  if (freeHost(domain)) return { level: 'warning', message: `${a.from_email} is a personal address. It suits small, personal sequences. For regular marketing, use an address on your own domain.` };
  if (!d) return { level: 'warning', message: `The domain ${domain} has not been checked yet. ${where}` };
  if (d.status === 'failed') return { level: 'error', message: `${domain} is not verified for sending, so much of this email would be rejected or go to spam. Open Integrations and choose "Domain not verified" next to the account.` };
  if (d.status === 'attention') return { level: 'warning', message: `${domain} is only partly verified, so some email may go to spam. Open Integrations and choose the domain link next to the account.` };
  return null;
}
