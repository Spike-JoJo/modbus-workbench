import { createLogRelayMiddleware, createLogRelayService } from './logRelayCore.mjs';

/**
 * Vite 内置串口日志端口转发插件：
 * 在 `npm run dev` 与 `npm run preview` 期间自动提供 `/api/log-relay/*` 控制与流式接口，
 * 前端点击开启转发即可在本地打开真实 TCP 监听端口，无需另起后台进程。
 */
export function logRelayVitePlugin() {
  const relayService = createLogRelayService();
  const middleware = createLogRelayMiddleware(relayService);

  const bindServer = (server) => {
    server.middlewares.use(middleware);
    server.httpServer?.once('close', () => {
      void relayService.dispose();
    });
  };

  return {
    name: 'modbus-workbench-log-relay',
    configureServer(server) {
      bindServer(server);
    },
    configurePreviewServer(server) {
      bindServer(server);
    },
  };
}
