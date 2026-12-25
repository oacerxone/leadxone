import { db, workspace } from '../ctx.ts';
import { getIntegration } from './collector.ts';
import { toCsv } from '../util.ts';
import { SOURCE_LABELS } from '../../shared/constants.ts';

/** measured: counted from records. estimated: rests on attribution. unavailable: no source, so no number. */
export interface Metric { key: string; label: string; value: number | null; unit: 'count' | 'percent' | 'money' | 'hours'; basis: 'measured' | 'estimated' | 'unavailable'; note?: string }
const SIM = 'simulated=0';
export function analytics(ws: string, from: string, to: string) {
  const w = workspace(ws), n = (sql: string, ...a: any[]) => Number(db.scalar(sql, ...a) ?? 0);
  const R = [ws, from, to];
  const currency = w.profile.currency ?? 'USD';
  const leads = n('SELECT count(*) FROM contacts WHERE workspace_id=? AND created_at>=? AND created_at<?', ...R);
  const qualified = n('SELECT count(*) FROM contacts WHERE workspace_id=? AND created_at>=? AND created_at<? AND qualified_at IS NOT NULL', ...R);
  const converted = n('SELECT count(*) FROM contacts WHERE workspace_id=? AND created_at>=? AND created_at<? AND converted_at IS NOT NULL', ...R);
  const mail = db.get(`SELECT count(*) sent, COALESCE(SUM(status='bounced'),0) bounced, COALESCE(SUM(opened_at IS NOT NULL),0) opened, COALESCE(SUM(clicked_at IS NOT NULL),0) clicked, count(DISTINCT contact_id) people FROM messages WHERE workspace_id=? AND sent_at>=? AND sent_at<? AND direction='out' AND kind IN ('campaign','workflow') AND status IN ('sent','bounced') AND ${SIM}`, ...R)!;
  const failed = n(`SELECT count(*) FROM messages WHERE workspace_id=? AND created_at>=? AND created_at<? AND direction='out' AND status='failed' AND ${SIM}`, ...R);
  const replied = n(`SELECT count(DISTINCT o.contact_id) FROM messages o WHERE o.workspace_id=? AND o.sent_at>=? AND o.sent_at<? AND o.direction='out' AND o.kind IN ('campaign','workflow') AND o.status='sent' AND o.${SIM}
    AND EXISTS(SELECT 1 FROM messages i WHERE i.contact_id=o.contact_id AND i.direction='in' AND i.sent_at>o.sent_at AND COALESCE(i.classification,'') NOT IN ('out_of_office','bounce'))`, ...R);
  const unsub = n("SELECT count(*) FROM suppressions WHERE workspace_id=? AND created_at>=? AND created_at<? AND reason='unsubscribe'", ...R);
  const won = db.get("SELECT count(*) n, COALESCE(SUM(value),0) v FROM deals WHERE workspace_id=? AND closed_at>=? AND closed_at<? AND status='won' AND currency=?", ...R, currency)!;
  const otherCurrency = n("SELECT count(*) FROM deals WHERE workspace_id=? AND closed_at>=? AND closed_at<? AND status='won' AND currency<>?", ...R, currency);
  const pipe = db.get("SELECT COALESCE(SUM(d.value),0) v, COALESCE(SUM(d.value*s.probability/100.0),0) weighted, count(*) n FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.workspace_id=? AND d.status='open' AND d.currency=?", ws, currency)!;
  const metaOn = !!getIntegration(ws, 'meta')?.sync_state?.insights;
  const ads = db.get('SELECT COALESCE(SUM(spend),0) spend, COALESCE(SUM(impressions),0) impressions, COALESCE(SUM(clicks),0) clicks, COALESCE(SUM(leads),0) leads, MAX(currency) currency FROM ad_insights WHERE workspace_id=? AND date>=? AND date<?', ws, from.slice(0, 10), to.slice(0, 10))!;
  const metaLeads = n("SELECT count(*) FROM contacts WHERE workspace_id=? AND created_at>=? AND created_at<? AND source='meta_lead'", ...R);
  const metaWon = n("SELECT count(*) FROM contacts WHERE workspace_id=? AND created_at>=? AND created_at<? AND source='meta_lead' AND converted_at IS NOT NULL", ...R);
  const tasks = db.get("SELECT count(*) due, COALESCE(SUM(completed_at IS NOT NULL AND completed_at<=datetime(due_at,'+1 day')),0) onTime FROM tasks WHERE workspace_id=? AND due_at>=? AND due_at<? AND kind<>'reminder'", ...R)!;
  const tr = w.settings.tracking ?? {}, hasCollector = ['ready', 'error'].includes(getIntegration(ws, 'collector')?.status);
  const rate = (a: number, b: number) => (b ? (a / b) * 100 : null);
  const m = (key: string, label: string, value: number | null, unit: Metric['unit'], o: Partial<Metric> = {}): Metric => ({ key, label, value, unit, basis: value === null ? 'unavailable' : 'measured', ...o });
  const noMail = 'No real email was sent in this period.', noMeta = 'Connect Meta to see advertising results.';
  const metrics: Metric[] = [
    m('leads', 'New leads', leads, 'count'),
    m('qualified_rate', 'Qualified', rate(qualified, leads), 'percent', { note: leads ? `${qualified} of ${leads} leads created in this period` : 'No leads in this period.' }),
    m('conversion_rate', 'Converted', rate(converted, leads), 'percent', { note: leads ? `${converted} of ${leads} leads created in this period` : 'No leads in this period.' }),
    m('revenue', 'Revenue won', won.v, 'money', { note: `${won.n} deals closed${otherCurrency ? `. ${otherCurrency} in other currencies are not included` : ''}` }),
    m('pipeline', 'Open pipeline', pipe.v, 'money', { note: `${pipe.n} open deals, now` }),
    m('pipeline_weighted', 'Weighted pipeline', pipe.weighted, 'money', { basis: 'estimated', note: 'Deal value times the probability of its stage' }),
    m('sent', 'Emails sent', mail.sent, 'count', { note: failed ? `${failed} more could not be sent` : undefined }),
    m('accepted_rate', 'Not bounced', rate(mail.sent - mail.bounced, mail.sent), 'percent', { note: mail.sent ? 'Accepted and not returned. Whether mail reached the inbox cannot be measured.' : noMail }),
    m('reply_rate', 'Replied', rate(replied, mail.people), 'percent', { note: mail.sent ? `${replied} of ${mail.people} people, automatic replies not counted` : noMail }),
    m('open_rate', 'Opened', tr.opens && hasCollector ? rate(mail.opened, mail.sent) : null, 'percent', { basis: tr.opens && hasCollector && mail.sent ? 'estimated' : 'unavailable', note: tr.opens && hasCollector ? 'Mail apps that preload images inflate this' : 'Open tracking is off or no collector is connected.' }),
    m('click_rate', 'Clicked', tr.clicks && hasCollector ? rate(mail.clicked, mail.sent) : null, 'percent', { note: tr.clicks && hasCollector ? 'Security scanners can add clicks' : 'Click tracking is off or no collector is connected.', ...(tr.clicks && hasCollector && mail.sent ? { basis: 'estimated' as const } : {}) }),
    m('unsubscribes', 'Unsubscribed', unsub, 'count'),
    m('ad_spend', 'Meta spend', metaOn ? ads.spend : null, 'money', { note: metaOn ? `Reported by Meta in ${ads.currency ?? currency}` : noMeta }),
    m('cpl', 'Cost per Meta lead', metaOn && metaLeads ? ads.spend / metaLeads : null, 'money', { note: metaOn ? `${metaLeads} leads received here, ${ads.leads} reported by Meta` : noMeta }),
    m('cpa', 'Cost per customer', metaOn && metaWon ? ads.spend / metaWon : null, 'money', { basis: metaOn && metaWon ? 'estimated' : 'unavailable', note: metaOn ? (metaWon ? 'Spend in the period over Meta leads from the period that converted' : 'No Meta lead has converted yet.') : noMeta }),
    m('followup_rate', 'Follow-ups on time', rate(tasks.onTime, tasks.due), 'percent', { note: tasks.due ? `${tasks.onTime} of ${tasks.due} tasks done within a day of their due time` : 'No tasks were due in this period.' }),
  ];
  const sources = db.all(`SELECT source, count(*) leads, SUM(qualified_at IS NOT NULL) qualified, SUM(converted_at IS NOT NULL) converted, (SELECT COALESCE(SUM(d.value),0) FROM deals d JOIN contacts x ON x.id=d.contact_id WHERE x.workspace_id=c.workspace_id AND x.source=c.source AND d.status='won' AND d.currency=? AND d.closed_at>=? AND d.closed_at<?) revenue
    FROM contacts c WHERE workspace_id=? AND created_at>=? AND created_at<? GROUP BY source ORDER BY leads DESC`, currency, from, to, ...R).map((r) => ({ ...r, label: SOURCE_LABELS[r.source] ?? r.source }));
  const daily = db.all('SELECT substr(created_at,1,10) date, count(*) leads FROM contacts WHERE workspace_id=? AND created_at>=? AND created_at<? GROUP BY 1 ORDER BY 1', ...R);
  const engaged = n("SELECT count(*) FROM contacts WHERE workspace_id=? AND created_at>=? AND created_at<? AND (lifecycle NOT IN ('new','lost') OR qualified_at IS NOT NULL OR EXISTS(SELECT 1 FROM messages m WHERE m.contact_id=contacts.id AND m.direction='in'))", ...R);
  const funnel = [{ label: 'Leads', value: leads }, { label: 'Engaged', value: Math.max(engaged, qualified) }, { label: 'Qualified', value: qualified }, { label: 'Converted', value: converted }];
  const campaigns = db.all(`SELECT c.id, c.name, c.status, COALESCE(SUM(m.direction='out' AND m.kind='campaign' AND m.status IN ('sent','bounced')),0) sent, COALESCE(SUM(m.status='bounced'),0) bounced, count(DISTINCT CASE WHEN m.direction='out' AND m.status IN ('sent','bounced') THEN m.contact_id END) people,
    count(DISTINCT CASE WHEN m.direction='in' AND COALESCE(m.classification,'') NOT IN ('out_of_office','bounce') THEN m.contact_id END) replied, count(DISTINCT CASE WHEN m.direction='in' AND m.classification IN ('interested','quotation','info_request') THEN m.contact_id END) positive, MAX(m.simulated) simulated
    FROM campaigns c JOIN messages m ON m.campaign_id=c.id WHERE c.workspace_id=? AND m.sent_at>=? AND m.sent_at<? GROUP BY c.id ORDER BY sent DESC`, ...R)
    .map((c) => ({ ...c, simulated: !!c.simulated, revenue: n("SELECT COALESCE(SUM(d.value),0) FROM deals d WHERE d.workspace_id=? AND d.status='won' AND d.currency=? AND d.closed_at>=? AND d.closed_at<? AND d.contact_id IN (SELECT contact_id FROM messages WHERE campaign_id=? AND direction='in')", ws, currency, from, to, c.id) }));
  const adCampaigns = db.all(`SELECT a.external_id, a.name, SUM(i.spend) spend, SUM(i.impressions) impressions, SUM(i.clicks) clicks, SUM(i.leads) meta_leads FROM ad_insights i JOIN ad_campaigns a ON a.workspace_id=i.workspace_id AND a.external_id=i.external_id WHERE i.workspace_id=? AND i.date>=? AND i.date<? GROUP BY a.external_id ORDER BY spend DESC`, ws, from.slice(0, 10), to.slice(0, 10))
    .map((a) => { const l = db.get("SELECT count(*) leads, COALESCE(SUM(converted_at IS NOT NULL),0) converted FROM contacts WHERE workspace_id=? AND source='meta_lead' AND json_extract(source_detail,'$.campaignId')=? AND created_at>=? AND created_at<?", ws, a.external_id, from, to)!; return { ...a, ...l }; });
  const goals = (w.settings.conversionGoals ?? []).map((g: any) => ({ name: g.name, basis: 'measured', value: g.kind === 'won' ? won.n + otherCurrency
    : n("SELECT count(DISTINCT a.contact_id) FROM activities a WHERE a.workspace_id=? AND a.created_at>=? AND a.created_at<? AND a.type='deal' AND (a.title LIKE '%to ' || ? OR json_extract(a.data,'$.stage')=?)", ...R, g.stage, g.stage) }));
  const sandbox = n("SELECT count(*) FROM messages WHERE workspace_id=? AND sent_at>=? AND sent_at<? AND direction='out' AND simulated=1", ...R);
  return { from, to, currency, metrics, sources, daily, funnel, campaigns, adCampaigns, goals, sandbox };
}
export function analyticsCsv(ws: string, from: string, to: string) {
  const a = analytics(ws, from, to);
  return [toCsv(['Metric', 'Value', 'Unit', 'Basis', 'Note'], a.metrics.map((m) => [m.label, m.value ?? '', m.unit === 'money' ? a.currency : m.unit, m.basis, m.note])), toCsv(['Source', 'Leads', 'Qualified', 'Converted', 'Revenue'], a.sources.map((s: any) => [s.label, s.leads, s.qualified, s.converted, s.revenue])),
    toCsv(['Campaign', 'Sent', 'Bounced', 'People', 'Replied', 'Positive', 'Revenue (attributed)', 'Sandbox'], a.campaigns.map((c: any) => [c.name, c.sent, c.bounced, c.people, c.replied, c.positive, c.revenue, c.simulated ? 'yes' : 'no']))].join('\r\n\r\n');
}
export function overview(ws: string, since: string) {
  const n = (sql: string, ...a: any[]) => Number(db.scalar(sql, ws, ...a) ?? 0);
  return {
    unread: n("SELECT count(*) FROM threads WHERE workspace_id=? AND unread>0 AND has_inbound=1 AND status='open'"), approvals: n("SELECT count(*) FROM approvals WHERE workspace_id=? AND status='pending'"), hot: n("SELECT count(*) FROM contacts WHERE workspace_id=? AND lifecycle='interested'"),
    newLeads: n('SELECT count(*) FROM contacts WHERE workspace_id=? AND created_at>=?', since), contacts: n('SELECT count(*) FROM contacts WHERE workspace_id=?'), dueTasks: db.all("SELECT t.*, c.first_name, c.last_name, c.email FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id WHERE t.workspace_id=? AND t.status='open' AND t.kind<>'reminder' ORDER BY t.due_at IS NULL, t.due_at LIMIT 8", ws),
    replies: db.all("SELECT t.id, t.subject, t.classification, t.unread, t.last_message_at, c.first_name, c.last_name, c.email, c.company, (SELECT substr(text,1,140) FROM messages m WHERE m.thread_id=t.id AND m.direction='in' ORDER BY created_at DESC LIMIT 1) preview FROM threads t JOIN contacts c ON c.id=t.contact_id WHERE t.workspace_id=? AND t.has_inbound=1 AND t.status='open' ORDER BY t.unread>0 DESC, t.last_message_at DESC LIMIT 6", ws),
    campaigns: db.all("SELECT c.id,c.name,c.status,(SELECT count(*) FROM enrollments e WHERE e.campaign_id=c.id) people,(SELECT count(*) FROM messages m WHERE m.campaign_id=c.id AND m.direction='out' AND m.status IN ('sent','bounced')) sent,(SELECT count(*) FROM enrollments e WHERE e.campaign_id=c.id AND e.status='replied') replied FROM campaigns c WHERE c.workspace_id=? AND c.status IN ('active','paused','pending_approval') ORDER BY c.updated_at DESC LIMIT 6", ws),
    setup: { account: n("SELECT count(*) FROM email_accounts WHERE workspace_id=? AND status='ready'") > 0, contacts: n('SELECT count(*) FROM contacts WHERE workspace_id=?') > 0, campaign: n("SELECT count(*) FROM campaigns WHERE workspace_id=? AND status<>'draft'") > 0, address: !!workspace(ws).profile.address, workflow: n("SELECT count(*) FROM workflows WHERE workspace_id=? AND version>0") > 0 },
  };
}
