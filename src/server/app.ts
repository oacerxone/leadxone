import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import { AppError, cfg } from './ctx.ts';
import { allowedHosts, bind, originAllowed } from './http.ts';
import { systemRoutes } from './routes/system.ts';
import { crmRoutes } from './routes/crm.ts';
import { emailRoutes } from './routes/email.ts';
import { automationRoutes } from './routes/automation.ts';
import { webRoutes, publicRoutes } from './routes/web.ts';
import { growthRoutes } from './routes/growth.ts';
import { officeRoutes } from './routes/office.ts';

/** Messages are shown in sandboxed frames that run no script; the page itself loads nothing from outside. */
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
export const webRoot = () => [path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'web'), path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web'), path.resolve('dist/web')].find((p) => fs.existsSync(path.join(p, 'index.html')));

export async function buildApp() {
  const app = Fastify({ bodyLimit: 5 * 1024 * 1024, logger: false, trustProxy: false });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 500 * 1024 * 1024, files: 1, fields: 20 } });
  // Embedded forms post as text/plain to avoid a preflight request.
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_r, b, done) => done(null, b));
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_r, b, done) => done(null, Object.fromEntries(new URLSearchParams(b as string))));

  app.addHook('onRequest', async (req, reply) => {
    // A foreign name that resolves to this computer (DNS rebinding) is refused here.
    if (!allowedHosts().has(req.headers.host ?? '')) throw new AppError(421, 'This address is not served by Leadxone.', 'bad_host');
    const pub = /^\/(public|hooks)\//.test(req.url);
    if (!pub) {
      const o = req.headers.origin, site = req.headers['sec-fetch-site'];
      if (o !== undefined && !originAllowed(o)) throw new AppError(403, 'Requests from other websites are not accepted.', 'bad_origin');
      if (req.url.startsWith('/api/') && site && !['same-origin', 'none'].includes(String(site)) && !cfg.dev) throw new AppError(403, 'Requests from other websites are not accepted.', 'bad_origin');
    }
    reply.header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer').header('cross-origin-opener-policy', 'same-origin');
    if (!pub) reply.header('x-frame-options', 'DENY').header('content-security-policy', CSP);
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });
  app.setErrorHandler((e: any, req, reply) => {
    if (e instanceof ZodError) { const i = e.issues[0]; return reply.status(400).send({ error: `${i.path.join('.') || 'Request'}: ${i.message}`, code: 'invalid', details: e.issues.slice(0, 20).map((x) => ({ path: x.path.join('.'), message: x.message })) }); }
    if (e instanceof AppError) return reply.status(e.status).send({ error: e.message, code: e.code, details: e.details });
    if (e.statusCode >= 400 && e.statusCode < 500) return reply.status(e.statusCode).send({ error: e.message, code: 'invalid' });
    console.error(`${req.method} ${req.url.split('?')[0]}`, e);
    return reply.status(500).send({ error: 'Something went wrong in Leadxone. The details are in the log.', code: 'internal' });
  });

  bind(app);
  systemRoutes(); crmRoutes(); emailRoutes(); automationRoutes(); webRoutes(); growthRoutes(); officeRoutes();
  publicRoutes(app);
  const root = webRoot();
  if (root) await app.register(fastifyStatic, { root, wildcard: false, globIgnore: ['**/._*'], setHeaders: (r, p) => { r.header('cache-control', /assets[\\/]/.test(p) ? 'public, max-age=31536000, immutable' : 'no-cache'); } });
  app.setNotFoundHandler((req, reply) => {
    if (root && req.method === 'GET' && !/^\/(api|public|hooks|oauth)\//.test(req.url) && !/\.\w+$/.test(req.url.split('?')[0])) return reply.sendFile('index.html');
    return reply.status(404).send({ error: root || req.url.startsWith('/api') ? 'Not found.' : 'The interface has not been built yet. Run npm run build.', code: 'not_found' });
  });
  return app;
}
