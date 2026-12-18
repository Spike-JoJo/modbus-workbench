import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogRelayMiddleware, createLogRelayService } from './logRelayCore.mjs';

function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function connectTcpClient(port, { halfCloseImmediately = false } = {}) {
  return new Promise((resolve, reject) => {
    let received = '';
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      if (halfCloseImmediately) {
        socket.end();
      }
      resolve({
        socket,
        getText: () => received,
        waitForText: (needle, timeoutMs = 2000) =>
          new Promise((res, rej) => {
            if (received.includes(needle)) {
              res(received);
              return;
            }
            const timer = setTimeout(() => {
              socket.off('data', onData);
              rej(new Error(`Timed out waiting for "${needle}", got: ${JSON.stringify(received)}`));
            }, timeoutMs);
            const onData = () => {
              if (received.includes(needle)) {
                clearTimeout(timer);
                socket.off('data', onData);
                res(received);
              }
            };
            socket.on('data', onData);
          }),
        close: () =>
          new Promise((res) => {
            if (socket.destroyed) {
              res();
              return;
            }
            socket.once('close', () => res());
            socket.destroy();
          }),
      });
    });
    socket.on('data', (chunk) => {
      received += chunk.toString('utf-8');
    });
    socket.once('error', reject);
  });
}

describe('logRelayCore TCP & HTTP relay', () => {
  const disposables = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      const fn = disposables.pop();
      await fn();
    }
  });

  it('broadcasts pushed logs to multiple TCP listeners including half-open clients and supports replay', async () => {
    const port = await allocateFreePort();
    const relay = createLogRelayService();
    disposables.push(() => relay.dispose());

    const st = await relay.start({ host: '127.0.0.1', port, replayLines: 10 });
    expect(st.running).toBe(true);
    expect(st.port).toBe(port);

    const clientA = await connectTcpClient(port);
    disposables.push(() => clientA.close());
    // 模拟非交互式终端 `nc 127.0.0.1 <port> </dev/null` 立即半关闭写端
    const clientB = await connectTcpClient(port, { halfCloseImmediately: true });
    disposables.push(() => clientB.close());

    // 等待两端连接完成注册
    await new Promise((r) => setTimeout(r, 40));
    expect(relay.getStatus().tcpClientCount).toBe(2);

    relay.pushLines(['[I/chg] CP=12.0V', '[D/meter] U=220.5V']);

    await clientA.waitForText('[D/meter] U=220.5V\n');
    await clientB.waitForText('[D/meter] U=220.5V\n');
    expect(clientA.getText()).toBe('[I/chg] CP=12.0V\n[D/meter] U=220.5V\n');
    expect(clientB.getText()).toBe('[I/chg] CP=12.0V\n[D/meter] U=220.5V\n');

    // 新连接的客户端应收到最近缓存回放
    const clientC = await connectTcpClient(port);
    disposables.push(() => clientC.close());
    await clientC.waitForText('[D/meter] U=220.5V\n');
    expect(clientC.getText()).toBe('[I/chg] CP=12.0V\n[D/meter] U=220.5V\n');

    const stopped = await relay.stop();
    expect(stopped.running).toBe(false);
    expect(stopped.clientCount).toBe(0);
  });

  it('exposes HTTP control, recent snapshot, live stream and reports EADDRINUSE clearly', async () => {
    const relay = createLogRelayService();
    disposables.push(() => relay.dispose());
    const middleware = createLogRelayMiddleware(relay);

    const httpServer = http.createServer((req, res) => {
      void middleware(req, res);
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    disposables.push(() => new Promise((resolve) => httpServer.close(() => resolve())));

    const apiPort = httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${apiPort}/api/log-relay`;
    const tcpPort = await allocateFreePort();

    // 1. 启动 TCP 转发
    const startRes = await fetch(`${baseUrl}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: '127.0.0.1', port: tcpPort, replayLines: 0 }),
    });
    const startJson = await startRes.json();
    expect(startRes.status).toBe(200);
    expect(startJson.ok).toBe(true);
    expect(startJson.status.running).toBe(true);

    // 2. HTTP 流订阅 + TCP 客户端同时监听
    const tcpClient = await connectTcpClient(tcpPort);
    disposables.push(() => tcpClient.close());

    const streamController = new AbortController();
    disposables.push(() => streamController.abort());
    const streamRes = await fetch(`${baseUrl}/stream`, { signal: streamController.signal });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body.getReader();

    await new Promise((r) => setTimeout(r, 30));

    // 3. 推送日志
    const pushRes = await fetch(`${baseUrl}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lines: ['[I/net] online'] }),
    });
    const pushJson = await pushRes.json();
    expect(pushJson.ok).toBe(true);
    expect(pushJson.accepted).toBe(1);

    await tcpClient.waitForText('[I/net] online\n');
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain('[I/net] online\n');
    streamController.abort();

    // 4. 查询最近日志快照
    const recentRes = await fetch(`${baseUrl}/recent?limit=10`);
    expect(await recentRes.text()).toBe('[I/net] online\n');

    // 5. 验证端口占用错误提示
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    disposables.push(() => new Promise((resolve) => blocker.close(() => resolve())));
    const occupiedPort = blocker.address().port;

    const conflictRes = await fetch(`${baseUrl}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: '127.0.0.1', port: occupiedPort }),
    });
    const conflictJson = await conflictRes.json();
    expect(conflictRes.status).toBe(400);
    expect(conflictJson.ok).toBe(false);
    expect(conflictJson.error).toContain('已被占用');
  });
});
