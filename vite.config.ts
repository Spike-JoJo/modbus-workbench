import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { logRelayVitePlugin } from './server/logRelayVitePlugin.mjs';

const rootEntry = fileURLToPath(new URL('./index.html', import.meta.url));
const serialEntry = fileURLToPath(new URL('./serial/index.html', import.meta.url));
const bleEntry = fileURLToPath(new URL('./ble/index.html', import.meta.url));

/**
 * 与 GitHub Pages 静态目录重定向保持一致：
 * 在 dev / preview 模式下访问无尾斜杠的 `/serial` 或 `/ble` 时，302 补全尾斜杠并保留 query。
 */
function channelTrailingSlashPlugin(): Plugin {
  const redirectMiddleware = (
    req: { url?: string },
    res: { statusCode: number; setHeader: (k: string, v: string) => void; end: () => void },
    next: () => void
  ) => {
    const rawUrl = req.url ?? '';
    const qIndex = rawUrl.indexOf('?');
    const pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
    const search = qIndex >= 0 ? rawUrl.slice(qIndex) : '';
    if (pathname === '/serial' || pathname === '/ble') {
      res.statusCode = 302;
      res.setHeader('Location', `${pathname}/${search}`);
      res.end();
      return;
    }
    next();
  };

  return {
    name: 'modbus-workbench-channel-slash',
    configureServer(server) {
      server.middlewares.use(redirectMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(redirectMiddleware);
    },
  };
}

export default defineConfig({
  appType: 'mpa',
  plugins: [react(), channelTrailingSlashPlugin(), logRelayVitePlugin()],
  base: './',
  build: {
    rollupOptions: {
      input: {
        index: rootEntry,
        serial: serialEntry,
        ble: bleEntry,
      },
    },
  },
  server: {
    port: 5178,
    host: true,
  },
});
