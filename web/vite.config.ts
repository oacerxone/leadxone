import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.LEADXONE_PORT ?? '4700';
export default defineConfig({
  plugins: [react(), tailwind()],
  build: { outDir: path.join(root, 'dist/web'), emptyOutDir: true, chunkSizeWarningLimit: 900, rolldownOptions: { onwarn: (w, next) => { if (w.code !== 'MODULE_LEVEL_DIRECTIVE') next(w); } } },
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    // node_modules may be a link to another disk.
    fs: { allow: [root, fs.realpathSync(path.join(root, 'node_modules'))] },
    proxy: Object.fromEntries(['/api', '/public', '/hooks', '/oauth'].map((p) => [p, { target: `http://127.0.0.1:${port}`, changeOrigin: false }])),
  },
});
