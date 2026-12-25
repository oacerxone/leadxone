// Prepares a fresh copy: checks Node, installs packages, builds the app.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) { console.error(`Leadxone needs Node 22.13 or newer. This is ${process.version}. Get it from https://nodejs.org`); process.exit(1); }
const run = (cmd, args) => { const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' }); if (r.status) { console.error(`\nSetup stopped at: ${cmd} ${args.join(' ')}`); process.exit(r.status ?? 1); } };
// npm would replace a linked node_modules, which some people keep on another disk.
if (fs.lstatSync('node_modules', { throwIfNoEntry: false })?.isSymbolicLink() && fs.existsSync('node_modules/fastify')) console.log('node_modules is a link to another folder. Skipping the package installation.');
else run('npm', [fs.existsSync('package-lock.json') ? 'ci' : 'install', '--no-audit', '--no-fund']);
run(process.execPath, ['scripts/build.mjs']);
console.log('\nReady. Start it with:  npm start\nThe database is created on the first start, and a short setup opens in your browser.');
