import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// In dev the UI runs on :5173 and proxies the API (including WebSockets) to `wrangler dev` on :8787.
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': { target: 'http://127.0.0.1:8787', ws: true, changeOrigin: true } } },
  build: { outDir: 'dist', sourcemap: false },
  test: { environment: 'node' },
});
