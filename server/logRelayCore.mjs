import net from 'node:net';

const DEFAULT_PORT = 19000;
const DEFAULT_HOST = '127.0.0.1';
const MAX_RECENT_LINES = 500;
const MAX_SOCKET_BACKLOG_BYTES = 512 * 1024;
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const ALLOWED_HOSTS = new Set(['127.0.0.1', '0.0.0.0', '::1']);

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function normalizeHost(host) {
  if (typeof host === 'string' && ALLOWED_HOSTS.has(host.trim())) {
    return host.trim();
  }
  return DEFAULT_HOST;
}

function normalizeLine(line) {
  const text = String(line).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return text.endsWith('\n') ? text : `${text}\n`;
}

function formatListenError(err, host, port) {
  const code = err && typeof err === 'object' ? err.code : '';
  if (code === 'EADDRINUSE') {
    return `端口 ${port} 已被占用，请更换端口后重试`;
  }
  if (code === 'EACCES') {
    return `无权限监听 ${host}:${port}，请使用 1024–65535 范围内的端口`;
  }
  if (code === 'EADDRNOTAVAIL') {
    return `监听地址 ${host} 不可用`;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * 创建串口日志端口转发核心服务：
 * - 在指定 host:port 启动原生 TCP 广播服务，允许多个外部任务（nc / python / socat 等）并发只读监听；
 * - 维护最近日志环形缓存，支持新连接按需回放以及 HTTP `/recent` 快照查询与 `/stream` 流式订阅；
 * - 对慢消费者做写缓冲上限保护，避免某个卡住的监听客户端拖慢其他客户端或前端串口读取。
 */
export function createLogRelayService(options = {}) {
  const maxRecentLines = clampInt(options.maxRecentLines, 10, 5000, MAX_RECENT_LINES);

  /** @type {net.Server | null} */
  let tcpServer = null;
  /** @type {Set<net.Socket>} */
  const tcpClients = new Set();
  /** @type {Set<import('node:http').ServerResponse>} */
  const httpClients = new Set();
  /** @type {string[]} */
  let recentLines = [];

  let state = {
    running: false,
    host: normalizeHost(options.host),
    port: clampInt(options.port, 1, 65535, DEFAULT_PORT),
    replayLines: clampInt(options.replayLines, 0, maxRecentLines, 0),
    forwardedCount: 0,
    droppedCount: 0,
    startedAt: null,
    lastForwardAt: null,
    lastError: null,
  };

  function getStatus() {
    return {
      running: state.running,
      host: state.host,
      port: state.port,
      clientCount: tcpClients.size + httpClients.size,
      tcpClientCount: tcpClients.size,
      httpClientCount: httpClients.size,
      forwardedCount: state.forwardedCount,
      droppedCount: state.droppedCount,
      recentCount: recentLines.length,
      replayLines: state.replayLines,
      startedAt: state.startedAt,
      lastForwardAt: state.lastForwardAt,
      lastError: state.lastError,
    };
  }

  function safeWriteTcp(socket, payload) {
    if (socket.destroyed || !socket.writable) {
      tcpClients.delete(socket);
      return false;
    }
    if (socket.writableLength > MAX_SOCKET_BACKLOG_BYTES) {
      state.droppedCount += 1;
      return false;
    }
    try {
      socket.write(payload);
      return true;
    } catch {
      tcpClients.delete(socket);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      return false;
    }
  }

  function safeWriteHttp(res, payload) {
    if (res.destroyed || res.writableEnded) {
      httpClients.delete(res);
      return false;
    }
    if (res.writableLength > MAX_SOCKET_BACKLOG_BYTES) {
      state.droppedCount += 1;
      return false;
    }
    try {
      res.write(payload);
      return true;
    } catch {
      httpClients.delete(res);
      return false;
    }
  }

  function getRecent(limit = 100) {
    const n = clampInt(limit, 0, maxRecentLines, 100);
    if (n === 0 || recentLines.length === 0) return [];
    return recentLines.slice(-n);
  }

  function clearRecent() {
    recentLines = [];
  }

  function pushLines(lines) {
    if (!Array.isArray(lines) || lines.length === 0) {
      return { accepted: 0, clientCount: tcpClients.size + httpClients.size, forwardedCount: state.forwardedCount };
    }

    const normalized = [];
    for (const item of lines) {
      if (typeof item !== 'string') continue;
      normalized.push(normalizeLine(item));
    }
    if (normalized.length === 0) {
      return { accepted: 0, clientCount: tcpClients.size + httpClients.size, forwardedCount: state.forwardedCount };
    }

    for (const line of normalized) {
      recentLines.push(line);
    }
    if (recentLines.length > maxRecentLines) {
      recentLines = recentLines.slice(recentLines.length - maxRecentLines);
    }

    state.forwardedCount += normalized.length;
    state.lastForwardAt = Date.now();

    const payload = normalized.join('');
    for (const socket of Array.from(tcpClients)) {
      safeWriteTcp(socket, payload);
    }
    for (const res of Array.from(httpClients)) {
      safeWriteHttp(res, payload);
    }

    return {
      accepted: normalized.length,
      clientCount: tcpClients.size + httpClients.size,
      forwardedCount: state.forwardedCount,
    };
  }

  function attachHttpStreamClient(res, replayCount = state.replayLines) {
    httpClients.add(res);
    const cleanup = () => {
      httpClients.delete(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);

    const replay = getRecent(replayCount);
    if (replay.length > 0) {
      safeWriteHttp(res, replay.join(''));
    }
    return cleanup;
  }

  async function stop() {
    const server = tcpServer;
    tcpServer = null;

    for (const socket of Array.from(tcpClients)) {
      tcpClients.delete(socket);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }

    for (const res of Array.from(httpClients)) {
      httpClients.delete(res);
      try {
        res.end();
      } catch {
        // ignore
      }
    }

    if (server) {
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    }

    state.running = false;
    state.startedAt = null;
    return getStatus();
  }

  async function start(params = {}) {
    const requestedPort = clampInt(params.port, 1, 65535, NaN);
    const targetPort = Number.isNaN(requestedPort) ? state.port : requestedPort;
    if (params.port !== undefined && Number.isNaN(requestedPort)) {
      throw new Error('端口号必须是 1–65535 之间的整数');
    }

    const targetHost = params.host !== undefined ? normalizeHost(params.host) : state.host;
    const targetReplay =
      params.replayLines !== undefined
        ? clampInt(params.replayLines, 0, maxRecentLines, 0)
        : state.replayLines;

    // 已在同一 host:port 运行时，仅更新回放配置，不中断现有监听客户端
    if (state.running && tcpServer && state.host === targetHost && state.port === targetPort) {
      state.replayLines = targetReplay;
      state.lastError = null;
      return getStatus();
    }

    if (tcpServer) {
      await stop();
    }

    // allowHalfOpen: true 确保非交互式客户端（如 `nc 127.0.0.1 19000 </dev/null`）在 stdin EOF 后仍能持续接收日志
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15000);
      tcpClients.add(socket);

      // 只读广播端口：丢弃客户端误输入的数据，避免异常或注入串口
      socket.on('data', () => {});
      socket.on('error', () => {
        tcpClients.delete(socket);
      });
      socket.on('close', () => {
        tcpClients.delete(socket);
      });

      if (state.replayLines > 0) {
        const replay = getRecent(state.replayLines);
        if (replay.length > 0) {
          safeWriteTcp(socket, replay.join(''));
        }
      }
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        const message = formatListenError(err, targetHost, targetPort);
        state.lastError = message;
        try {
          server.close();
        } catch {
          // ignore
        }
        reject(new Error(message));
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(targetPort, targetHost);
    });

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : targetPort;

    server.on('error', (err) => {
      state.lastError = formatListenError(err, targetHost, actualPort);
    });

    tcpServer = server;
    state.running = true;
    state.host = targetHost;
    state.port = actualPort;
    state.replayLines = targetReplay;
    state.forwardedCount = 0;
    state.droppedCount = 0;
    state.startedAt = Date.now();
    state.lastForwardAt = null;
    state.lastError = null;

    return getStatus();
  }

  async function dispose() {
    await stop();
    clearRecent();
  }

  return {
    getStatus,
    start,
    stop,
    pushLines,
    getRecent,
    clearRecent,
    attachHttpStreamClient,
    dispose,
  };
}

function setCorsHeaders(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.headers['access-control-request-private-network'] === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        reject(new Error('请求体超过大小限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

/**
 * 创建 HTTP 中间件，处理 `/api/log-relay/*` 路由。
 * 可直接用于 Vite dev/preview server 以及独立 Node HTTP server。
 */
export function createLogRelayMiddleware(relayService, prefix = '/api/log-relay') {
  return async function logRelayMiddleware(req, res, next) {
    const rawUrl = req.url || '/';
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (!pathname.startsWith(prefix)) {
      if (typeof next === 'function') {
        next();
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not Found' });
      return;
    }

    setCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const subpath = pathname.slice(prefix.length) || '/';

    try {
      if (req.method === 'GET' && (subpath === '/status' || subpath === '/')) {
        sendJson(res, 200, { ok: true, available: true, status: relayService.getStatus() });
        return;
      }

      if (req.method === 'POST' && subpath === '/start') {
        const body = await readJsonBody(req);
        const status = await relayService.start({
          port: body.port,
          host: body.host,
          replayLines: body.replayLines,
        });
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (req.method === 'POST' && subpath === '/stop') {
        const status = await relayService.stop();
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (req.method === 'POST' && subpath === '/clear') {
        relayService.clearRecent();
        sendJson(res, 200, { ok: true, status: relayService.getStatus() });
        return;
      }

      if (req.method === 'POST' && subpath === '/push') {
        const body = await readJsonBody(req);
        const lines = Array.isArray(body.lines)
          ? body.lines
          : typeof body.line === 'string'
            ? [body.line]
            : [];
        const result = relayService.pushLines(lines);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'GET' && subpath === '/recent') {
        const limit = clampInt(parsedUrl.searchParams.get('limit'), 0, 5000, 100);
        const format = parsedUrl.searchParams.get('format');
        const lines = relayService.getRecent(limit);
        if (format === 'json') {
          sendJson(res, 200, { ok: true, count: lines.length, lines });
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(lines.join(''));
        return;
      }

      if (req.method === 'GET' && subpath === '/stream') {
        const replayParam = parsedUrl.searchParams.get('replay');
        const replayCount =
          replayParam !== null
            ? clampInt(replayParam, 0, 5000, 0)
            : relayService.getStatus().replayLines;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') {
          res.flushHeaders();
        }
        relayService.attachHttpStreamClient(res, replayCount);
        return;
      }

      sendJson(res, 404, { ok: false, error: `未知接口: ${req.method} ${subpath}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { ok: false, error: message, status: relayService.getStatus() });
    }
  };
}
