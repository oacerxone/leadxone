import { z } from 'zod';
import { bad, db } from '../ctx.ts';
import { route } from '../http.ts';
import * as A from '../services/ads.ts';
import * as T from '../services/ai.ts';
import { getIntegration } from '../services/collector.ts';
import { workspace } from '../ctx.ts';

export function growthRoutes() {
  route('PUT', '/w/:ws/meta', { scope: 'human', body: z.object({ token: z.string().max(2000), appId: z.string().max(60), appSecret: z.string().max(200), version: z.string().max(10), adAccountId: z.string().max(60).nullable(), pageId: z.string().regex(/^\d+$/).nullable() }).partial() }, ({ ws, body, actor }) => A.saveMeta(ws, body, actor));
  route('POST', '/w/:ws/meta/login', { scope: 'human' }, ({ ws }) => ({ url: A.metaLoginUrl(ws) }));
  route('POST', '/w/:ws/meta/diagnose', { scope: 'human' }, ({ ws }) => A.diagnoseMeta(ws));
  route('GET', '/w/:ws/meta/interests', { scope: 'human', query: z.object({ q: z.string().trim().min(2).max(100) }) }, ({ ws, q }) => A.searchInterests(ws, q.q));
  route('POST', '/w/:ws/meta/sync', { scope: 'execute' }, async ({ ws }) => { const i = getIntegration(ws, 'meta'); if (!i) throw bad('Meta is not connected.'); if (i.status === 'untested' || i.status === 'needs_credentials') throw bad('Run the connection check first.'); return A.syncMeta(i.id); });
  route('GET', '/w/:ws/ads', { scope: 'read' }, ({ ws }) => A.listAds(ws));
  route('GET', '/w/:ws/ads/:id', { scope: 'read' }, ({ ws, p }) => { const a = A.listAds(ws).find((x) => x.id === p.id); if (!a) throw bad('Ad campaign not found.'); return { ...a, ...(a.origin === 'local' && !a.external_id ? { preflight: A.preflightAd(ws, p.id) } : {}) }; });
  route('POST', '/w/:ws/ads', { scope: 'draft' }, ({ ws, body, actor }) => A.saveAdDraft(ws, null, body, actor));
  route('PUT', '/w/:ws/ads/:id', { scope: 'draft' }, ({ ws, p, body, actor }) => A.saveAdDraft(ws, p.id, body, actor));
  route('POST', '/w/:ws/ads/:id/request-approval', { scope: 'execute' }, ({ ws, p, actor }) => A.requestAdApproval(ws, p.id, actor));
  route('POST', '/w/:ws/ads/:id/publish', { scope: 'human', passcode: true, body: z.object({ hash: z.string() }) }, ({ ws, p, body, actor }) => A.publishAd(ws, p.id, body.hash, actor));
  route('POST', '/w/:ws/ads/:id/activate', { scope: 'human', passcode: true }, ({ ws, p, actor }) => A.setAdStatus(ws, p.id, true, actor));
  route('POST', '/w/:ws/ads/:id/pause', { scope: 'execute' }, ({ ws, p, actor }) => A.setAdStatus(ws, p.id, false, actor));
  route('POST', '/w/:ws/ads/:id/budget', { scope: 'human', passcode: true, body: z.object({ dailyBudget: z.number().min(1).max(1e6) }) }, ({ ws, p, body, actor }) => A.setAdBudget(ws, p.id, body.dailyBudget, actor));
  route('POST', '/w/:ws/ads/:id/duplicate', { scope: 'draft' }, ({ ws, p, actor }) => A.duplicateAd(ws, p.id, actor));
  route('DELETE', '/w/:ws/ads/:id', { scope: 'human' }, ({ ws, p, actor }) => A.deleteAd(ws, p.id, actor));

  route('PUT', '/w/:ws/ai', { scope: 'human', body: z.object({ provider: z.enum(T.AI_PROVIDERS), model: z.string().max(100).optional(), baseUrl: z.string().max(300).optional(), apiKey: z.string().max(500).optional(), autoClassify: z.boolean().optional() }) }, ({ ws, body, actor }) => { T.saveAiSettings(ws, body, actor); return T.publicAi(workspace(ws).ai); });
  route('POST', '/w/:ws/ai/test', { scope: 'human' }, async ({ ws }) => { const r = await T.runAi(ws, 'content', { brief: 'Write the single sentence: The connection works.' }); return r.result ? { ok: true, message: r.result.text } : { ok: true, message: 'A test task is waiting for your agent.' }; });
  route('POST', '/w/:ws/ai/run', { scope: 'human', body: z.object({ kind: z.enum(['content', 'workflow', 'email']), brief: z.string().min(3).max(8000) }) }, ({ ws, body }) => {
    const w = workspace(ws);
    return T.runAi(ws, body.kind, { brief: body.brief, business: { name: w.name, industry: w.industry_key, description: w.profile.description, services: w.profile.services, tone: w.profile.tone, contentRules: w.compliance.contentRules?.map((r: any) => r.message) } });
  });
  // Task inputs can contain conversations, so reading and working on them needs both permissions.
  route('GET', '/w/:ws/ai/tasks', { scope: 'leads', query: z.object({ status: z.string().optional() }) }, ({ ws, q }) => T.listAiTasks(ws, q.status).map(({ input, ...t }) => t));
  route('GET', '/w/:ws/ai/tasks/:id', { scope: 'leads' }, ({ ws, p }) => { const t = db.get('SELECT * FROM ai_tasks WHERE id=? AND workspace_id=?', p.id, ws); if (!t) throw bad('AI task not found.'); return t; });
  const needsLeads = (a: { type: string; scopes?: string[] }) => { if (a.type === 'agent' && !a.scopes?.includes('leads')) throw bad('AI tasks contain lead data, so this key also needs the "leads" permission.'); };
  route('POST', '/w/:ws/ai/tasks/claim', { scope: 'execute', body: z.object({ id: z.string().optional() }) }, ({ ws, body, actor }) => { needsLeads(actor); return { task: T.claimAiTask(ws, body.id, actor) }; });
  route('POST', '/w/:ws/ai/tasks/:id/complete', { scope: 'execute', body: z.object({ result: z.any().optional(), error: z.string().max(1000).optional() }) }, ({ ws, p, body, actor }) => { needsLeads(actor); const t = T.completeAiTask(ws, p.id, body.result, body.error, actor); return { id: t.id, status: t.status }; });
}
