import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { cfg, db, notFound, forbidden, AppError, type Actor } from './ctx.ts';
import type { Row } from './db.ts';
import { sessionActor, tokenActor, requireScope, checkPasscode } from './auth.ts';

export const COOKIE = 'lx_session';
export type Scope = 'public' | 'any' | 'read' | 'leads' | 'draft' | 'execute' | 'human';
export interface Ctx<B = any, Q = any> { ws: string; p: Row; body: B; q: Q; actor: Actor; req: FastifyRequest; reply: FastifyReply }
interface Options<B extends z.ZodType, Q extends z.ZodType> {
  scope: Scope; body?: B; query?: Q;
  /** Asks for the approval passcode when one is set. For actions that send, spend or reveal. */
  passcode?: boolean;
}
let app: FastifyInstance;
export const bind = (f: FastifyInstance) => { app = f; };
export function actorOf(req: FastifyRequest): Actor | null {
  const h = req.headers.authorization;
  // An access key always wins, so an agent cannot borrow a browser session by accident.
  if (h?.startsWith('Bearer ')) return tokenActor(h.slice(7));
  return sessionActor(req.cookies[COOKIE]);
}
/**
 * Every route goes through here: identity, permission, workspace access and input checks are
 * declared beside the path and cannot be left out.
 */
export function route<B extends z.ZodType = z.ZodAny, Q extends z.ZodType = z.ZodAny>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, o: Options<B, Q>, fn: (c: Ctx<z.output<B>, z.output<Q>>) => unknown) {
  app.route({ method, url: `/api${path}`, handler: async (req, reply) => {
    const actor = o.scope === 'public' ? { type: 'public' as const, name: 'Public' } : actorOf(req);
    if (!actor) throw new AppError(401, 'Sign in from the Leadxone launcher.', 'unauthorized');
    if (!['public', 'any'].includes(o.scope)) requireScope(actor, o.scope);
    const p = req.params as Row;
    if (p.ws !== undefined) {
      // The same answer for "absent" and "not yours", so keys cannot probe for other workspaces.
      if (actor.workspaces && !actor.workspaces.includes(p.ws)) throw notFound('Workspace');
      if (!db.get('SELECT 1 FROM workspaces WHERE id=?', p.ws)) throw notFound('Workspace');
    } else if (actor.type === 'agent' && actor.workspaces && method !== 'GET') throw forbidden('This access key is limited to certain workspaces.');
    if (o.passcode) checkPasscode(req.headers['x-passcode'] as string | undefined);
    const out = await fn({ ws: p.ws, p, body: o.body ? o.body.parse(req.body ?? {}) : req.body, q: o.query ? o.query.parse(req.query) : req.query, actor, req, reply } as any);
    return reply.sent ? reply : out === undefined ? { ok: true } : out;
  } });
}
export function allowedHosts(): Set<string> {
  const s = new Set([new URL(cfg.publicOrigin).host]);
  for (const h of ['127.0.0.1', 'localhost', '[::1]']) { s.add(`${h}:${cfg.port}`); if (cfg.dev) s.add(`${h}:5173`); }
  return s;
}
export const originAllowed = (o: string) => { try { const u = new URL(o); return allowedHosts().has(u.host) && (u.origin === new URL(cfg.publicOrigin).origin || u.protocol === 'http:'); } catch { return false; } };
export const id = z.string().min(1).max(60);
export const csvReply = (reply: FastifyReply, name: string, csv: string) => reply.header('content-disposition', `attachment; filename="${name}"`).type('text/csv; charset=utf-8').send('\ufeff' + csv);
export const fileReply = (reply: FastifyReply, name: string, data: Buffer | NodeJS.ReadableStream, type = 'application/octet-stream') => reply.header('content-disposition', `attachment; filename="${name.replace(/[^\w .()-]/g, '_')}"`).type(type).send(data);
