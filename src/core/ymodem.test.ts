import { describe, expect, it } from 'vitest';
import { formatYmodemFileNameWithMd5, md5Hex } from './md5';
import { SerialModbusManager } from './serialManager';
import {
  buildYmodemDataPackets,
  buildYmodemEmptyHeaderPacket,
  buildYmodemHeaderPacket,
  crc16Xmodem,
  YMODEM_CAN,
  YMODEM_EOF,
  YMODEM_SOH,
  YMODEM_STX,
  YmodemSender,
  type YmodemTransport,
} from './ymodem';
import {
  MockYmodemBoardReceiver,
  type MockYmodemCompletedFile,
  type MockYmodemReceiverOptions,
} from './ymodemMockReceiver';

const enc = new TextEncoder();
const dec = new TextDecoder();

function createLoopbackPair(receiverOptions?: MockYmodemReceiverOptions): {
  transport: YmodemTransport;
  receiver: MockYmodemBoardReceiver;
  consoleTexts: string[];
  injectRxFromDevice: (bytes: Uint8Array) => void;
  getCompleted: () => MockYmodemCompletedFile | null;
} {
  let listener: ((chunk: Uint8Array) => void) | null = null;
  let completed: MockYmodemCompletedFile | null = null;
  const consoleTexts: string[] = [];

  const emitToHost = (bytes: Uint8Array) => {
    if (listener) {
      listener(bytes);
    } else {
      consoleTexts.push(dec.decode(bytes));
    }
  };

  const receiver = new MockYmodemBoardReceiver(
    emitToHost,
    {
      handshakeIntervalMs: 40,
      eraseDelayMs: 15,
      packetDelayMs: 1,
      ...receiverOptions,
    },
    (file) => {
      completed = file;
    }
  );

  const transport: YmodemTransport = {
    write: async (bytes) => {
      receiver.feedFromHost(bytes);
    },
    subscribeRx: (fn) => {
      listener = fn;
      return () => {
        if (listener === fn) listener = null;
      };
    },
    onConsoleBytes: (bytes) => {
      consoleTexts.push(dec.decode(bytes));
    },
  };

  return {
    transport,
    receiver,
    consoleTexts,
    injectRxFromDevice: emitToHost,
    getCompleted: () => completed,
  };
}

describe('MD5 & mainboard filename helper', () => {
  it('matches RFC 1321 standard MD5 test vectors', () => {
    expect(md5Hex(enc.encode(''))).toBe('D41D8CD98F00B204E9800998ECF8427E');
    expect(md5Hex(enc.encode('a'))).toBe('0CC175B9C0F1B6A831C399E269772661');
    expect(md5Hex(enc.encode('abc'))).toBe('900150983CD24FB0D6963F7D28E17F72');
    expect(md5Hex(enc.encode('message digest'))).toBe('F96B697D7CB7938D525A2F31AAF161D0');
    expect(md5Hex(enc.encode('abcdefghijklmnopqrstuvwxyz'))).toBe('C3FCD3D76192E4007DFB496CCA67E13B');
    expect(
      md5Hex(enc.encode('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'))
    ).toBe('D174AB98D277D9F5A5611C2C9F419D9F');
  });

  it('appends uppercase 8-char MD5 prefix when missing and clamps filename length', () => {
    const digest = '900150983CD24FB0D6963F7D28E17F72';

    const appended = formatYmodemFileNameWithMd5('app.bin', digest, true, 120);
    expect(appended.wireName).toBe('app_90015098.bin');
    expect(appended.alreadyMatched).toBe(false);

    // 已经包含大写 8 位 MD5 时不重复追加
    const already = formatYmodemFileNameWithMd5('aevac_90015098_v1.bin', digest, true, 120);
    expect(already.wireName).toBe('aevac_90015098_v1.bin');
    expect(already.alreadyMatched).toBe(true);

    // 仅含小写 MD5 时（主板 strstr 区分大小写）仍需追加大写 8 位
    const lowerOnly = formatYmodemFileNameWithMd5('app_90015098_abcd.bin', 'ABCD1234000000000000000000000000', true, 120);
    expect(lowerOnly.wireName).toBe('app_90015098_abcd_ABCD1234.bin');
    expect(lowerOnly.alreadyMatched).toBe(false);

    // 关闭自动追加时保持原样
    const raw = formatYmodemFileNameWithMd5('app.bin', digest, false, 120);
    expect(raw.wireName).toBe('app.bin');

    // 超长文件名截断后仍保留 8 位大写 MD5 与扩展名
    const veryLong = `${'a'.repeat(150)}.bin`;
    const clamped = formatYmodemFileNameWithMd5(veryLong, digest, true, 120);
    expect(enc.encode(clamped.wireName).length).toBeLessThanOrEqual(120);
    expect(clamped.wireName.includes('90015098')).toBe(true);
    expect(clamped.wireName.endsWith('.bin')).toBe(true);
    expect(clamped.truncated).toBe(true);
  });
});

describe('YMODEM framing and CRC16-XMODEM', () => {
  it('computes standard CRC-16/XMODEM checksum', () => {
    expect(crc16Xmodem(enc.encode('123456789'))).toBe(0x31c3);
    expect(crc16Xmodem(new Uint8Array(128))).toBe(0x0000);
  });

  it('builds Packet 0 header, empty batch packet, and data packets with seq wraparound', () => {
    const hdr = buildYmodemHeaderPacket('app_12345678.bin', 2048);
    expect(hdr.length).toBe(133);
    expect(hdr[0]).toBe(YMODEM_SOH);
    expect(hdr[1]).toBe(0x00);
    expect(hdr[2]).toBe(0xff);
    const expectedMeta = 'app_12345678.bin\x002048\x00';
    const metaStr = dec.decode(hdr.subarray(3, 3 + expectedMeta.length));
    expect(metaStr).toBe(expectedMeta);

    const empty = buildYmodemEmptyHeaderPacket();
    expect(empty.length).toBe(133);
    expect(empty[0]).toBe(YMODEM_SOH);
    expect(empty[1]).toBe(0x00);
    expect(empty[2]).toBe(0xff);
    expect(empty[131]).toBe(0x00);
    expect(empty[132]).toBe(0x00);

    // 1024B 模式下 1100B 文件拆为 1 个 STX (1024B) + 1 个 SOH (128B, 尾部 0x1A 填充)
    const sample1100 = new Uint8Array(1100).map((_, i) => i & 0xff);
    const pkts1k = buildYmodemDataPackets(sample1100, 1024);
    expect(pkts1k.length).toBe(2);
    expect(pkts1k[0][0]).toBe(YMODEM_STX);
    expect(pkts1k[0].length).toBe(1029);
    expect(pkts1k[0][1]).toBe(1);
    expect(pkts1k[0][2]).toBe(0xfe);
    expect(pkts1k[1][0]).toBe(YMODEM_SOH);
    expect(pkts1k[1].length).toBe(133);
    expect(pkts1k[1][1]).toBe(2);
    expect(pkts1k[1][2]).toBe(0xfd);
    expect(pkts1k[1][3 + 76]).toBe(YMODEM_EOF);

    // 260 包测试 8-bit 序号绕回：255 -> 0 -> 1 -> 2 -> 3 -> 4
    const big = new Uint8Array(260 * 128);
    const pkts128 = buildYmodemDataPackets(big, 128);
    expect(pkts128.length).toBe(260);
    expect(pkts128[254][1]).toBe(255);
    expect(pkts128[255][1]).toBe(0);
    expect(pkts128[255][2]).toBe(0xff);
    expect(pkts128[256][1]).toBe(1);
    expect(pkts128[259][1]).toBe(4);
  });
});

describe('YmodemSender end-to-end protocol with MockYmodemBoardReceiver', () => {
  it('auto-enters SerialConsole menu, ignores noisy log with C, and passes mainboard MD5 check', async () => {
    const payload = new Uint8Array(3500).map((_, i) => (i * 37 + 13) & 0xff);
    const digest = md5Hex(payload);
    const { wireName } = formatYmodemFileNameWithMd5('aevac_app.bin', digest, true);

    const { transport, receiver, consoleTexts, injectRxFromDevice, getCompleted } = createLoopbackPair();
    const sender = new YmodemSender(transport, {
      blockSize: 1024,
      autoEnterConsole: true,
      handshakeTimeoutMs: 5000,
      headerAckTimeoutMs: 3000,
      packetTimeoutMs: 2000,
    });

    const promise = sender.sendFile(wireName, payload);

    // 先经由实际接收通道混入一条包含大写 'C' 的普通日志，确保不误触发 YMODEM 握手，随后主板输出 SerialConsole 菜单
    setTimeout(() => {
      injectRxFromDevice(enc.encode('[I/chg] CP=12.01V init\r\n'));
      receiver.startBootMenu();
    }, 10);

    const progress = await promise;
    // 等待模拟主板输出最终 MD5 校验与重启回显
    await new Promise((r) => setTimeout(r, 60));

    expect(progress.stage).toBe('completed');
    expect(progress.bytesSent).toBe(payload.length);
    expect(progress.packetsSent).toBe(4); // 1024*3 + 428 = 3500
    const completed = getCompleted();
    expect(completed).not.toBeNull();
    expect(completed!.fileName).toBe(wireName);
    expect(completed!.data).toEqual(payload);
    expect(completed!.md5Passed).toBe(true);
    expect(consoleTexts.join('')).toContain('file md5 check ok');
    expect(consoleTexts.join('')).toContain('firmware update success.');
  });

  it('transfers >256 packets (128B mode) across 8-bit sequence wraparound', async () => {
    const payload = new Uint8Array(258 * 128 + 33).map((_, i) => (i * 17 + 5) & 0xff);
    const digest = md5Hex(payload);
    const { wireName } = formatYmodemFileNameWithMd5('big.bin', digest, true);

    const { transport, receiver, getCompleted } = createLoopbackPair({
      eraseDelayMs: 5,
      packetDelayMs: 0,
    });
    const sender = new YmodemSender(transport, {
      blockSize: 128,
      autoEnterConsole: false,
      handshakeTimeoutMs: 5000,
      headerAckTimeoutMs: 3000,
      packetTimeoutMs: 2000,
    });

    const promise = sender.sendFile(wireName, payload);
    setTimeout(() => receiver.startYmodemWait(), 10);

    const progress = await promise;
    await new Promise((r) => setTimeout(r, 40));

    expect(progress.stage).toBe('completed');
    expect(progress.packetsSent).toBe(259);
    const completed = getCompleted();
    expect(completed).not.toBeNull();
    expect(completed!.data).toEqual(payload);
    expect(completed!.md5Passed).toBe(true);
  });

  it('recovers automatically when receiver responds NAK on a data packet', async () => {
    const payload = new Uint8Array(2500).map((_, i) => (i * 7) & 0xff);
    const { wireName } = formatYmodemFileNameWithMd5('retry.bin', md5Hex(payload), true);

    const { transport, receiver, getCompleted } = createLoopbackPair({
      injectNakOnceAtPacket: 2,
      eraseDelayMs: 5,
      packetDelayMs: 1,
    });
    const sender = new YmodemSender(transport, {
      blockSize: 1024,
      autoEnterConsole: false,
      handshakeTimeoutMs: 5000,
    });

    const promise = sender.sendFile(wireName, payload);
    setTimeout(() => receiver.startYmodemWait(), 10);

    const progress = await promise;
    await new Promise((r) => setTimeout(r, 40));

    expect(progress.stage).toBe('completed');
    expect(progress.retries).toBeGreaterThanOrEqual(1);
    expect(getCompleted()?.data).toEqual(payload);
  });

  it('aborts with clear error when receiver rejects header with CAN', async () => {
    const payload = new Uint8Array(256).fill(0xaa);
    const { transport, receiver } = createLoopbackPair({ rejectHeader: true, eraseDelayMs: 5 });
    const sender = new YmodemSender(transport, {
      blockSize: 1024,
      autoEnterConsole: false,
      handshakeTimeoutMs: 5000,
    });

    const promise = sender.sendFile('bad.bin', payload);
    setTimeout(() => receiver.startYmodemWait(), 10);

    await expect(promise).rejects.toThrow(/CAN/);
  });

  it('supports user cancellation and sends CAN sequence to peer', async () => {
    const written: Uint8Array[] = [];
    const transport: YmodemTransport = {
      write: async (bytes) => {
        written.push(new Uint8Array(bytes));
      },
      subscribeRx: () => () => {},
    };
    const sender = new YmodemSender(transport, { handshakeTimeoutMs: 10000 });

    const promise = sender.sendFile('cancel.bin', new Uint8Array(256).fill(1));
    setTimeout(() => {
      void sender.cancel('测试取消');
    }, 20);

    const res = await promise;
    expect(res.stage).toBe('cancelled');
    expect(written.some((chunk) => chunk.includes(YMODEM_CAN))).toBe(true);
  });

  it('does not falsely trigger handshake on split single-byte C in log lines before SerialConsole menu', async () => {
    const payload = new Uint8Array(1200).map((_, i) => (i * 19) & 0xff);
    const { wireName } = formatYmodemFileNameWithMd5('split_c.bin', md5Hex(payload), true);

    const { transport, receiver, injectRxFromDevice, getCompleted } = createLoopbackPair({
      eraseDelayMs: 5,
      packetDelayMs: 1,
    });
    const sender = new YmodemSender(transport, {
      blockSize: 1024,
      autoEnterConsole: true,
      handshakeTimeoutMs: 5000,
    });

    const promise = sender.sendFile(wireName, payload);

    // 模拟 Web Serial 将日志 "[I/chg] CP=12V\r\n" 拆成包含孤立单字节 'C' 的分片
    setTimeout(() => injectRxFromDevice(enc.encode('[I/chg] ')), 5);
    setTimeout(() => injectRxFromDevice(enc.encode('C')), 10);
    setTimeout(() => injectRxFromDevice(enc.encode('P=12.0V\r\n')), 20);
    // 随后主板输出菜单
    setTimeout(() => receiver.startBootMenu(), 40);

    const progress = await promise;
    await new Promise((r) => setTimeout(r, 50));

    expect(progress.stage).toBe('completed');
    expect(getCompleted()?.data).toEqual(payload);
    expect(getCompleted()?.md5Passed).toBe(true);
  });

  it('retries sending 1 automatically when first 1 is dropped on half-duplex RS485', async () => {
    const payload = new Uint8Array(512).map((_, i) => (i * 5) & 0xff);
    const { wireName } = formatYmodemFileNameWithMd5('rs485_retry.bin', md5Hex(payload), true);

    const { transport, receiver, getCompleted } = createLoopbackPair({
      eraseDelayMs: 5,
      packetDelayMs: 1,
    });

    let droppedFirstOne = false;
    const wrappedTransport: YmodemTransport = {
      ...transport,
      write: async (bytes) => {
        // 丢弃上位机发出的第 1 次 '1'，模拟半双工 RS485 撞包
        if (!droppedFirstOne && bytes.length === 1 && bytes[0] === 0x31) {
          droppedFirstOne = true;
          return;
        }
        await transport.write(bytes);
      },
    };

    const sender = new YmodemSender(wrappedTransport, {
      blockSize: 1024,
      autoEnterConsole: true,
      handshakeTimeoutMs: 5000,
    });

    const promise = sender.sendFile(wireName, payload);
    setTimeout(() => receiver.startBootMenu(), 10);

    const progress = await promise;
    await new Promise((r) => setTimeout(r, 50));

    expect(droppedFirstOne).toBe(true);
    expect(progress.stage).toBe('completed');
    expect(getCompleted()?.data).toEqual(payload);
    expect(getCompleted()?.md5Passed).toBe(true);
  });
});

describe('SerialModbusManager raw YMODEM session integration', () => {
  it('blocks Modbus requests while raw YMODEM session is active and completes mock transfer', async () => {
    const logs: string[] = [];
    const mgr = new SerialModbusManager({
      onStateChange: () => {},
      onLog: (entry) => logs.push(entry.text),
      onPacket: () => {},
    });

    await mgr.connectMock();

    const payload = new Uint8Array(1500).map((_, i) => (i * 11) & 0xff);
    const { wireName } = formatYmodemFileNameWithMd5('mock_fw.bin', md5Hex(payload), true);

    let rxListener: ((chunk: Uint8Array) => void) | null = null;
    const release = mgr.acquireRawSession((chunk) => rxListener?.(chunk));

    // 独占期间 Modbus 读写应被明确拒绝
    await expect(mgr.readRegisters(1, 3, 0, 1)).rejects.toThrow(/YMODEM/);

    const transport: YmodemTransport = {
      write: (bytes) => mgr.sendRawBytes(bytes),
      subscribeRx: (fn) => {
        rxListener = fn;
        return () => {
          if (rxListener === fn) rxListener = null;
        };
      },
      onConsoleBytes: (bytes) => mgr.pushConsoleBytesToLog(bytes),
    };

    const sender = new YmodemSender(transport, {
      blockSize: 1024,
      autoEnterConsole: true,
      handshakeTimeoutMs: 5000,
    });

    const transferPromise = sender.sendFile(wireName, payload);
    setTimeout(() => mgr.triggerMockBootMenu(), 15);

    const progress = await transferPromise;
    release();
    await new Promise((r) => setTimeout(r, 80));

    expect(progress.stage).toBe('completed');
    expect(logs.join('')).toContain('file md5 check ok');

    // 释放 raw session 后 Modbus 恢复正常
    const readRes = await mgr.readRegisters(1, 3, 0, 1);
    expect(readRes.ok).toBe(true);

    await mgr.disconnect();
  });
});
