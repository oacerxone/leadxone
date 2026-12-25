import { Link, useNavigate } from 'react-router';
import { CircleCheck, Circle } from 'lucide-react';
import { ago, api, dateTime, nameOf, num, plural, useAct, useApp, useW, type Row } from '../lib.tsx';
import { Btn, Card, CardHead, Classification, Load, Page, Status, TableWrap, Tick } from '../ui.tsx';

/** Pipeline funnel card: four clear stage tiles plus proportional flow bar. */
function Flow({ c }: { c: Row }) {
  const s = [['New leads', 'new', c.new], ['Interested', 'interested', c.interested], ['Qualified', 'qualified', c.qualified], ['Converted', 'converted', c.converted]] as [string, string, number][];
  const max = Math.max(...s.map((x) => x[2]), 1), h = (n: number) => (n ? 14 + 62 * Math.sqrt(n / max) : 4), W = 1000, w = W / s.length, mid = 44, flat = 0.56;
  const top = (n: number) => mid - h(n) / 2, bot = (n: number) => mid + h(n) / 2;
  let up = `M0,${top(s[0][2])}`, down = '';
  s.forEach(([, , n], i) => {
    const x = i * w, e = x + w * (i === s.length - 1 ? 1 : flat), next = s[i + 1]?.[2];
    up += `L${e},${top(n)}`; down = `L${x},${bot(n)}${down}`;
    if (next !== undefined) { const m = (e + x + w) / 2; up += `C${m},${top(n)} ${m},${top(next)} ${x + w},${top(next)}`; down = `L${x + w},${bot(next)}C${m},${bot(next)} ${m},${bot(n)} ${e},${bot(n)}${down}`; }
  });
  return <Card className="overflow-hidden">
    <div className="grid grid-cols-2 divide-x divide-y divide-rule border-b border-rule sm:grid-cols-4 sm:divide-y-0">
      {s.map(([l, v, n]) => <Link key={v} to={`/contacts?view=${v}`} className="block px-5 py-4 transition-colors hover:bg-panel max-sm:px-4">
        <div className="text-[.88rem] font-medium text-muted">{l}</div>
        <div className="mt-1 text-[1.9rem] font-semibold leading-tight tabular-nums text-ink">{num(n)}</div>
      </Link>)}
    </div>
    <div className="bg-brand-soft/45">
      <svg viewBox={`0 0 ${W} 88`} preserveAspectRatio="none" className="block h-[76px] w-full" aria-hidden="true">
        <path d={`${up}${down}Z`} fill="var(--brand)" fillOpacity="0.22" stroke="var(--brand)" strokeWidth="2" />
      </svg>
    </div>
    <div className="flex flex-wrap gap-x-6 gap-y-1.5 border-t border-rule bg-panel/40 px-5 py-2.5 text-[.9rem] text-muted max-sm:px-4">
      <Link className="link" to="/contacts">{plural(c.all, 'contact')} in total</Link>
      <Link className="link" to="/contacts?view=followups">{num(c.followups)} with a pending follow-up</Link>
      <Link className="link" to="/contacts?view=lost">{num(c.lost)} lost</Link>
    </div>
  </Card>;
}

export function Overview() {
  const q = useW<Row>('/overview', { every: 20_000 }), counts = useW<Row>('/contact-counts', { every: 30_000 }), rec = useW<Row[]>('/recommendations'), { ws, workspace } = useApp(), nav = useNavigate();
  const finish = useAct((id: string) => api('PATCH', `/w/${ws}/tasks/${id}`, { status: 'done' }), { ok: 'Task finished' });
  return <Page title={workspace.name} sub={new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })} actions={<><Btn onClick={() => nav('/contacts?new=1')}>Add contact</Btn><Btn kind="primary" onClick={() => nav('/campaigns?new=1')}>New campaign</Btn></>}>
    <Load q={q}>{(d) => {
      const todo = ([[d.setup.account, 'Connect an email account', 'Send from your own mailbox and catch replies.', '/email-setup'], [d.setup.address, 'Add your postal address', 'Marketing email must show it.', '/settings/workspace'], [d.setup.contacts, 'Add or import contacts', 'From a file, a form or by hand.', '/contacts?import=1'], [d.setup.campaign, 'Start your first campaign', 'Pick a ready-made sequence, fill it in, approve it.', '/campaigns/start'], [d.setup.workflow, 'Turn on a workflow', 'Automate what happens after a reply or a form.', '/workflows']] as [boolean, string, string, string][]);
      const left = todo.filter((t) => !t[0]).length;
      return <div className="space-y-6">
        {counts.data && <Flow c={counts.data} />}
        {left > 0 && <Card>
          <CardHead title="Finish setting up" sub={`${5 - left} of 5 completed`} />
          <ul className="divide-y divide-rule">{todo.map(([ok, t, why, to]) => <li key={t} className="flex flex-wrap items-center gap-3 px-5 py-3 max-sm:px-4">
            {ok ? <CircleCheck size={18} aria-hidden="true" className="flex-none text-good" /> : <Circle size={18} aria-hidden="true" className="flex-none text-faint" />}
            <span className="min-w-0 flex-1"><span className={ok ? 'text-muted line-through' : 'font-medium text-ink'}>{t}</span>{!ok && <span className="ml-2 text-muted max-sm:ml-0 max-sm:block">{why}</span>}</span>
            {!ok && <Btn sm onClick={() => nav(to)}>Open</Btn>}
          </li>)}</ul>
        </Card>}
        <div className="grid gap-6 xl:grid-cols-[3fr_2fr]">
          <div className="min-w-0 space-y-6">
            <Card>
              <CardHead title="Recent replies" sub={d.unread ? `${num(d.unread)} unread` : undefined} actions={<Link className="link text-[.92rem]" to="/inbox">Open inbox</Link>} />
              {d.replies.length ? <ul className="divide-y divide-rule">{d.replies.map((r: Row) => <li key={r.id}><Link to={`/inbox?thread=${r.id}`} className="block px-5 py-3 transition-colors hover:bg-panel max-sm:px-4">
                <div className="flex items-center gap-2"><span className={r.unread ? 'font-semibold text-ink' : 'font-medium text-ink'}>{nameOf(r)}</span>{r.company && <span className="truncate text-muted">{r.company}</span>}<span className="flex-1" /><Classification v={r.classification} /><span className="whitespace-nowrap text-[.86rem] text-muted">{ago(r.last_message_at)}</span></div>
                <div className="mt-0.5 truncate text-[.92rem] text-muted">{r.preview}</div>
              </Link></li>)}</ul> : <p className="px-5 py-6 text-muted max-sm:px-4">Replies to your emails appear here, sorted by what people want.</p>}
            </Card>
            <div>
              <div className="mb-2.5 flex items-center justify-between"><h2>Active campaigns</h2><Link className="link text-[.92rem]" to="/campaigns">All campaigns</Link></div>
              {d.campaigns.length ? <TableWrap label="Active campaigns"><table className="tbl"><thead><tr><th>Name</th><th>Status</th><th className="num">People</th><th className="num max-sm:hidden">Sent</th><th className="num">Replied</th></tr></thead><tbody>{d.campaigns.map((c: Row) => <tr key={c.id} className="go" onClick={() => nav(`/campaigns/${c.id}`)}><td><Link to={`/campaigns/${c.id}`} className="font-medium text-ink">{c.name}</Link></td><td><Status s={c.status} /></td><td className="num">{num(c.people)}</td><td className="num max-sm:hidden">{num(c.sent)}</td><td className="num">{num(c.replied)}</td></tr>)}</tbody></table></TableWrap> : <Card className="p-6 text-muted">No campaign is running.</Card>}
            </div>
          </div>
          <div className="min-w-0 space-y-6">
            <Card>
              <CardHead title="Next steps" />
              <div className="divide-y divide-rule"><Load q={rec} rows={3}>{(l) => l.length ? l.slice(0, 5).map((r) => <Link key={r.id} to={r.link} className="block px-5 py-3 transition-colors hover:bg-panel max-sm:px-4"><div className="font-medium text-ink">{r.title}</div><div className="mt-0.5 text-[.9rem] text-muted">{r.why}</div></Link>) : <p className="px-5 py-6 text-muted max-sm:px-4">Nothing needs your attention.</p>}</Load></div>
            </Card>
            <Card>
              <CardHead title="Due tasks" actions={<Link className="link text-[.92rem]" to="/tasks">All tasks</Link>} />
              {d.dueTasks.length ? <ul className="divide-y divide-rule">{d.dueTasks.map((t: Row) => <li key={t.id} className="px-5 py-3 max-sm:px-4"><Tick checked={false} onChange={() => finish.run(t.id)}><span className="font-medium text-ink">{t.title}</span> {t.contact_id && <Link className="link" to={`/contacts/${t.contact_id}`}>{nameOf(t)}</Link>}{t.due_at && <span className={`block text-[.88rem] ${Date.parse(t.due_at) < Date.now() ? 'text-bad' : 'text-muted'}`}>{Date.parse(t.due_at) < Date.now() ? 'Was due' : 'Due'} {dateTime(t.due_at)}</span>}</Tick></li>)}</ul> : <p className="px-5 py-6 text-muted max-sm:px-4">No open tasks.</p>}
            </Card>
          </div>
        </div>
      </div>;
    }}</Load>
  </Page>;
}
