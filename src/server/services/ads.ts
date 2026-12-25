import { createHash, randomBytes } from 'node:crypto';
import { cfg, db, vault, owned, workspace, audit, bad, conflict, notify, activity, type Actor } from '../ctx.ts';
import { iso, newId, clock, type Row } from '../db.ts';
import { Meta, MetaError, DEFAULT_VERSION } from '../providers/meta.ts';
import { getIntegration, publicIntegration } from './collector.ts';
import { upsertContact, scoreEvent, recordConsent } from './contacts.ts';
import { contentIssues } from './email.ts';
import { emit } from '../engine/events.ts';
import { adDraft } from '../../shared/ads.ts';

const NEEDED = [['ads_read', 'Read campaigns and results'], ['ads_management', 'Create campaigns'], ['leads_retrieval', 'Read leads'], ['pages_show_list', 'List your Pages'], ['pages_read_engagement', 'Read Page details'], ['pages_manage_ads', 'Use lead forms'], ['business_management', 'Read business assets']] as const;
function client(i: Row) {
  const s = vault.get(i.workspace_id, i.secret_id);
  if (!s.token) throw bad('Connect Meta again in Integrations.');
  return new Meta(s.token, { base: i.config.apiBase, version: i.config.version }, s.appSecret);
}
const meta = (ws: string) => { const i = getIntegration(ws, 'meta'); if (!i) throw bad('Connect Meta in Integrations first.'); return i; };

export interface MetaInput { token?: string; appId?: string; appSecret?: string; version?: string; adAccountId?: string | null; pageId?: string | null; apiBase?: string }
export function saveMeta(ws: string, i: MetaInput, actor: Actor) {
  const cur = getIntegration(ws, 'meta');
  if (i.version && !/^v\d{2}\.\d$/.test(i.version)) throw bad('The API version looks like v26.0.');
  if (i.apiBase && !/^http:\/\/127\.0\.0\.1:\d+$/.test(i.apiBase)) throw bad('A different API address is only allowed for local testing.');
  if (i.adAccountId && !/^act_\d+$/.test(i.adAccountId)) throw bad('The ad account id looks like act_123.');
  const secrets = Object.fromEntries(Object.entries({ token: i.token?.trim(), appSecret: i.appSecret?.trim() }).filter(([, v]) => v));
  const secret_id = Object.keys(secrets).length ? vault.put(ws, { ...(cur?.secret_id ? vault.get(ws, cur.secret_id) : {}), ...secrets }, cur?.secret_id) : cur?.secret_id;
  const config = { ...(cur?.config ?? { version: DEFAULT_VERSION }), ...Object.fromEntries(Object.entries({ appId: i.appId, version: i.version, adAccountId: i.adAccountId, pageId: i.pageId, apiBase: i.apiBase }).filter(([, v]) => v !== undefined)) };
  if (cur) db.update('integrations', cur.id, { config, secret_id, status: i.token ? 'untested' : cur.status });
  else db.insert('integrations', { id: newId('int'), workspace_id: ws, provider: 'meta', name: 'Meta', config, secret_id, created_at: iso() });
  audit(ws, actor, 'meta.saved', 'integration', undefined, { changed: Object.keys(i).filter((k) => !['token', 'appSecret'].includes(k)) });
  return publicIntegration(getIntegration(ws, 'meta'));
}
const META_STATES = new Map<string, { ws: string; at: number }>();
export function metaLoginUrl(ws: string) {
  const i = meta(ws);
  if (!i.config.appId || !vault.get(i.workspace_id, i.secret_id).appSecret) throw bad('Enter the app id and app secret first.');
  const state = `meta.${randomBytes(24).toString('hex')}`;
  META_STATES.set(state, { ws, at: Date.now() });
  const u = new URL(`https://www.facebook.com/${i.config.version}/dialog/oauth`);
  u.search = new URLSearchParams({ client_id: i.config.appId, redirect_uri: `${cfg.publicOrigin.replace('127.0.0.1', 'localhost')}/oauth/callback`, state, scope: NEEDED.map(([p]) => p).join(',') }).toString();
  return u.href;
}
export async function finishMetaLogin(state: string, code: string, actor: Actor) {
  const s = META_STATES.get(state);
  META_STATES.delete(state);
  if (!s || Date.now() - s.at > 10 * 60_000) throw bad('This sign-in has expired. Start again.');
  const i = meta(s.ws), secret = vault.get(i.workspace_id, i.secret_id).appSecret;
  const m = new Meta('', { version: i.config.version });
  const short = await m.get('oauth/access_token', { client_id: i.config.appId, client_secret: secret, redirect_uri: `${cfg.publicOrigin.replace('127.0.0.1', 'localhost')}/oauth/callback`, code });
  const long = await m.get('oauth/access_token', { grant_type: 'fb_exchange_token', client_id: i.config.appId, client_secret: secret, fb_exchange_token: short.access_token });
  saveMeta(s.ws, { token: long.access_token }, actor);
  return s.ws;
}
/** Says exactly which step is missing, because most Meta problems are permissions rather than code. */
export async function diagnoseMeta(ws: string) {
  const i = meta(ws), checks: { name: string; ok: boolean; detail: string; fix?: string }[] = [];
  let m: Meta;
  try { m = client(i); } catch (e) { return { ok: false, checks: [{ name: 'Access token', ok: false, detail: (e as Error).message }], adAccounts: [], pages: [] }; }
  let adAccounts: any[] = [], pages: any[] = [];
  const attempt = async (name: string, fn: () => Promise<string>, fix: string) => { try { checks.push({ name, ok: true, detail: await fn() }); return true; } catch (e) { checks.push({ name, ok: false, detail: (e as Error).message, fix }); return false; } };
  if (await attempt('Access token', async () => `Signed in as ${(await m.get('me', { fields: 'id,name' })).name}`, 'Create a new system user token in Meta Business Settings, or sign in again.')) {
    const granted = new Set((await m.all('me/permissions').catch(() => [])).filter((p) => p.status === 'granted').map((p) => p.permission));
    for (const [p, why] of NEEDED) checks.push({ name: `Permission ${p}`, ok: granted.has(p), detail: why, ...(granted.has(p) ? {} : { fix: 'Add this permission to the token. Using it with accounts you do not own needs Meta App Review and Business Verification.' }) });
    await attempt('Ad accounts', async () => { adAccounts = await m.all('me/adaccounts', { fields: 'id,name,currency,account_status,timezone_name' }); if (!adAccounts.length) throw new Error('No ad account is visible to this token.'); return `${adAccounts.length} available`; }, 'Assign an ad account to the system user in Business Settings.');
    await attempt('Pages', async () => { pages = await m.all('me/accounts', { fields: 'id,name,instagram_business_account{id,username}' }); if (!pages.length) throw new Error('No Page is visible to this token.'); return `${pages.length} available`; }, 'Assign a Facebook Page to the system user in Business Settings.');
  }
  const ok = checks.filter((c) => !c.name.startsWith('Permission')).every((c) => c.ok);
  const a = adAccounts.find((x) => x.id === i.config.adAccountId);
  db.update('integrations', i.id, { status: ok ? 'ready' : 'error', last_error: ok ? null : checks.find((c) => !c.ok)!.detail, config: { ...i.config, ...(a ? { currency: a.currency, adAccountName: a.name } : {}) } });
  return { ok, checks, adAccounts, pages };
}

/** Interests can only be targeted by Meta's own ids, so they are looked up rather than typed. */
export async function searchInterests(ws: string, q: string) {
  const r = await client(meta(ws)).get('search', { type: 'adinterest', q, limit: 15 });
  return (r.data ?? []).map((x: Row) => ({ id: String(x.id), name: String(x.name) }));
}

/* ---------- sync ---------- */
export async function syncMeta(integrationId: string): Promise<{ leads: number }> {
  const i = db.get('SELECT * FROM integrations WHERE id=?', integrationId);
  if (!i || !['ready', 'error'].includes(i.status)) return { leads: 0 };
  const ws = i.workspace_id, m = client(i);
  let leads = 0;
  try {
    if (i.config.adAccountId) {
      for (const c of await m.all(`${i.config.adAccountId}/campaigns`, { fields: 'id,name,objective,status,effective_status,daily_budget' })) {
        const v = { name: c.name, objective: c.objective, status: String(c.effective_status ?? c.status).toLowerCase(), ...(c.daily_budget ? { daily_budget: minorToMajor(Number(c.daily_budget), i.config.currency) } : {}), updated_at: iso() };
        const cur = db.get('SELECT id FROM ad_campaigns WHERE workspace_id=? AND external_id=?', ws, c.id);
        if (cur) db.update('ad_campaigns', cur.id, v);
        else db.insert('ad_campaigns', { id: newId('adc'), workspace_id: ws, external_id: c.id, origin: 'meta', currency: i.config.currency, daily_budget: c.daily_budget ? minorToMajor(Number(c.daily_budget), i.config.currency) : null, created_at: iso(), ...v });
      }
      // Meta revises recent days, so the last week is always read again.
      const since = iso(clock.now() - (i.sync_state.insights ? 7 : 90) * 864e5).slice(0, 10);
      const rows = await m.all(`${i.config.adAccountId}/insights`, { level: 'campaign', time_increment: 1, time_range: { since, until: iso().slice(0, 10) }, fields: 'campaign_id,spend,impressions,clicks,actions,account_currency' }, 20_000);
      db.tx(() => rows.forEach((r) => db.run('INSERT INTO ad_insights VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET spend=excluded.spend, impressions=excluded.impressions, clicks=excluded.clicks, leads=excluded.leads', ws, r.campaign_id, r.date_start, Number(r.spend ?? 0), Number(r.impressions ?? 0), Number(r.clicks ?? 0), Number((r.actions ?? []).find((a: any) => a.action_type === 'lead')?.value ?? 0), r.account_currency)));
    }
    if (i.config.pageId) {
      const pageToken = (await m.get(i.config.pageId, { fields: 'access_token' })).access_token;
      const pm = pageToken ? new Meta(pageToken, { base: i.config.apiBase, version: i.config.version }, vault.get(i.workspace_id, i.secret_id).appSecret) : m;
      const forms = await pm.all(`${i.config.pageId}/leadgen_forms`, { fields: 'id,name,status' });
      const state: Row = { ...(i.sync_state.forms ?? {}) };
      for (const f of forms) {
        const since = state[f.id] ?? Math.floor(clock.now() / 1000) - 90 * 86400;
        const rows = await pm.all(`${f.id}/leads`, { fields: 'id,created_time,field_data,campaign_id,campaign_name,adset_name,ad_name,platform', filtering: [{ field: 'time_created', operator: 'GREATER_THAN', value: since - 3600 }] }, 5000);
        let newest = since;
        for (const l of rows) { if (storeLead(ws, f, l)) leads++; newest = Math.max(newest, Math.floor(Date.parse(l.created_time) / 1000)); }
        state[f.id] = newest;
        db.update('integrations', i.id, { sync_state: { ...i.sync_state, forms: state, formNames: forms.map((x) => ({ id: x.id, name: x.name, status: x.status })) } });
      }
    }
    const cur = db.get('SELECT sync_state FROM integrations WHERE id=?', i.id)!;
    db.update('integrations', i.id, { status: 'ready', last_error: null, last_sync_at: iso(), sync_state: { ...cur.sync_state, insights: true } });
    return { leads };
  } catch (e) {
    db.update('integrations', i.id, { last_error: (e as Error).message, status: 'error' });
    if (e instanceof MetaError && e.kind === 'auth') notify(ws, 'error', 'Meta needs you to sign in again', e.message, '/integrations', `meta:${i.id}:${iso().slice(0, 10)}`);
    throw e;
  }
}
const FIELD: Record<string, string> = { email: 'email', work_email: 'email', phone_number: 'phone', work_phone_number: 'phone', full_name: 'full_name', first_name: 'first_name', last_name: 'last_name', company_name: 'company', job_title: 'title', city: 'location', website: 'website' };
export function storeLead(ws: string, form: Row, l: Row): boolean {
  return db.tx(() => {
    if (db.scalar("SELECT count(*) FROM activities WHERE workspace_id=? AND type='meta_lead' AND json_extract(data,'$.leadId')=?", ws, l.id)) return false;
    const input: Row = { custom: {} };
    for (const f of l.field_data ?? []) { const v = f.values?.[0]; if (v === undefined) continue; const k = FIELD[f.name]; if (k) input[k] ??= v; else input.custom[String(f.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'answer'] = v; }
    let r;
    try { r = upsertContact(ws, input, { source: 'meta_lead', sourceDetail: { form: form.name, campaignId: l.campaign_id, campaign: l.campaign_name, adset: l.adset_name, ad: l.ad_name, platform: l.platform }, quiet: true }); } catch {
      // For example test leads with placeholder data: keep the answers instead of dropping the lead.
      const { email: _e, ...rest } = input;
      r = upsertContact(ws, { ...rest, first_name: rest.first_name ?? rest.full_name ?? `Meta lead ${l.id}`, custom: { ...input.custom, unverified_email: String(input.email ?? '') } }, { source: 'meta_lead', sourceDetail: { form: form.name, campaignId: l.campaign_id }, quiet: true });
    }
    activity(ws, r.contact.id, 'meta_lead', `Meta lead from "${form.name}"`, { leadId: l.id, campaignId: l.campaign_id, campaign: l.campaign_name, ad: l.ad_name, at: l.created_time });
    if (r.contact.email) recordConsent(ws, r.contact.id, r.contact.email, 'granted', 'Meta lead form', `meta:${form.name}`, `Lead ${l.id} submitted ${l.created_time}`);
    scoreEvent(ws, r.contact.id, 'meta_lead');
    if (r.created) emit(ws, 'contact_created', { contactId: r.contact.id, source: 'meta_lead' });
    emit(ws, 'meta_lead', { contactId: r.contact.id, leadId: l.id, form: form.name, campaign: l.campaign_name ?? '', dedupe: `lead:${l.id}` });
    return true;
  });
}

/* ---------- drafts and publishing ---------- */
export const listAds = (ws: string) => db.all(`SELECT a.*, (SELECT SUM(spend) FROM ad_insights x WHERE x.workspace_id=a.workspace_id AND x.external_id=a.external_id) spend, (SELECT SUM(impressions) FROM ad_insights x WHERE x.workspace_id=a.workspace_id AND x.external_id=a.external_id) impressions,
  (SELECT SUM(clicks) FROM ad_insights x WHERE x.workspace_id=a.workspace_id AND x.external_id=a.external_id) clicks, (SELECT SUM(leads) FROM ad_insights x WHERE x.workspace_id=a.workspace_id AND x.external_id=a.external_id) leads FROM ad_campaigns a WHERE a.workspace_id=? ORDER BY a.updated_at DESC`, ws);
export function saveAdDraft(ws: string, id: string | null, input: unknown, actor: Actor) {
  const d = adDraft.parse(input), cur = id ? owned('ad_campaigns', ws, id, 'Ad campaign') : null;
  if (cur && cur.status !== 'draft' && cur.status !== 'publish_failed') throw conflict('Only drafts can be edited here.');
  if (cur?.spec.remote?.campaignId) throw conflict('This draft was partly created in Meta. Finish or discard it there, then duplicate the draft.');
  if (d.audience.ageMin > d.audience.ageMax) throw bad('The lowest age is above the highest.');
  const aid = id ?? newId('adc'), now = iso();
  const v = { name: d.name, objective: d.objective, spec: d, daily_budget: d.dailyBudget, currency: getIntegration(ws, 'meta')?.config.currency ?? workspace(ws).profile.currency, status: 'draft', updated_at: now };
  if (cur) db.update('ad_campaigns', aid, v); else db.insert('ad_campaigns', { id: aid, workspace_id: ws, ...v, origin: 'local', created_by: actor.name, created_at: now });
  db.run("UPDATE approvals SET status='withdrawn', decided_at=? WHERE subject_id=? AND status='pending'", now, aid);
  audit(ws, actor, 'ad.draft_saved', 'ad_campaign', aid, { dailyBudget: d.dailyBudget });
  return owned('ad_campaigns', ws, aid, 'Ad campaign');
}
/** A clean copy without any link to Meta. Also the way forward when an interrupted publish left its result unclear. */
export function duplicateAd(ws: string, id: string, actor: Actor) {
  const a = owned('ad_campaigns', ws, id, 'Ad campaign');
  if (a.origin !== 'local') throw bad('Campaigns that were made in Ads Manager are duplicated there.');
  const { remote: _, ...spec } = a.spec;
  return saveAdDraft(ws, null, { ...spec, name: `${a.name} (copy)`.slice(0, 200) }, actor);
}
export const adHash = (a: Row) => createHash('sha256').update(JSON.stringify([a.spec, a.daily_budget])).digest('hex');
/** Daily budget already committed in Meta by campaigns this workspace can see. */
const committed = (ws: string, except?: string) => db.scalar("SELECT COALESCE(SUM(daily_budget),0) FROM ad_campaigns WHERE workspace_id=? AND status='active' AND id<>?", ws, except ?? '');
function assertBudget(ws: string, budget: number, id?: string) {
  const l = workspace(ws).limits;
  if (budget > l.maxAdDailyBudget) throw bad(`The daily budget of ${budget} is above this workspace's limit of ${l.maxAdDailyBudget} per campaign.`);
  if (committed(ws, id) + budget > l.maxAdTotalDaily) throw bad(`This would bring the total daily budget to ${committed(ws, id) + budget}, above the limit of ${l.maxAdTotalDaily}.`);
}
export function preflightAd(ws: string, id: string) {
  const a = owned('ad_campaigns', ws, id, 'Ad campaign'), s = a.spec, i = getIntegration(ws, 'meta'), issues: { level: 'error' | 'warning'; message: string }[] = [];
  const err = (message: string) => issues.push({ level: 'error', message });
  if (!i || i.status !== 'ready') err('Meta is not connected.');
  if (!i?.config.adAccountId) err('Choose an ad account in Integrations.');
  if (!i?.config.pageId) err('Choose a Facebook Page in Integrations.');
  try { assertBudget(ws, a.daily_budget, id); } catch (e) { err((e as Error).message); }
  if (!s.audience?.countries?.length) err('Choose at least one country.');
  if (!s.creative?.primaryText) err('Write the primary text.');
  if (!s.creative?.link) err('Add the website link.');
  if (s.objective === 'OUTCOME_LEADS' && !s.creative?.leadFormId) issues.push({ level: 'warning', message: 'No lead form is chosen, so this campaign sends people to your website.' });
  const required: string[] = workspace(ws).compliance.adCategories ?? [], declared: string[] = s.specialCategories ?? required;
  for (const r of required) if (!declared.includes(r)) err(`Your industry requires the special ad category ${r.toLowerCase()}.`);
  if (declared.some((x) => ['HOUSING', 'EMPLOYMENT', 'FINANCIAL_PRODUCTS_SERVICES'].includes(x)) && (s.audience.ageMin > 18 || s.audience.ageMax < 65 || s.audience.genders.length)) err('This ad category does not allow targeting by age or gender.');
  contentIssues(ws, s.creative?.headline || 'x', s.creative?.primaryText || 'x').forEach((x) => issues.push(x));
  return { issues, ready: !issues.some((x) => x.level === 'error'), hash: adHash(a), currency: a.currency };
}
const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'HUF', 'TWD', 'IDR', 'COP', 'CRC', 'PYG']);
export const majorToMinor = (v: number, cur?: string) => Math.round(v * (ZERO_DECIMAL.has(cur ?? '') ? 1 : 100));
const minorToMajor = (v: number, cur?: string) => v / (ZERO_DECIMAL.has(cur ?? '') ? 1 : 100);
/**
 * Creates everything in Meta as PAUSED. Nothing can spend until a person activates it in a second step.
 * Ids are saved after each call, so an interrupted publish continues instead of creating duplicates.
 */
export async function publishAd(ws: string, id: string, hash: string, actor: Actor) {
  if (actor.type !== 'user') throw bad('Advertising can only be published by a person.');
  const p = preflightAd(ws, id), a = owned('ad_campaigns', ws, id, 'Ad campaign');
  if (p.hash !== hash) throw conflict('The draft changed since you opened it. Review it again.');
  if (!['draft', 'publish_failed'].includes(a.status)) throw conflict('This campaign is already in Meta.');
  if (!p.ready) throw bad('Fix the problems first.', p.issues);
  if (!db.run("UPDATE ad_campaigns SET status='publishing' WHERE id=? AND status IN ('draft','publish_failed')", id)) throw conflict('This campaign is already being published.');
  const i = meta(ws), m = client(i), s = a.spec, acct = i.config.adAccountId;
  const ids: Row = { ...(s.remote ?? {}) };
  const save = () => db.update('ad_campaigns', id, { spec: { ...s, remote: ids } });
  try {
    if (ids.uncertain) throw bad(`An earlier attempt may have created the ${ids.uncertain} in Meta without an answer. Check Ads Manager before trying again.`);
    const make = async (key: string, path: string, params: Row) => { if (ids[key]) return; try { ids[key] = (await m.post(path, params)).id; } catch (e) { if (e instanceof MetaError && e.ambiguous) ids.uncertain = key.replace('Id', ''); throw e; } finally { save(); } };
    await make('campaignId', `${acct}/campaigns`, { name: a.name, objective: s.objective, status: 'PAUSED', special_ad_categories: s.specialCategories ?? workspace(ws).compliance.adCategories ?? [], is_adset_budget_sharing_enabled: false });
    const leadForm = s.objective === 'OUTCOME_LEADS' && s.creative.leadFormId;
    await make('adsetId', `${acct}/adsets`, { name: `${a.name} audience`, campaign_id: ids.campaignId, status: 'PAUSED', daily_budget: majorToMinor(a.daily_budget, i.config.currency), billing_event: 'IMPRESSIONS', bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
      optimization_goal: leadForm ? 'LEAD_GENERATION' : s.objective === 'OUTCOME_AWARENESS' ? 'REACH' : s.objective === 'OUTCOME_ENGAGEMENT' ? 'POST_ENGAGEMENT' : 'LINK_CLICKS', ...(leadForm ? { destination_type: 'ON_AD' } : {}), ...(leadForm || s.objective === 'OUTCOME_AWARENESS' ? { promoted_object: { page_id: i.config.pageId } } : {}),
      targeting: { geo_locations: { countries: s.audience.countries }, age_min: s.audience.ageMin, age_max: s.audience.ageMax, ...(s.audience.genders.length ? { genders: s.audience.genders } : {}), ...(s.audience.interests.length ? { flexible_spec: [{ interests: s.audience.interests }] } : {}), targeting_automation: { advantage_audience: 0 } }, start_time: s.startAt, end_time: s.endAt });
    await make('creativeId', `${acct}/adcreatives`, { name: `${a.name} creative`, object_story_spec: { page_id: i.config.pageId, link_data: { message: s.creative.primaryText, link: s.creative.link, name: s.creative.headline, description: s.creative.description, picture: s.creative.imageUrl || undefined, call_to_action: { type: s.creative.cta, value: leadForm ? { lead_gen_form_id: s.creative.leadFormId } : { link: s.creative.link } } } } });
    await make('adId', `${acct}/ads`, { name: a.name, adset_id: ids.adsetId, creative: { creative_id: ids.creativeId }, status: 'PAUSED' });
    db.update('ad_campaigns', id, { external_id: ids.campaignId, status: 'paused', error: null, updated_at: iso() });
    db.run("UPDATE approvals SET status='approved', decided_at=? WHERE subject_id=? AND status='pending'", iso(), id);
    audit(ws, actor, 'ad.published_paused', 'ad_campaign', id, { hash, ...ids });
  } catch (e) { db.update('ad_campaigns', id, { status: 'publish_failed', error: (e as Error).message }); audit(ws, actor, 'ad.publish_failed', 'ad_campaign', id, { error: (e as Error).message }); throw bad((e as Error).message); }
  return owned('ad_campaigns', ws, id, 'Ad campaign');
}
export async function setAdStatus(ws: string, id: string, on: boolean, actor: Actor) {
  const a = owned('ad_campaigns', ws, id, 'Ad campaign');
  if (!a.external_id) throw bad('Publish this campaign to Meta first.');
  if (on) {
    if (actor.type !== 'user') throw bad('Only a person can start spending.');
    // An unknown budget cannot be checked against the limit, so it cannot be started from here.
    if (!a.daily_budget) throw bad('This campaign’s budget is set on its ad sets and cannot be checked against your limit here. Start it in Ads Manager.');
    assertBudget(ws, a.daily_budget, id);
  }
  const m = client(meta(ws)), r = a.spec?.remote;
  // Children first when starting, so the campaign switch is the last one and the single point that releases spend.
  if (on && r) { await m.post(r.adId, { status: 'ACTIVE' }); await m.post(r.adsetId, { status: 'ACTIVE' }); }
  await m.post(a.external_id, { status: on ? 'ACTIVE' : 'PAUSED' });
  db.update('ad_campaigns', id, { status: on ? 'active' : 'paused', updated_at: iso() });
  audit(ws, actor, on ? 'ad.activated' : 'ad.paused', 'ad_campaign', id, { dailyBudget: a.daily_budget });
  return owned('ad_campaigns', ws, id, 'Ad campaign');
}
export async function setAdBudget(ws: string, id: string, budget: number, actor: Actor) {
  const a = owned('ad_campaigns', ws, id, 'Ad campaign'), i = meta(ws);
  if (actor.type !== 'user') throw bad('Only a person can change a budget.');
  if (!a.external_id || !(a.spec?.remote?.adsetId || a.daily_budget)) throw bad('Change this budget in Ads Manager.');
  assertBudget(ws, budget, id);
  await client(i).post(a.spec?.remote?.adsetId ?? a.external_id, { daily_budget: majorToMinor(budget, i.config.currency) });
  db.update('ad_campaigns', id, { daily_budget: budget, updated_at: iso() });
  audit(ws, actor, 'ad.budget_changed', 'ad_campaign', id, { from: a.daily_budget, to: budget });
  return owned('ad_campaigns', ws, id, 'Ad campaign');
}
export function requestAdApproval(ws: string, id: string, actor: Actor) {
  const a = owned('ad_campaigns', ws, id, 'Ad campaign'), p = preflightAd(ws, id);
  if (a.status !== 'draft') throw conflict('Only a draft can be sent for approval.');
  db.run("UPDATE approvals SET status='withdrawn', decided_at=? WHERE subject_id=? AND status='pending'", iso(), id);
  db.insert('approvals', { id: newId('apr'), workspace_id: ws, kind: 'ad', subject_id: id, summary: `Create "${a.name}" in Meta, paused, at ${a.daily_budget} ${a.currency ?? ''} a day`, detail: { issues: p.issues }, hash: p.hash, requested_by: actor.name, created_at: iso() });
  notify(ws, 'info', `"${a.name}" is waiting for your approval`, `Requested by ${actor.name}`, '/approvals');
  return p;
}
export function deleteAd(ws: string, id: string, actor: Actor) {
  const a = owned('ad_campaigns', ws, id, 'Ad campaign');
  if (a.external_id || a.spec?.remote?.campaignId) throw bad('This campaign exists in Meta. Remove it in Ads Manager.');
  db.run('DELETE FROM ad_campaigns WHERE id=?', id);
  audit(ws, actor, 'ad.draft_deleted', 'ad_campaign', id);
}
