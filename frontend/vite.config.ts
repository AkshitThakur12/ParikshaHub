import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    host: true,
    proxy: {
      '/api/core': {
        target: 'http://localhost:4001',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api\/core/, ''),
      },
      '/api/alloc': {
        target: 'http://localhost:4002',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api\/alloc/, ''),
      },
      '/api/exam-ops': {
        target: 'http://localhost:4003',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api\/exam-ops/, ''),
      },
      '/api/read': {
        target: 'http://localhost:4004',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api\/read/, ''),
      },
      '/api/notify': {
        target: 'http://localhost:4005',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api\/notify/, ''),
      },
      '/api/sim': {
        target: 'http://localhost:4006',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api\/sim/, ''),
      },
    },
  },
});
