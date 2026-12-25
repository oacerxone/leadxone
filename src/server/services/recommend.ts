import { db, workspace } from '../ctx.ts';
import { clock, iso, type Row } from '../db.ts';
import { brandKit } from './brand.ts';
import { campaignStats } from './campaigns.ts';

export interface Recommendation { id: string; priority: 1 | 2 | 3; title: string; why: string; link: string }
/** Plain rules over the workspace's own numbers. Rates are only judged once enough email has gone out to mean something. */
export function recommendations(ws: string): Recommendation[] {
  const out: Recommendation[] = [], w = workspace(ws);
  const add = (id: string, priority: 1 | 2 | 3, title: string, why: string, link: string) => out.push({ id, priority, title, why, link });
  const plural = (n: number, s: string) => `${n} ${s}${n === 1 ? '' : 's'}`;

  const waiting = db.scalar("SELECT count(*) FROM threads WHERE workspace_id=? AND status='open' AND unread=1 AND classification IN ('interested','quotation','info_request') AND last_message_at<?", ws, iso(clock.now() - 864e5));
  if (waiting) add('slow-replies', 1, `Answer ${waiting} interested ${waiting === 1 ? 'reply' : 'replies'}`, 'They have been waiting for more than a day.', '/inbox');
  const unclear = db.scalar("SELECT count(*) FROM threads WHERE workspace_id=? AND status='open' AND classification='manual_review'", ws);
  if (unclear) add('unclear', 2, `Sort ${unclear} unclear ${unclear === 1 ? 'reply' : 'replies'}`, 'The rules could not tell what these people want.', '/inbox?filter=review');
  for (const a of db.all("SELECT name,last_error FROM email_accounts WHERE workspace_id=? AND status='error'", ws)) add(`acct-${a.name}`, 1, `Reconnect ${a.name}`, a.last_error ?? 'The last connection test failed.', '/integrations');
  if (!w.profile.address?.trim()) add('address', 1, 'Add your postal address', 'Marketing email must show it, and no campaign can be approved without it.', '/settings');

  for (const c of db.all("SELECT id,name,status FROM campaigns WHERE workspace_id=? AND status IN ('active','paused','completed') ORDER BY updated_at DESC LIMIT 20", ws)) {
    const s: Row = campaignStats(ws, c.id), link = `/campaigns/${c.id}`;
    if (s.simulated) continue;
    if (s.sent >= 50 && s.bounced / s.sent > 0.03) add(`bounce-${c.id}`, 1, `Clean the list behind "${c.name}"`, `${(100 * s.bounced / s.sent).toFixed(1)}% of its email bounced. Above 3% harms delivery for every campaign on this account.`, link);
    if (s.contacted >= 50 && s.unsubscribed / s.contacted > 0.02) add(`unsub-${c.id}`, 2, `Narrow the audience of "${c.name}"`, `${(100 * s.unsubscribed / s.contacted).toFixed(1)}% unsubscribed, which suggests the offer does not fit these people.`, link);
    if (s.contacted >= 100 && s.replied / s.contacted < 0.01) add(`reply-${c.id}`, 2, `Rework the opening email of "${c.name}"`, `${s.replied} of ${s.contacted} people replied. Try a shorter message with one specific question.`, link);
    if (c.status === 'active' && db.scalar('SELECT count(*) FROM campaign_steps WHERE campaign_id=?', c.id) === 1) add(`single-${c.id}`, 3, `Add a follow-up to "${c.name}"`, 'It sends one email. Sequences stop by themselves when someone replies.', link);
  }
  const cold = db.scalar("SELECT count(*) FROM contacts c WHERE c.workspace_id=? AND c.lifecycle IN ('interested','qualified') AND COALESCE(c.last_activity_at,c.created_at)<? AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.contact_id=c.id AND t.status='open')", ws, iso(clock.now() - 7 * 864e5));
  if (cold) add('cold', 2, `Follow up with ${plural(cold, 'promising lead')}`, 'Nothing has happened with them for a week and no task is planned.', '/contacts?view=interested');
  const late = db.scalar("SELECT count(*) FROM deals WHERE workspace_id=? AND status='open' AND expected_close<?", ws, iso().slice(0, 10));
  if (late) add('late', 2, `Update ${plural(late, 'deal')} past the expected close date`, 'Forecasts are only as good as these dates.', '/pipeline');
  for (const f of db.all("SELECT w.id,w.name,count(*) n FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id WHERE r.workspace_id=? AND r.status='failed' AND r.mode='live' AND r.started_at>? GROUP BY w.id ORDER BY n DESC LIMIT 5", ws, iso(clock.now() - 7 * 864e5))) add(`fail-${f.id}`, 1, `Fix "${f.name}"`, `It failed for ${plural(f.n, 'contact')} in the last 7 days.`, `/workflows/${f.id}`);
  if (!db.scalar("SELECT count(*) FROM workflows WHERE workspace_id=? AND status='published'", ws) && db.scalar('SELECT count(*) FROM contacts WHERE workspace_id=?', ws)) add('no-workflow', 3, 'Publish a first workflow', 'Your industry template includes drafts you can test without sending anything.', '/workflows');
  const kit = brandKit(ws);
  if (kit.missing.length > 3) add('brand', 3, 'Complete your brand kit', `Still missing: ${kit.missing.slice(0, 3).map((m) => m.label.toLowerCase()).join(', ')} and more. Your AI writes better emails and ads with it.`, '/settings/brand');
  return out.sort((a, b) => a.priority - b.priority);
}
