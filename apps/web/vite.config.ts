import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    // WEB_URL in .env points here, so fail instead of silently changing port.
    port: 5173,
    strictPort: true,
    // Same origin in the browser, so the API needs no CORS setup.
    proxy: { '/api': 'http://localhost:3000' },
  },
});
