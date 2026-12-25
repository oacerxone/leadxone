// API with reload on port 4700 plus Vite on 5173. Uses its own data folder, so real data is never touched.
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const port = process.env.LEADXONE_PORT ?? '4700', web = 'http://127.0.0.1:5173';
const env = { ...process.env, LEADXONE_PORT: port, LEADXONE_DEV: '1', LEADXONE_NO_KEYCHAIN: '1', LEADXONE_WEB: web, LEADXONE_DATA_DIR: process.env.LEADXONE_DATA_DIR ?? path.join(os.homedir(), '.leadxone-dev') };
const tsx = 'node_modules/tsx/dist/cli.mjs';
const kids = [[tsx, 'watch', '--clear-screen=false', 'src/cli/index.ts', 'start'], ['node_modules/vite/bin/vite.js', 'web', '--config', 'web/vite.config.ts', '--clearScreen', 'false']].map((a) => spawn(process.execPath, a, { env, stdio: 'inherit' }));
let ending = false;
const end = (code = 0) => { if (ending) return; ending = true; kids.forEach((k) => k.kill()); setTimeout(() => process.exit(code), 1500); };
kids.forEach((k) => k.on('exit', (c) => end(c ?? 0)));
process.on('SIGINT', () => end()); process.on('SIGTERM', () => end());
for (let i = 0; i < 100 && !ending; i++) {
  await new Promise((r) => setTimeout(r, 300));
  try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok && (await fetch(web)).ok) { console.log(`\nOpen: ${execFileSync(process.execPath, [tsx, 'src/cli/index.ts', 'link'], { env, encoding: 'utf8' }).trim()}\n`); break; } } catch { /* still starting */ }
}
