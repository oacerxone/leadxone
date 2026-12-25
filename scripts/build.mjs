import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const only = process.argv[2];
if (only !== 'web') {
  fs.rmSync('dist/chunks', { recursive: true, force: true });
  await build({
    entryPoints: { cli: 'src/cli/index.ts' }, outdir: 'dist', outExtension: { '.js': '.mjs' }, bundle: true, splitting: true, chunkNames: 'chunks/[name]-[hash]',
    platform: 'node', format: 'esm', target: 'node22', packages: 'external', sourcemap: true, legalComments: 'none', logLevel: 'warning',
    define: { __VERSION__: JSON.stringify(pkg.version) },
  });
}
if (only !== 'server') { const { build: web } = await import('vite'); await web({ root: 'web', logLevel: 'warn' }); }
console.log(`Built Leadxone ${pkg.version}.`);
