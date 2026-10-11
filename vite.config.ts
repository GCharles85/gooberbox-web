import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Proxy API calls to the YARP gateway (which routes /api/* to the C# backend and
    // the rest to legacy PHP). Everything goes through this one origin in dev, so the
    // auth cookie set by /api/auth/login is stored for localhost:5173 and sent back.
    proxy: {
      // Long timeout: video generation can take several minutes.
      '/api': { target: 'http://localhost:8080', changeOrigin: false, timeout: 900000, proxyTimeout: 900000 },
    },
  },
})
