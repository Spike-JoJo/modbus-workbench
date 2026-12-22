import { md5Hex } from './md5';
import {
  crc16Xmodem,
  YMODEM_ACK,
  YMODEM_C,
  YMODEM_CAN,
  YMODEM_EOT,
  YMODEM_NAK,
  YMODEM_SOH,
  YMODEM_STX,
} from './ymodem';

export interface MockYmodemReceiverOptions {
  /** 最大允许固件字节数，默认对齐 GD32F425 (480 KiB) */
  maxFileSize?: number;
  /** 握手 'C' 发送周期 (ms) */
  handshakeIntervalMs?: number;
  /** 模拟擦除 Flash 延迟 (ms) */
  eraseDelayMs?: number;
  /** 模拟单包写 Flash 延迟 (ms) */
  packetDelayMs?: number;
  /** 故障注入：指定需要回一次 NAK 的数据包序号（1-based，仅生效一次） */
  injectNakOnceAtPacket?: number;
  /** 故障注入：是否在第 0 包直接回复 7 个 CAN 拒绝 */
  rejectHeader?: boolean;
}

export interface MockYmodemCompletedFile {
  fileName: string;
  fileSize: number;
  data: Uint8Array;
  md5Hex: string;
  md5Passed: boolean;
}

type ReceiverState = 'idle' | 'menu' | 'wait_header' | 'wait_data' | 'wait_eot2' | 'wait_empty';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/**
 * 模拟主板 App/aevac_core/ota/serial_update.c + ymodem.c 的接收状态机。
 * 同时用于 Vitest 端到端协议测试与上位机“模拟设备 (Mock)”模式的无硬件刷机演示。
 */
export class MockYmodemBoardReceiver {
  private readonly emitToHost: (bytes: Uint8Array) => void;
  private readonly opts: Required<
    Pick<MockYmodemReceiverOptions, 'maxFileSize' | 'handshakeIntervalMs' | 'eraseDelayMs' | 'packetDelayMs'>
  > &
    Pick<MockYmodemReceiverOptions, 'injectNakOnceAtPacket' | 'rejectHeader'>;
  private readonly onComplete?: (file: MockYmodemCompletedFile) => void;

  private state: ReceiverState = 'idle';
  private rxBuf: number[] = [];
  private handshakeTimer: ReturnType<typeof setInterval> | null = null;
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  private fileName = '';
  private fileSize = 0;
  private receivedChunks: Uint8Array[] = [];
  private receivedBytes = 0;
  private expectedSeq = 1;
  private packetCount = 0;
  private injectedNakDone = false;

  constructor(
    emitToHost: (bytes: Uint8Array) => void,
    options?: MockYmodemReceiverOptions,
    onComplete?: (file: MockYmodemCompletedFile) => void
  ) {
    this.emitToHost = emitToHost;
    this.opts = {
      maxFileSize: options?.maxFileSize ?? 0x78000, // 480 KiB
      handshakeIntervalMs: options?.handshakeIntervalMs ?? 300,
      eraseDelayMs: options?.eraseDelayMs ?? 120,
      packetDelayMs: options?.packetDelayMs ?? 4,
      injectNakOnceAtPacket: options?.injectNakOnceAtPacket,
      rejectHeader: options?.rejectHeader,
    };
    this.onComplete = onComplete;
  }

  getState(): ReceiverState {
    return this.state;
  }

  /** 模拟主板上电进入 SerialConsole() 打印菜单 */
  startBootMenu(): void {
    this.reset();
    this.state = 'menu';
    this.emitText(
      '\r\n============== serial options ==============' +
        '\r\n=  update firmware -------------------- 1  =' +
        '\r\n=  quit  ------------------------------ 2  =' +
        '\r\n============================================\r\n'
    );
  }

  /** 直接进入 YMODEM 等待 'C' 握手状态 */
  startYmodemWait(): void {
    this.reset();
    this.state = 'wait_header';
    this.emitText('\r\nwaiting for file to be sent...\r\n');
    this.schedule(() => {
      if (this.state !== 'wait_header') return;
      this.emitBytes([YMODEM_C]);
      this.handshakeTimer = setInterval(() => {
        if (this.state === 'wait_header') {
          this.emitBytes([YMODEM_C]);
        } else {
          this.stopHandshakeTimer();
        }
      }, this.opts.handshakeIntervalMs);
    }, 10);
  }

  feedFromHost(bytes: Uint8Array): void {
    if (this.state === 'idle') return;

    if (this.state === 'menu') {
      for (const b of bytes) {
        if (b === 0x0d || b === 0x0a) continue;
        if (b === 0x31) {
          // '1'
          this.startYmodemWait();
          return;
        }
        this.emitText('\r\nExiting... System is starting...\r\n');
        this.reset();
        return;
      }
      return;
    }

    for (const b of bytes) {
      this.rxBuf.push(b);
    }
    this.processRxBuffer();
  }

  reset(): void {
    this.stopHandshakeTimer();
    for (const t of this.pendingTimers) {
      clearTimeout(t);
    }
    this.pendingTimers.clear();
    this.state = 'idle';
    this.rxBuf = [];
    this.fileName = '';
    this.fileSize = 0;
    this.receivedChunks = [];
    this.receivedBytes = 0;
    this.expectedSeq = 1;
    this.packetCount = 0;
    this.injectedNakDone = false;
  }

  private stopHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearInterval(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private schedule(fn: () => void, ms: number): void {
    if (ms <= 0) {
      fn();
      return;
    }
    const t = setTimeout(() => {
      this.pendingTimers.delete(t);
      fn();
    }, ms);
    this.pendingTimers.add(t);
  }

  private emitBytes(bytes: number[]): void {
    this.emitToHost(new Uint8Array(bytes));
  }

  private emitText(text: string): void {
    this.emitToHost(utf8Encoder.encode(text));
  }

  private processRxBuffer(): void {
    while (this.rxBuf.length > 0) {
      const head = this.rxBuf[0];

      if (head === YMODEM_CAN) {
        this.rxBuf.shift();
        if (this.rxBuf[0] === YMODEM_CAN) {
          this.emitText('\r\nfirmware receive error! code=-117\r\n');
          this.reset();
          return;
        }
        continue;
      }

      if (this.state === 'wait_data' && head === YMODEM_EOT) {
        this.rxBuf.shift();
        this.state = 'wait_eot2';
        this.schedule(() => {
          if (this.state === 'wait_eot2') {
            this.emitBytes([YMODEM_NAK]);
          }
        }, this.opts.packetDelayMs);
        continue;
      }

      if (this.state === 'wait_eot2' && head === YMODEM_EOT) {
        this.rxBuf.shift();
        this.state = 'wait_empty';
        this.schedule(() => {
          if (this.state === 'wait_empty') {
            this.emitBytes([YMODEM_ACK, YMODEM_C]);
          }
        }, this.opts.packetDelayMs);
        continue;
      }

      if (head === YMODEM_SOH || head === YMODEM_STX) {
        const blockSize = head === YMODEM_STX ? 1024 : 128;
        const frameLen = 3 + blockSize + 2;
        if (this.rxBuf.length < frameLen) {
          return; // 等待剩余字节
        }
        const frame = new Uint8Array(this.rxBuf.splice(0, frameLen));
        this.handleFrame(frame, blockSize);
        continue;
      }

      // 丢弃未知前导字节
      this.rxBuf.shift();
    }
  }

  private handleFrame(frame: Uint8Array, blockSize: number): void {
    const seq = frame[1];
    const seqInv = frame[2];
    if (((seq + seqInv) & 0xff) !== 0xff) {
      this.emitBytes([YMODEM_NAK]);
      return;
    }

    const recvCrc = (frame[3 + blockSize] << 8) | frame[3 + blockSize + 1];
    const calcCrc = crc16Xmodem(frame, 3, blockSize);
    if (recvCrc !== calcCrc) {
      this.emitBytes([YMODEM_NAK]);
      return;
    }

    const payload = frame.subarray(3, 3 + blockSize);

    if (this.state === 'wait_header') {
      if (seq !== 0) {
        this.emitBytes([YMODEM_NAK]);
        return;
      }
      this.stopHandshakeTimer();

      const zeroIdx = payload.indexOf(0);
      const nameStr = utf8Decoder.decode(payload.subarray(0, zeroIdx >= 0 ? zeroIdx : payload.length));
      let sizeStr = '';
      if (zeroIdx >= 0) {
        const rest = payload.subarray(zeroIdx + 1);
        const endIdx = rest.findIndex((v) => v === 0 || v === 0x20);
        sizeStr = utf8Decoder.decode(rest.subarray(0, endIdx >= 0 ? endIdx : rest.length));
      }
      const parsedSize = Number.parseInt(sizeStr, 10);

      if (this.opts.rejectHeader || !Number.isFinite(parsedSize) || parsedSize <= 0 || parsedSize > this.opts.maxFileSize) {
        this.emitBytes([YMODEM_CAN, YMODEM_CAN, YMODEM_CAN, YMODEM_CAN, YMODEM_CAN, YMODEM_CAN, YMODEM_CAN]);
        this.emitText('\r\nfirmware receive error! code=-117\r\n');
        this.reset();
        return;
      }

      this.fileName = nameStr;
      this.fileSize = parsedSize;
      this.receivedChunks = [];
      this.receivedBytes = 0;
      this.expectedSeq = 1;
      this.packetCount = 0;

      // 模拟外部 SPI Flash 擦除耗时后返回 ACK + 'C'
      this.schedule(() => {
        if (this.state !== 'wait_header') return;
        this.state = 'wait_data';
        this.emitBytes([YMODEM_ACK]);
        this.schedule(() => {
          if (this.state === 'wait_data') {
            this.emitBytes([YMODEM_C]);
          }
        }, 5);
      }, this.opts.eraseDelayMs);
      return;
    }

    if (this.state === 'wait_data') {
      if (seq !== (this.expectedSeq & 0xff)) {
        this.emitBytes([YMODEM_NAK]);
        return;
      }

      const nextPacketNum = this.packetCount + 1;
      if (
        this.opts.injectNakOnceAtPacket !== undefined &&
        nextPacketNum === this.opts.injectNakOnceAtPacket &&
        !this.injectedNakDone
      ) {
        this.injectedNakDone = true;
        this.schedule(() => {
          if (this.state === 'wait_data') {
            this.emitBytes([YMODEM_NAK]);
          }
        }, this.opts.packetDelayMs);
        return;
      }

      const take = Math.min(blockSize, Math.max(0, this.fileSize - this.receivedBytes));
      if (take > 0) {
        this.receivedChunks.push(new Uint8Array(payload.subarray(0, take)));
        this.receivedBytes += take;
      }
      this.expectedSeq = (this.expectedSeq + 1) & 0xff;
      this.packetCount = nextPacketNum;

      this.schedule(() => {
        if (this.state === 'wait_data') {
          this.emitBytes([YMODEM_ACK]);
        }
      }, this.opts.packetDelayMs);
      return;
    }

    if (this.state === 'wait_empty') {
      if (seq !== 0 || payload[0] !== 0) {
        this.emitBytes([YMODEM_NAK]);
        return;
      }
      // 合并数据并执行与主板一致的 MD5 前 8 位大写校验
      const fullData = new Uint8Array(this.receivedBytes);
      let pos = 0;
      for (const c of this.receivedChunks) {
        fullData.set(c, pos);
        pos += c.length;
      }
      const computedMd5 = md5Hex(fullData);
      const md5Prefix8 = computedMd5.slice(0, 8);
      const md5Passed = this.receivedBytes === this.fileSize && this.fileName.includes(md5Prefix8);

      const result: MockYmodemCompletedFile = {
        fileName: this.fileName,
        fileSize: this.fileSize,
        data: fullData,
        md5Hex: computedMd5,
        md5Passed,
      };

      this.emitBytes([YMODEM_ACK]);
      this.schedule(() => {
        if (md5Passed) {
          this.emitText('\r\nfile md5 check ok\r\nfirmware update success.\r\n');
        } else {
          this.emitText('\r\nfile md5 check error\r\n');
        }
        this.emitText('\r\nthe mcu will be reset...\r\n');
        this.onComplete?.(result);
        this.reset();
      }, 20);
    }
  }
}
