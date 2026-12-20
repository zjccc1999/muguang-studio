import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
      '/media': 'http://127.0.0.1:8787'
    }
  },
  build: {
    outDir: 'dist',
    manifest: true,
    rollupOptions: {
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          const moduleId = id.replaceAll('\\', '/');
          if (/\/node_modules\/(recharts|recharts-scale|d3-[^/]+|victory-vendor|decimal\.js-light|react-smooth)\//.test(moduleId)) return 'admin-charts';
        }
      }
    },
    chunkSizeWarningLimit: 1400
  }
});
