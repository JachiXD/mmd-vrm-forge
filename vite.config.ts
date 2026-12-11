import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    exclude: ['mmd-parser'],
  },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 1600,
  },
});
