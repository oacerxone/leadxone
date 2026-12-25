import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { Command } from 'cmdk';
import { Dialog, DropdownMenu, Popover } from 'radix-ui';
import { Activity, BarChart3, Bell, Bot, CheckCheck, ChevronsUpDown, CircleStop, ClipboardList, Contact, FileText, FolderDown, Handshake, Inbox, LayoutList, ListChecks, Mail, Megaphone, Menu as MenuIcon, Moon, PanelLeftClose, PanelLeftOpen, Play, Plug, Plus, Search, Send, Settings, ShieldCheck, Sun, Workflow, type LucideIcon } from 'lucide-react';
import clsx from 'clsx';
import { ago, api, ApiError, AppContext, qc, useAct, useApp, useDebounced, useGet, useStored, useW, type Row } from './lib.tsx';
import { confirmed } from './dialogs.tsx';
import { Btn, Load, Note, Tip } from './ui.tsx';

const page = (f: () => Promise<any>, name: string) => lazy(async () => ({ default: (await f())[name] as ComponentType<any> }));
const Onboarding = page(() => import('./pages/onboarding.tsx'), 'Onboarding'), Overview = page(() => import('./pages/overview.tsx'), 'Overview');
const Contacts = page(() => import('./pages/contacts.tsx'), 'Contacts'), ContactPage = page(() => import('./pages/contact.tsx'), 'ContactPage');
const Pipeline = page(() => import('./pages/pipeline.tsx'), 'Pipeline'), InboxPage = page(() => import('./pages/inbox.tsx'), 'InboxPage');
const Campaigns = page(() => import('./pages/campaigns.tsx'), 'Campaigns'), CampaignPage = page(() => import('./pages/campaign.tsx'), 'CampaignPage'), Studio = page(() => import('./pages/studio.tsx'), 'Studio'), CampaignStart = page(() => import('./pages/campaign-start.tsx'), 'CampaignStart'), EmailSetupPage = page(() => import('./pages/email-setup.tsx'), 'EmailSetupPage');
const Workflows = page(() => import('./pages/workflows.tsx'), 'Workflows'), WorkflowPage = page(() => import('./pages/workflow.tsx'), 'WorkflowPage');
const Forms = page(() => import('./pages/forms.tsx'), 'Forms'), FormPage = page(() => import('./pages/forms.tsx'), 'FormPage'), LandingPage = page(() => import('./pages/forms.tsx'), 'LandingPage');
const Ads = page(() => import('./pages/ads.tsx'), 'Ads'), AdPage = page(() => import('./pages/ads.tsx'), 'AdPage'), Integrations = page(() => import('./pages/integrations.tsx'), 'Integrations');
const Analytics = page(() => import('./pages/analytics.tsx'), 'Analytics'), Agents = page(() => import('./pages/agents.tsx'), 'Agents');
const Files = page(() => import('./pages/files.tsx'), 'Files');
const Approvals = page(() => import('./pages/approvals.tsx'), 'Approvals'), Tasks = page(() => import('./pages/tasks.tsx'), 'Tasks'), Monitor = page(() => import('./pages/monitor.tsx'), 'Monitor'), SettingsPage = page(() => import('./pages/settings.tsx'), 'SettingsPage');

const NAV: [string, string, LucideIcon, string?][][] = [
  [['/', 'Overview', LayoutList], ['/inbox', 'Inbox', Inbox, 'unread'], ['/approvals', 'Approvals', ShieldCheck, 'approvals'], ['/tasks', 'Tasks', ListChecks, 'tasks']],
  [['/contacts', 'Contacts', Contact], ['/pipeline', 'Pipeline', Handshake]],
  [['/campaigns', 'Campaigns', Send], ['/studio', 'Email studio', Mail], ['/workflows', 'Workflows', Workflow], ['/forms', 'Forms and pages', ClipboardList], ['/ads', 'Meta ads', Megaphone]],
  [['/analytics', 'Analytics', BarChart3], ['/files', 'Files', FolderDown], ['/agents', 'AI agents', Bot], ['/monitor', 'Monitor', Activity], ['/integrations', 'Integrations', Plug, 'problems'], ['/settings', 'Settings', Settings]],
];

export function applyTheme(pref: string) {
  const resolved = pref === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : (pref === 'dark' ? 'dark' : 'light');
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  return resolved;
}

class Boundary extends Component<{ children: ReactNode; at: string }, { e: Error | null }> {
  state = { e: null as Error | null };
  static getDerivedStateFromError(e: Error) { return { e }; }
  componentDidUpdate(p: { at: string }) { if (p.at !== this.props.at && this.state.e) this.setState({ e: null }); }
  render() { return this.state.e ? <div className="p-6"><Note kind="bad" title="This screen stopped working" action={<Btn sm onClick={() => this.setState({ e: null })}>Try again</Btn>}>{this.state.e.message}</Note></div> : this.props.children; }
}
const Centre = ({ title, children }: { title: string; children: ReactNode }) => <main className="mx-auto max-w-[540px] px-6 pt-[16vh]"><div className="card p-8"><img src="/icon.svg" alt="" className="mb-5 size-11" /><h1>{title}</h1><div className="mt-2.5 space-y-3 text-[1.03rem] text-muted">{children}</div></div></main>;

export function Root() {
  const [ready, setReady] = useState(!location.hash.startsWith('#login=')), [out, setOut] = useState(false), [loginError, setLoginError] = useState('');
  const once = useRef(false);
  useEffect(() => {
    const f = () => setOut(true);
    addEventListener('lx-signed-out', f);
    if (!ready && !once.current) {
      once.current = true;
      const code = location.hash.slice(7);
      history.replaceState(null, '', location.pathname);
      api('POST', '/auth/session', { code }).catch((e) => setLoginError(e.message)).finally(() => { setOut(false); setReady(true); });
    }
    return () => removeEventListener('lx-signed-out', f);
  }, [ready]);
  if (!ready) return null;
  return out ? <Centre title="Open Leadxone from its launcher"><p>{loginError || 'This browser is not signed in. For your safety, Leadxone only lets a browser in through a link that its launcher creates on this computer.'}</p><p>Open the Leadxone app again, or run this in a terminal:</p><pre className="rounded-lg border border-rule bg-panel p-3 text-ink">npm run leadxone -- open</pre></Centre> : <Main />;
}
function Main() {
  const me = useGet<Row>('/me', { every: 60_000 }), [ws, setWsRaw] = useStored('lx-ws', ''), nav = useNavigate(), loc = useLocation();
  const list: Row[] = me.data?.workspaces ?? [], current = list.find((w) => w.id === ws)?.id ?? list[0]?.id, workspace = useGet<Row>(current ? `/w/${current}` : null);
  if (me.error) return (me.error as ApiError).status === 401 ? null : <Centre title="Leadxone is not running"><p>{(me.error as Error).message}</p><Btn kind="primary" onClick={() => me.refetch()}>Try again</Btn></Centre>;
  if (!me.data) return null;
  const setWs = (id: string) => { setWsRaw(id); qc.removeQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('/w/') }); nav('/'); };
  if (!list.length || loc.pathname === '/welcome') return <Suspense><AppContext.Provider value={{ ws: current ?? '', workspace: workspace.data ?? {}, me: me.data, setWs: setWsRaw }}><Onboarding first={!list.length} /></AppContext.Provider></Suspense>;
  if (!workspace.data) return <div className="p-8"><Load q={workspace}>{() => null}</Load></div>;
  return <AppContext.Provider value={{ ws: current, workspace: workspace.data, me: me.data, setWs }}><Shell key={current} /></AppContext.Provider>;
}

function Shell() {
  const [slim, setSlim] = useStored('lx-slim', ''), [mobile, setMobile] = useState(false), [cmd, setCmd] = useState(false), loc = useLocation(), { ws } = useApp();
  const [themePref, setThemePref] = useStored('lx-theme', 'light'), [resolvedTheme, setResolvedTheme] = useState(() => applyTheme(themePref));
  const badges = useGet<Row>(`/w/${ws}/badges`, { every: 10_000 }), b = badges.data ?? {};
  useEffect(() => {
    setResolvedTheme(applyTheme(themePref));
    if (themePref !== 'system') return;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setResolvedTheme(applyTheme('system'));
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [themePref]);
  useEffect(() => { const f = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setCmd((x) => !x); } }; addEventListener('keydown', f); return () => removeEventListener('keydown', f); }, []);
  useEffect(() => setMobile(false), [loc.pathname]);
  const resume = useAct(() => api('POST', '/system/resume'), { ok: 'Automation is running again' });
  const unpause = useAct(() => api('PATCH', `/w/${ws}`, { settings: { paused: false } }), { ok: 'This workspace is running again' });
  const toggleTheme = () => { const next = resolvedTheme === 'dark' ? 'light' : 'dark'; setThemePref(next); };
  return <div className="flex h-dvh bg-canvas">
    {mobile && <div className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[1px] lg:hidden" onClick={() => setMobile(false)} />}
    <aside aria-label="Primary navigation" className={clsx('z-50 flex flex-none flex-col border-r border-rule bg-[var(--side)] text-[var(--side-ink)] max-lg:fixed max-lg:inset-y-0 max-lg:w-[260px] max-lg:shadow-[var(--shadow-lg)] max-lg:transition-transform', slim ? 'lg:w-[68px]' : 'lg:w-[244px]', !mobile && 'max-lg:-translate-x-full')}>
      <Workspaces slim={!!slim} />
      <nav aria-label="Main" className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 pb-3 pt-1">
        {NAV.map((g, i) => <div key={i} className={clsx('space-y-0.5', i > 0 && 'border-t border-rule pt-3')}>
          {g.map(([to, label, I, badge]) => {
            const n = badge ? b[badge] : 0;
            const l = <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => clsx('side-link relative', isActive && 'active', slim && 'lg:justify-center lg:px-0')} aria-label={slim ? label : undefined}><I aria-hidden="true" /><span className={clsx('flex-1 truncate', slim && 'lg:hidden')}>{label}</span>{n > 0 && <span className={clsx('rounded-full bg-brand-soft px-2 py-0.5 text-[.8rem] font-semibold tabular-nums text-brand-text', slim && 'lg:absolute lg:right-1.5 lg:top-1 lg:px-1.5 lg:py-0')}>{n}</span>}</NavLink>;
            return slim ? <Tip key={to} text={label}>{l}</Tip> : l;
          })}
        </div>)}
      </nav>
      <div className="border-t border-rule p-2.5 max-lg:hidden">
        <button className={clsx('side-link w-full', slim && 'justify-center px-0')} onClick={() => setSlim(slim ? '' : '1')} aria-label={slim ? 'Expand sidebar' : 'Collapse sidebar'}>
          {slim ? <PanelLeftOpen aria-hidden="true" /> : <><PanelLeftClose aria-hidden="true" /><span>Collapse</span></>}
        </button>
      </div>
    </aside>
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-14 flex-none items-center gap-2 border-b border-rule bg-surface px-4 max-sm:px-3">
        <button className="btn btn-ghost btn-sm lg:hidden" aria-label="Open navigation menu" onClick={() => setMobile(true)}><MenuIcon aria-hidden="true" /></button>
        <button onClick={() => setCmd(true)} className="flex h-10 min-w-0 flex-1 max-w-[480px] items-center gap-2.5 rounded-full border border-transparent bg-panel px-4 text-muted transition-colors hover:bg-sunk focus-visible:border-brand">
          <Search size={16} aria-hidden="true" className="flex-none" />
          <span className="flex-1 truncate text-left text-[.95rem]">Search contacts, campaigns, workflows…</span>
          <kbd className="rounded border border-rule bg-surface px-1.5 py-0.5 font-sans text-[.8rem] text-muted max-sm:hidden">{navigator.platform.startsWith('Mac') ? '⌘K' : 'Ctrl K'}</kbd>
        </button>
        <div className="flex-1 max-sm:hidden" />
        <Engine b={b} offline={!!badges.error} />
        <Btn kind="ghost" sm icon={resolvedTheme === 'dark' ? Sun : Moon} label={resolvedTheme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} onClick={toggleTheme} />
        <Notifications n={b.notifications ?? 0} />
      </header>
      {b.stopped && <Banner action={<Btn sm icon={Play} busy={resume.busy} onClick={() => resume.run()}>Resume everything</Btn>}><strong>Emergency stop is on.</strong> Nothing is sent and no workflow runs in any workspace.</Banner>}
      {!b.stopped && b.paused && <Banner action={<Btn sm icon={Play} busy={unpause.busy} onClick={() => unpause.run()}>Resume</Btn>}><strong>This workspace is paused.</strong> Nothing is sent and no workflow runs here.</Banner>}
      <main className="min-h-0 flex-1 overflow-y-auto" id="main"><Boundary at={loc.pathname}><Suspense fallback={<div className="p-6" aria-busy="true" />}><Routes>
        <Route path="/" element={<Overview />} /><Route path="/inbox" element={<InboxPage />} /><Route path="/approvals" element={<Approvals />} /><Route path="/tasks" element={<Tasks />} />
        <Route path="/contacts" element={<Contacts />} /><Route path="/contacts/:id" element={<ContactPage />} /><Route path="/pipeline" element={<Pipeline />} />
        <Route path="/campaigns" element={<Campaigns />} /><Route path="/campaigns/start" element={<CampaignStart />} /><Route path="/email-setup" element={<EmailSetupPage />} /><Route path="/campaigns/:id" element={<CampaignPage />} /><Route path="/studio" element={<Studio />} />
        <Route path="/workflows" element={<Workflows />} /><Route path="/workflows/:id" element={<WorkflowPage />} />
        <Route path="/forms" element={<Forms />} /><Route path="/forms/pages/:id" element={<LandingPage />} /><Route path="/forms/:id" element={<FormPage />} />
        <Route path="/ads" element={<Ads />} /><Route path="/ads/:id" element={<AdPage />} /><Route path="/analytics" element={<Analytics />} /><Route path="/files" element={<Files />} /><Route path="/agents" element={<Agents />} />
        <Route path="/monitor" element={<Monitor />} /><Route path="/integrations" element={<Integrations />} /><Route path="/settings/:tab?" element={<SettingsPage />} /><Route path="*" element={<Navigate to="/" replace />} />
      </Routes></Suspense></Boundary></main>
    </div>
    <Palette open={cmd} onClose={() => setCmd(false)} />
  </div>;
}
const Banner = ({ children, action }: { children: ReactNode; action: ReactNode }) => <div role="alert" className="flex flex-wrap items-center gap-3 border-b border-rule bg-flag-soft px-5 py-2.5 text-flag-text"><CircleStop size={18} aria-hidden="true" className="flex-none" /><div className="min-w-0 flex-1">{children}</div><div>{action}</div></div>;

function Engine({ b, offline }: { b: Row; offline: boolean }) {
  const stop = useAct(() => api('POST', '/system/stop'), { ok: 'Everything is stopped' });
  if (offline) return <span className="inline-flex items-center gap-2 rounded-full bg-bad-soft px-3 py-1 text-[.88rem] font-medium text-bad"><span className="size-2 rounded-full bg-bad" />Offline</span>;
  const paused = b.stopped || b.paused;
  return <><Tip text="Automation runs only while this computer is on and awake. Overdue work continues at the normal pace afterwards.">
    <NavLink to="/monitor" className={clsx('inline-flex items-center gap-2 rounded-full border border-rule px-3 py-1 text-[.88rem] font-medium transition-colors hover:bg-panel max-md:hidden', paused ? 'bg-flag-soft text-flag-text' : 'bg-surface text-ink')}>
      <span className={clsx('size-2 rounded-full', paused ? 'bg-flag' : 'bg-good')} />
      {b.stopped ? 'Stopped' : b.paused ? 'Paused' : 'Automation on'}
    </NavLink>
  </Tip>
  {!b.stopped && <Btn kind="ghost" sm icon={CircleStop} label="Emergency stop" busy={stop.busy} onClick={async () => { if (await confirmed({ title: 'Stop everything now?', body: 'No email is sent and no workflow runs in any workspace until you resume. Email that is already leaving cannot be called back. Meta ads that are running keep running: pause those under Meta ads.', confirm: 'Stop everything', danger: true })) stop.run(); }} />}</>;
}
function Notifications({ n }: { n: number }) {
  const [open, setOpen] = useState(false), q = useW<Row[]>(open ? '/notifications' : null), { ws } = useApp(), nav = useNavigate();
  const read = useAct((ids?: string[]) => api('POST', `/w/${ws}/notifications/read`, ids ? { ids } : {}));
  return <Popover.Root open={open} onOpenChange={setOpen}><Popover.Trigger asChild><button className="btn btn-ghost btn-sm relative" aria-label={`Notifications, ${n} unread`}><Bell aria-hidden="true" />{n > 0 && <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-brand ring-2 ring-surface" />}</button></Popover.Trigger>
    <Popover.Portal><Popover.Content align="end" sideOffset={8} className="menu max-h-[70dvh] w-[min(400px,calc(100vw-1rem))] overflow-auto !p-0"><div className="flex items-center justify-between border-b border-rule px-4 py-3"><h2>Notifications</h2>{n > 0 && <Btn sm kind="ghost" icon={CheckCheck} onClick={() => read.run()}>Mark all read</Btn>}</div>
      <div className="p-2"><Load q={q} rows={3}>{(l) => l.length ? <>{l.map((x) => <button key={x.id} className="flex w-full gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-panel" onClick={() => { if (!x.read_at) read.run([x.id]); if (x.link) { nav(x.link); setOpen(false); } }}><span className={clsx('mt-1.5 size-2 flex-none rounded-full', x.read_at ? 'bg-transparent' : x.level === 'error' ? 'bg-bad' : 'bg-brand')} /><span className="min-w-0 flex-1"><span className="block font-medium text-ink">{x.title}</span>{x.body && <span className="block text-[.92rem] text-muted">{x.body}</span>}<span className="mt-0.5 block text-[.85rem] text-faint">{ago(x.created_at)}</span></span></button>)}</> : <p className="px-3 py-4 text-muted">Nothing yet. Replies, approvals and problems appear here.</p>}</Load></div>
    </Popover.Content></Popover.Portal></Popover.Root>;
}
function Workspaces({ slim }: { slim: boolean }) {
  const { me, ws, workspace, setWs } = useApp(), nav = useNavigate();
  const dot = (w: Row) => <span className="grid size-8 flex-none place-items-center rounded-lg font-semibold text-white shadow-xs" style={{ background: w.branding?.color ?? '#1a73e8' }}>{w.name?.[0]?.toUpperCase()}</span>;
  return <div className="border-b border-rule p-2.5"><DropdownMenu.Root><DropdownMenu.Trigger asChild><button aria-label={`Workspace: ${workspace.name}. Switch workspace`} className={clsx('flex w-full items-center gap-2.5 rounded-xl p-1.5 text-left transition-colors hover:bg-panel', slim && 'lg:justify-center lg:px-1')}>{dot(workspace)}<span className={clsx('flex min-w-0 flex-1 items-center gap-1', slim && 'lg:hidden')}><span className="min-w-0 flex-1"><span className="block truncate font-semibold text-ink">{workspace.name}</span><span className="block truncate text-[.82rem] text-muted">Leadxone</span></span><ChevronsUpDown size={15} aria-hidden="true" className="flex-none text-muted" /></span></button></DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content align="start" sideOffset={6} className="menu w-[260px]">{me.workspaces.map((w: Row) => <DropdownMenu.Item key={w.id} className="menu-item" onSelect={() => w.id !== ws && setWs(w.id)}>{dot(w)}<span className="flex-1 truncate">{w.name}</span>{w.id === ws && <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[.8rem] font-medium text-brand-text">Open</span>}</DropdownMenu.Item>)}<DropdownMenu.Separator className="my-1.5 border-t border-rule" /><DropdownMenu.Item className="menu-item" onSelect={() => nav('/welcome')}><Plus aria-hidden="true" />New workspace</DropdownMenu.Item><DropdownMenu.Item className="menu-item" onSelect={() => nav('/settings/workspace')}><Settings aria-hidden="true" />Workspace settings</DropdownMenu.Item></DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root></div>;
}
function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [q, setQ] = useState(''), d = useDebounced(q, 160), nav = useNavigate(), r = useW<Row>(open && d.trim() ? `/search?q=${encodeURIComponent(d.trim().slice(0, 100))}` : null, { keep: true });
  useEffect(() => { if (open) setQ(''); }, [open]);
  const go = (to: string) => { onClose(); nav(to); };
  const actions = useMemo<[string, string, LucideIcon][]>(() => [['Add a contact', '/contacts?new=1', Plus], ['Import contacts from a file', '/contacts?import=1', FileText], ['Create a campaign', '/campaigns?new=1', Send], ['Create a workflow', '/workflows?new=1', Workflow], ['Create a form', '/forms?new=1', ClipboardList], ['Connect an email account', '/integrations?add=email', Plug], ...NAV.flat().map(([to, l, I]) => [`Go to ${l}`, to, I] as [string, string, LucideIcon])], []);
  const match = actions.filter(([l]) => !q || l.toLowerCase().includes(q.toLowerCase())), s = q.trim() ? r.data : null;
  const groups: [string, Row[], (x: Row) => string][] = s ? [['Contacts', s.contacts, (x) => `/contacts/${x.id}`], ['Conversations', s.threads, (x) => `/inbox?thread=${x.id}`], ['Deals', s.deals, (x) => `/contacts/${x.contact_id}`], ['Campaigns', s.campaigns, (x) => `/campaigns/${x.id}`], ['Workflows', s.workflows, (x) => `/workflows/${x.id}`], ['Forms', s.forms, (x) => `/forms/${x.id}`]] : [];
  return <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-[70] bg-black/40 backdrop-blur-[1px]" /><Dialog.Content aria-describedby={undefined} className="dlg fixed left-1/2 top-[11vh] z-[71] w-[min(620px,calc(100vw-1.5rem))] -translate-x-1/2 overflow-hidden rounded-2xl border border-rule bg-surface shadow-[var(--shadow-lg)]"><Dialog.Title className="sr-only">Search</Dialog.Title>
    <Command shouldFilter={false} loop><div className="flex items-center gap-3 border-b border-rule px-4"><Search size={18} aria-hidden="true" className="text-muted" /><Command.Input value={q} onValueChange={setQ} placeholder="Search contacts, conversations, campaigns" className="h-13 w-full bg-transparent text-[1.03rem] !outline-none" /></div>
      <Command.List className="max-h-[54dvh] overflow-auto p-2 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-2.5 [&_[cmdk-group-heading]]:text-[.85rem] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted"><Command.Empty className="p-5 text-muted">Nothing matches "{q}".</Command.Empty>
        {groups.map(([h, l, to]) => l.length > 0 && <Command.Group key={h} heading={h}>{l.map((x) => <Command.Item key={x.id} value={x.id} onSelect={() => go(to(x))} className="menu-item"><span className="flex-1 truncate">{x.name || 'Untitled'}</span><span className="truncate text-[.88rem] text-muted">{x.detail}</span></Command.Item>)}</Command.Group>)}
        {match.length > 0 && <Command.Group heading="Actions">{match.slice(0, q ? 8 : 20).map(([l, to, I]) => <Command.Item key={l} value={l} onSelect={() => go(to)} className="menu-item"><I aria-hidden="true" />{l}</Command.Item>)}</Command.Group>}
      </Command.List></Command></Dialog.Content></Dialog.Portal></Dialog.Root>;
}
