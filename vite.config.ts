import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { logRelayVitePlugin } from './server/logRelayVitePlugin.mjs';

export default defineConfig({
  plugins: [react(), logRelayVitePlugin()],
  base: './',
  server: {
    port: 5178,
    host: true,
  },
});
