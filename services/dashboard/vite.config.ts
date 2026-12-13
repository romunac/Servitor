/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// In development the dashboard and the API share an origin through this
// proxy, as they do behind the production edge, so the API needs no CORS.
const apiTarget = process.env.SERVITOR_API_URL ?? 'http://localhost:8080';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/v1': { target: apiTarget, changeOrigin: true }
    }
  },
  test: {
    environment: 'jsdom',
    restoreMocks: true
  }
});
