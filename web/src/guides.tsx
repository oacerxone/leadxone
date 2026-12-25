import type { ReactNode } from 'react';
import { Check, ExternalLink, Lock } from 'lucide-react';
import clsx from 'clsx';

export const Steps = ({ all, at, small }: { all: string[]; at: number; small?: boolean }) => small ? (at < all.length ? <p className="mb-3 font-medium text-brand-text">Part {at + 1} of {all.length}: {all[at]}</p> : null) : <ol className="mb-6 flex flex-wrap gap-x-5 gap-y-2">{all.map((s, i) => <li key={s} aria-current={i === at ? 'step' : undefined} className={clsx('flex items-center gap-2', i === at ? 'font-semibold text-ink' : 'text-muted')}><span className={clsx('grid size-6 flex-none place-items-center rounded-full text-[.85rem]', i < at ? 'bg-good-soft text-good' : i === at ? 'bg-brand text-white' : 'border border-rule-strong')}>{i < at ? <Check size={14} aria-label="Done" /> : i + 1}</span>{s}</li>)}</ol>;

/** A drawing of another site's screen. It shows what to look for and is never passed off as a screenshot. */
type Line = { text: string; kind?: 'title' | 'text' | 'field' | 'button' | 'code'; hint?: string };
export interface Shot { url: string; lines: Line[] }
export function Drawing({ s }: { s: Shot }) {
  return <figure className="mt-2.5 max-w-[460px] overflow-hidden rounded-xl border border-rule bg-panel text-[.9rem]" role="img" aria-label={`Drawing of ${s.url}: ${s.lines.map((l) => l.text).join(', ')}`}>
    <div className="flex items-center gap-1.5 border-b border-rule px-3 py-2"><span className="size-2 rounded-full bg-[var(--rule-strong)]" /><span className="size-2 rounded-full bg-[var(--rule-strong)]" /><span className="size-2 rounded-full bg-[var(--rule-strong)]" /><span className="ml-2 flex min-w-0 flex-1 items-center gap-1.5 truncate rounded-md bg-surface px-2 py-0.5 text-muted"><Lock size={11} aria-hidden="true" />{s.url}</span></div>
    <div className="space-y-2 bg-surface p-4">{s.lines.map((l) => <div key={l.text} className="flex flex-wrap items-center gap-2.5"><span className={clsx(l.kind === 'title' && 'text-[1.02rem] font-semibold text-ink', l.kind === 'field' && 'min-w-44 rounded-md border border-rule-strong px-2.5 py-1', l.kind === 'button' && 'rounded-md bg-ink px-3 py-1 font-medium text-surface', l.kind === 'code' && 'rounded-md bg-panel px-2.5 py-1 font-mono tracking-wide text-ink', l.hint && 'outline-2 outline-offset-2 outline-brand')}>{l.text}</span>{l.hint && <span className="font-medium text-brand-text">{l.hint}</span>}</div>)}</div>
  </figure>;
}
export interface GuideStep { do: ReactNode; link?: [string, string]; shot?: Shot }
export const Guide = ({ steps }: { steps: GuideStep[] }) => <div><ol className="list-decimal space-y-5 pl-5 marker:font-semibold">{steps.map((s, i) => <li key={i} className="pl-1"><div>{s.do}</div>{s.link && <a className="link mt-1 inline-flex items-center gap-1" href={s.link[1]} target="_blank" rel="noreferrer">{s.link[0]}<ExternalLink size={14} aria-hidden="true" /></a>}{s.shot && <Drawing s={s.shot} />}</li>)}</ol>{steps.some((s) => s.shot) && <p className="mt-3 text-[.88rem] text-muted">The pictures are simplified drawings. The real screens may look a little different.</p>}</div>;

const google: GuideStep[] = [
  { do: <>Turn on <strong>2-Step Verification</strong> in your Google account, if it is not on yet. Google requires it for the next step.</>, link: ['Open Google security settings', 'https://myaccount.google.com/security'], shot: { url: 'myaccount.google.com/security', lines: [{ text: 'How you sign in to Google', kind: 'title' }, { text: '2-Step Verification: On', kind: 'field', hint: 'Must say "On"' }] } },
  { do: <>Create an <strong>app password</strong>. Type <strong>Leadxone</strong> as the name.</>, link: ['Open Google app passwords', 'https://myaccount.google.com/apppasswords'], shot: { url: 'myaccount.google.com/apppasswords', lines: [{ text: 'App passwords', kind: 'title' }, { text: 'Leadxone', kind: 'field', hint: 'Type this name' }, { text: 'Create', kind: 'button', hint: 'Then click here' }] } },
  { do: <>Copy the 16 letters Google shows and paste them below. This is not your normal Google password.</>, shot: { url: 'myaccount.google.com/apppasswords', lines: [{ text: 'Your app password for your device', kind: 'title' }, { text: 'abcd efgh ijkl mnop', kind: 'code', hint: 'Copy all 16 letters' }] } },
];
const app = (name: string, url: string, path: string, extra?: ReactNode): GuideStep[] => [
  { do: <>Sign in to {name} and open <strong>{path}</strong>.{extra && <> {extra}</>}</>, link: [`Open ${name} settings`, `https://${url}`] },
  { do: <>Create an <strong>app password</strong> with the name <strong>Leadxone</strong>, then copy it and paste it below. Your normal password will not work.</>, shot: { url: url.split('/')[0], lines: [{ text: 'App passwords', kind: 'title' }, { text: 'Leadxone', kind: 'field', hint: 'Name' }, { text: 'Generate', kind: 'button', hint: 'Then copy the password' }] } },
];
const own = (where: ReactNode): GuideStep[] => [{ do: <>{where} Use the same email address and password you use to read this mailbox.</> }];
export const CONNECT_GUIDES: Record<string, { minutes: string; steps: GuideStep[]; stuck?: ReactNode }> = {
  google: { minutes: 'About 2 minutes', steps: google, stuck: <>No "App passwords" page? Your Google Workspace administrator may have switched it off. Ask them, or use "Sign in with Google" instead.</> },
  gmail: { minutes: 'About 2 minutes', steps: google, stuck: <>No "App passwords" page? Check that 2-Step Verification is on. Accounts in Google's Advanced Protection cannot use app passwords.</> },
  yahoo: { minutes: 'About 2 minutes', steps: app('Yahoo', 'login.yahoo.com/account/security', 'Security') },
  aol: { minutes: 'About 2 minutes', steps: app('AOL', 'login.aol.com/account/security', 'Security') },
  icloud: { minutes: 'About 2 minutes', steps: app('Apple', 'account.apple.com', 'Sign-In and Security, App-Specific Passwords') },
  zoho: { minutes: 'About 3 minutes', steps: app('Zoho', 'accounts.zoho.com', 'Security, App Passwords', 'Also turn on IMAP access in the settings of Zoho Mail, so that replies can be read.'), stuck: <>If your Zoho account is outside the US, the server names end differently, for example smtp.zoho.eu or smtp.zoho.in. Change them under "Server details".</> },
  fastmail: { minutes: 'About 2 minutes', steps: app('Fastmail', 'app.fastmail.com/settings/security', 'Privacy and Security, App passwords') },
  hostinger: { minutes: 'About 1 minute', steps: own('Hostinger mailboxes use their own password.'), stuck: <>Forgotten it? Open hPanel, Emails, and set a new mailbox password there.</> },
  titan: { minutes: 'About 1 minute', steps: own('Titan mailboxes use their own password. In Titan, allow access from other email apps first.') },
  namecheap: { minutes: 'About 1 minute', steps: own('Private Email mailboxes use their own password.') },
  godaddy: { minutes: 'About 1 minute', steps: own('GoDaddy mailboxes use their own password.'), stuck: <>If you read this mailbox at outlook.office.com, go back and choose Microsoft 365.</> },
  other: { minutes: 'About 3 minutes', steps: [{ do: <>Find the <strong>outgoing (SMTP)</strong> and <strong>incoming (IMAP)</strong> server names. In cPanel, open Email Accounts and choose "Connect Devices". Other hosts list them in their help pages.</>, shot: { url: 'your-host.example/cpanel', lines: [{ text: 'Mail Client Manual Settings', kind: 'title' }, { text: 'Incoming: mail.example.com, port 993', kind: 'field', hint: 'IMAP' }, { text: 'Outgoing: mail.example.com, port 465', kind: 'field', hint: 'SMTP' }] } }, { do: <>Enter them below with the password of this mailbox. We filled in the most common names as a guess.</> }] },
};
export const oauthGuide = (which: 'gmail' | 'microsoft'): GuideStep[] => which === 'microsoft' ? [
  { do: <>Open <strong>App registrations</strong> in Microsoft Entra and choose <strong>New registration</strong>. You do this once. In a company, your administrator may have to do it.</>, link: ['Open Microsoft Entra', 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade'], shot: { url: 'entra.microsoft.com', lines: [{ text: 'Register an application', kind: 'title' }, { text: 'Leadxone', kind: 'field', hint: 'Name' }, { text: 'Any Entra ID Tenant + Personal Microsoft accounts', kind: 'field', hint: 'Account types' }, { text: 'Web', kind: 'field', hint: 'Platform, with the redirect address below' }, { text: 'Register', kind: 'button' }] } },
  { do: <>Under <strong>API permissions</strong>, add the delegated Microsoft Graph permissions <strong>Mail.Send</strong>, <strong>Mail.Read</strong>, <strong>User.Read</strong> and <strong>offline_access</strong>.</> },
  { do: <>Under <strong>Certificates and secrets</strong>, create a client secret and copy its <strong>Value</strong>.</>, shot: { url: 'entra.microsoft.com', lines: [{ text: 'Client secrets', kind: 'title' }, { text: 'Value: k7Q~example', kind: 'code', hint: 'Copy this one' }, { text: 'Secret ID: 1f0c-example', kind: 'code' }] } },
  { do: <>Copy the <strong>Application (client) ID</strong> from the Overview page. Enter both below and sign in.</> },
] : [
  { do: <>Create a project in Google Cloud and turn on the <strong>Gmail API</strong>.</>, link: ['Open Google Cloud', 'https://console.cloud.google.com/apis/library/gmail.googleapis.com'] },
  { do: <>Set up the consent screen. For Google Workspace choose <strong>Internal</strong>. Otherwise add yourself as a test user; Google then asks you to sign in again every 7 days.</> },
  { do: <>Create an <strong>OAuth client</strong> of the type <strong>Web application</strong> with the redirect address below.</>, link: ['Open credentials', 'https://console.cloud.google.com/apis/credentials'], shot: { url: 'console.cloud.google.com', lines: [{ text: 'Create OAuth client ID', kind: 'title' }, { text: 'Web application', kind: 'field', hint: 'Type' }, { text: 'Authorized redirect URI', kind: 'field', hint: 'Paste the address below' }, { text: 'Create', kind: 'button' }] } },
  { do: <>Copy the client ID and the secret into the fields below and sign in.</> },
];
export const DKIM_GUIDE: Record<string, { do: ReactNode; link?: [string, string] }> = {
  google: { do: <>In Google Admin, open Apps, Google Workspace, Gmail, <strong>Authenticate email</strong>. Generate a record, add it to your DNS, then come back and choose <strong>Start authentication</strong>.</>, link: ['Open Google Admin', 'https://admin.google.com/ac/apps/gmail/authenticateemail'] },
  microsoft: { do: <>In Microsoft Defender, open Policies, <strong>Email authentication settings</strong>, DKIM. Choose your domain, add the two CNAME records it shows, then switch signing on.</>, link: ['Open Microsoft Defender', 'https://security.microsoft.com/authentication'] },
  resend: { do: <>In Resend, open <strong>Domains</strong> and copy the records it lists for your domain.</>, link: ['Open Resend', 'https://resend.com/domains'] },
  postmark: { do: <>In Postmark, open Sender Signatures, your domain, <strong>DNS settings</strong>, and copy the records.</>, link: ['Open Postmark', 'https://account.postmarkapp.com/signature_domains'] },
  other: { do: <>In your email provider's settings, look for <strong>DKIM</strong> or <strong>Email authentication</strong>. It gives you a record to add to your DNS.</> },
};
