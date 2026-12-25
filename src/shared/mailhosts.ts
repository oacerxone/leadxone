/** What is known about mail hosts, so a person only has to type an address. */
export interface MailHost {
  key: string; name: string; provider: 'gmail' | 'microsoft' | 'smtp'; free?: boolean;
  smtp?: [string, number, 'tls' | 'starttls']; imap?: [string, number];
  /** Domains of personal addresses, and patterns of the MX host for business domains. */
  domains?: string[]; mx?: RegExp; spf?: string; spfMatch?: RegExp; selectors?: string[]; fixedSelector?: boolean;
}
export const MAIL_HOSTS: MailHost[] = [
  { key: 'google', name: 'Google Workspace', provider: 'smtp', smtp: ['smtp.gmail.com', 587, 'starttls'], imap: ['imap.gmail.com', 993], mx: /(^|\.)(google|googlemail)\.com$/, spf: 'include:_spf.google.com', selectors: ['google'] },
  { key: 'gmail', name: 'Gmail', provider: 'smtp', free: true, smtp: ['smtp.gmail.com', 587, 'starttls'], imap: ['imap.gmail.com', 993], domains: ['gmail.com', 'googlemail.com'] },
  { key: 'microsoft', name: 'Microsoft 365', provider: 'microsoft', mx: /\.(outlook|office365)\.com$|\.mx\.microsoft$/, spf: 'include:spf.protection.outlook.com', selectors: ['selector1', 'selector2'], fixedSelector: true },
  { key: 'outlook', name: 'Outlook.com', provider: 'microsoft', free: true, domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'outlook.fr', 'outlook.de', 'hotmail.co.uk', 'hotmail.fr'] },
  { key: 'yahoo', name: 'Yahoo Mail', provider: 'smtp', free: true, smtp: ['smtp.mail.yahoo.com', 465, 'tls'], imap: ['imap.mail.yahoo.com', 993], domains: ['yahoo.com', 'yahoo.co.in', 'yahoo.in', 'yahoo.co.uk', 'yahoo.fr', 'yahoo.de', 'ymail.com', 'rocketmail.com'] },
  { key: 'icloud', name: 'iCloud Mail', provider: 'smtp', free: true, smtp: ['smtp.mail.me.com', 587, 'starttls'], imap: ['imap.mail.me.com', 993], domains: ['icloud.com', 'me.com', 'mac.com'] },
  { key: 'aol', name: 'AOL Mail', provider: 'smtp', free: true, smtp: ['smtp.aol.com', 465, 'tls'], imap: ['imap.aol.com', 993], domains: ['aol.com'] },
  { key: 'zoho', name: 'Zoho Mail', provider: 'smtp', smtp: ['smtp.zoho.com', 465, 'tls'], imap: ['imap.zoho.com', 993], mx: /(^|\.)zoho(mail)?\.[a-z.]+$/, spfMatch: /include:[^\s]*zoho/, selectors: ['zoho', 'zmail', 'default'] },
  { key: 'hostinger', name: 'Hostinger Email', provider: 'smtp', smtp: ['smtp.hostinger.com', 465, 'tls'], imap: ['imap.hostinger.com', 993], mx: /(^|\.)hostinger\.[a-z]+$/, spf: 'include:_spf.mail.hostinger.com', selectors: ['hostingermail-a', 'hostingermail-b', 'hostingermail-c', 'hostingermail1'] },
  { key: 'titan', name: 'Titan Email', provider: 'smtp', smtp: ['smtp.titan.email', 465, 'tls'], imap: ['imap.titan.email', 993], mx: /(^|\.)titan\.email$/, spf: 'include:spf.titan.email', selectors: ['titan1', 'titan2'] },
  { key: 'namecheap', name: 'Namecheap Private Email', provider: 'smtp', smtp: ['mail.privateemail.com', 465, 'tls'], imap: ['mail.privateemail.com', 993], mx: /(^|\.)privateemail\.com$/, spf: 'include:spf.privateemail.com', selectors: ['default'] },
  { key: 'fastmail', name: 'Fastmail', provider: 'smtp', smtp: ['smtp.fastmail.com', 465, 'tls'], imap: ['imap.fastmail.com', 993], mx: /(^|\.)messagingengine\.com$/, spf: 'include:spf.messagingengine.com', selectors: ['fm1', 'fm2', 'fm3'], fixedSelector: true },
  { key: 'godaddy', name: 'GoDaddy Email', provider: 'smtp', smtp: ['smtpout.secureserver.net', 465, 'tls'], imap: ['imap.secureserver.net', 993], mx: /(^|\.)secureserver\.net$/, spf: 'include:secureserver.net', selectors: ['default'] },
];
export const OTHER_HOST: MailHost = { key: 'other', name: 'My web host or another provider', provider: 'smtp', selectors: ['default', 'mail', 'dkim', 's1', 's2', 'k1', 'x', 'google', 'selector1'] };
export const hostByKey = (k?: string | null) => MAIL_HOSTS.find((h) => h.key === k) ?? OTHER_HOST;
export const freeHost = (domain: string) => MAIL_HOSTS.find((h) => h.domains?.includes(domain)) ?? null;

/** Where people edit their DNS records, found from the name servers. */
export const DNS_HOSTS: [RegExp, string, string][] = [
  [/cloudflare\.com$/, 'Cloudflare', 'https://dash.cloudflare.com'], [/domaincontrol\.com$/, 'GoDaddy', 'https://dcc.godaddy.com'], [/registrar-servers\.com$/, 'Namecheap', 'https://ap.www.namecheap.com'],
  [/(dns-parking|hostinger)\.com$/, 'Hostinger', 'https://hpanel.hostinger.com'], [/googledomains\.com$/, 'Squarespace Domains', 'https://account.squarespace.com/domains'], [/squarespacedns\.com$/, 'Squarespace', 'https://account.squarespace.com/domains'],
  [/awsdns-/, 'Amazon Route 53', 'https://console.aws.amazon.com/route53'], [/wixdns\.net$/, 'Wix', 'https://manage.wix.com'], [/ui-dns\./, 'IONOS', 'https://my.ionos.com'], [/digitalocean\.com$/, 'DigitalOcean', 'https://cloud.digitalocean.com/networking/domains'], [/ovh\./, 'OVHcloud', 'https://www.ovh.com/manager'],
];
