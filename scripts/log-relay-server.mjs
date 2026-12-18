#!/usr/bin/env node
import http from 'node:http';
import { createLogRelayMiddleware, createLogRelayService } from '../server/logRelayCore.mjs';

function parseArgs(argv) {
  const opts = {
    apiHost: '127.0.0.1',
    apiPort: 5179,
    tcpHost: '127.0.0.1',
    tcpPort: 19000,
    autoStart: false,
    replayLines: 0,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--api-port' && next) {
      opts.apiPort = Number(next) || opts.apiPort;
      i++;
    } else if (arg === '--api-host' && next) {
      opts.apiHost = next;
      i++;
    } else if (arg === '--tcp-port' && next) {
      opts.tcpPort = Number(next) || opts.tcpPort;
      i++;
    } else if (arg === '--tcp-host' && next) {
      opts.tcpHost = next;
      i++;
    } else if (arg === '--replay' && next) {
      opts.replayLines = Number(next) || 0;
      i++;
    } else if (arg === '--auto-start') {
      opts.autoStart = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Modbus Workbench 独立串口日志转发服务

用法:
  npm run log-relay -- [选项]

选项:
  --api-port <port>   HTTP 控制接口端口 (默认: 5179)
  --api-host <host>   HTTP 控制接口监听地址 (默认: 127.0.0.1)
  --tcp-port <port>   默认 TCP 转发端口 (默认: 19000)
  --tcp-host <host>   默认 TCP 监听地址 (默认: 127.0.0.1，可选 0.0.0.0)
  --replay <n>        新连接自动回放最近 n 行缓存日志 (默认: 0)
  --auto-start        启动时立即开放 TCP 监听端口
`);
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const relayService = createLogRelayService({
  host: opts.tcpHost,
  port: opts.tcpPort,
  replayLines: opts.replayLines,
});
const middleware = createLogRelayMiddleware(relayService);

const server = http.createServer((req, res) => {
  void middleware(req, res, () => {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
  });
});

async function main() {
  if (opts.autoStart) {
    const status = await relayService.start({
      host: opts.tcpHost,
      port: opts.tcpPort,
      replayLines: opts.replayLines,
    });
    console.log(`[log-relay] TCP 转发端口已自动开启: ${status.host}:${status.port}`);
  }

  server.listen(opts.apiPort, opts.apiHost, () => {
    console.log(`[log-relay] 控制接口已就绪: http://${opts.apiHost}:${opts.apiPort}`);
    console.log(`[log-relay] 在工作台「串口日志 -> 日志端口转发 -> 设置」中可填写该地址，或本地 npm run dev 直接内置使用。`);
    console.log(`[log-relay] 外部监听示例: nc ${opts.tcpHost} ${opts.tcpPort}`);
    console.log(`[log-relay] HTTP 流示例:  curl -N http://${opts.apiHost}:${opts.apiPort}/api/log-relay/stream`);
  });
}

const shutdown = async () => {
  await relayService.dispose();
  server.close(() => process.exit(0));
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

main().catch((err) => {
  console.error('[log-relay] 启动失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
