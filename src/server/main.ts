import fs from 'node:fs';
import path from 'node:path';
import { cfg, db, getSetting, initContext } from './ctx.ts';
import { loadConfig, type Config } from './config.ts';
import { launcherKey } from './auth.ts';
import { buildApp } from './app.ts';
import { seedTemplates } from './services/workspaces.ts';
import { startEngine, stopEngine } from './engine/worker.ts';

/** Keeps two copies of the service from working on one database, which could send mail twice. */
async function lock() {
  const file = path.join(cfg.dataDir, 'leadxone.pid');
  const other = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  // After a crash the number may belong to an unrelated program, so a recent heartbeat is needed as well.
  const alive = Date.now() - getSetting('heartbeat', { at: 0 }).at < 60_000;
  const living = () => { try { process.kill(other, 0); return true; } catch (e: any) { return e.code !== 'ESRCH'; } };
  if (other && alive && other !== process.pid) {
    // A copy that was just asked to quit may still be finishing its last message.
    for (let i = 0; i < 40 && living(); i++) await new Promise((r) => setTimeout(r, 250));
    if (living()) throw new Error(`Leadxone is already running with this data (process ${other}).`);
  }
  fs.writeFileSync(file, String(process.pid));
  return () => fs.rmSync(file, { force: true });
}
export async function serve(overrides: Partial<Config> = {}, o: { engine?: boolean } = {}) {
  const config = loadConfig(overrides);
  await initContext(config);
  const unlock = await lock();
  try {
    launcherKey();
    seedTemplates();
    const app = await buildApp();
    await app.listen({ host: config.host, port: config.port });
    if (config.port === 0) { config.port = (app.server.address() as any).port; config.publicOrigin = `http://127.0.0.1:${config.port}`; }
    if (o.engine !== false) startEngine();
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= (async () => { await app.close(); await stopEngine(); db.run('PRAGMA optimize'); db.close(); unlock(); })());
    return { app, config, close };
  } catch (e) { unlock(); throw e; }
}
