import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The React app lives in src/web and is built to dist/web, which the Fastify server serves in production.
// In development, Vite serves the app and forwards API and health calls to the Fastify server.
export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: {
    outDir: '../../dist/web',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3000',
      '/healthz': 'http://localhost:3000',
      '/readyz': 'http://localhost:3000',
    },
  },
});
