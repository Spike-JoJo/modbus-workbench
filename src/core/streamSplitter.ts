import type { PendingModbusRequest } from '../types/serial';
import { verifyCrc16 } from './modbusRtu';

export interface StreamSplitterCallbacks {
  onModbusFrame: (frame: Uint8Array, request: PendingModbusRequest) => void;
  onLogChunk: (bytes: Uint8Array, source: 'device' | 'parse_fail') => void;
}

/**
 * 串口混合字节流分流器：
 * 1. 当存在挂起的 Modbus 请求时，在接收缓冲区内滑动扫描匹配 [slave, func/exception, ...] + CRC-16；
 * 2. 匹配到的合法帧之前的杂散字节自动归入日志输出；
 * 3. 无挂起请求或等待超时仍未解析出合法 Modbus 帧的残留字节，全部输出到日志页面，绝不静默丢弃。
 */
export class MixedStreamSplitter {
  private buffer: Uint8Array = new Uint8Array(0);
  private pending: PendingModbusRequest | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private frameGapMs = 40;
  private readonly callbacks: StreamSplitterCallbacks;

  constructor(callbacks: StreamSplitterCallbacks, frameGapMs = 40) {
    this.callbacks = callbacks;
    this.frameGapMs = frameGapMs;
  }

  setFrameGapMs(ms: number): void {
    this.frameGapMs = Math.max(10, ms);
  }

  setPendingRequest(req: PendingModbusRequest | null): void {
    if (this.pending && !req && this.buffer.length > 0) {
      // 上一个请求被清空（如超时）时，将未解析成功的字节全部刷到日志
      this.flushAllAsLog('parse_fail');
    }
    this.pending = req;
    if (this.pending && this.buffer.length > 0) {
      this.processBuffer();
    }
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;

    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;

    this.processBuffer();
  }

  flushPendingTimeout(): void {
    this.pending = null;
    if (this.buffer.length > 0) {
      this.flushAllAsLog('parse_fail');
    }
  }

  reset(): void {
    this.clearIdleTimer();
    this.pending = null;
    this.buffer = new Uint8Array(0);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleFlush(): void {
    this.clearIdleTimer();
    if (this.buffer.length === 0 || this.pending !== null) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.pending && this.buffer.length > 0) {
        this.flushAllAsLog('device');
      }
    }, this.frameGapMs);
  }

  private flushAllAsLog(source: 'device' | 'parse_fail'): void {
    this.clearIdleTimer();
    if (this.buffer.length === 0) return;
    const out = this.buffer;
    this.buffer = new Uint8Array(0);
    this.emitLogLines(out, source, true);
  }

  private emitLogLines(bytes: Uint8Array, source: 'device' | 'parse_fail', flushRemainder: boolean): Uint8Array {
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0x0a) {
        // 包含 \n 的完整行
        const lineBytes = bytes.slice(start, i + 1);
        this.callbacks.onLogChunk(lineBytes, source);
        start = i + 1;
      }
    }
    const remainder = bytes.slice(start);
    if (flushRemainder && remainder.length > 0) {
      this.callbacks.onLogChunk(remainder, source);
      return new Uint8Array(0);
    }
    return remainder;
  }

  private slaveMatches(candidate: number, expected: number): boolean {
    if (expected === 0xff) return candidate >= 1 && candidate <= 255;
    return candidate === expected;
  }

  private expectedFrameLength(buf: Uint8Array, offset: number, req: PendingModbusRequest): number | null {
    const remain = buf.length - offset;
    if (remain < 2) return null; // 需要更多字节

    const funcByte = buf[offset + 1];
    if (funcByte === ((req.func | 0x80) & 0xff)) {
      return 5; // 异常帧固定 5 字节
    }
    if (funcByte !== req.func) {
      return -1; // 不匹配
    }

    if (req.func === 0x03 || req.func === 0x04) {
      if (remain < 3) return null;
      const byteCount = buf[offset + 2];
      if (byteCount !== req.quantity * 2) return -1;
      return 5 + byteCount;
    }

    if (req.func === 0x01 || req.func === 0x02) {
      if (remain < 3) return null;
      const byteCount = buf[offset + 2];
      const expectedBytes = Math.ceil(req.quantity / 8);
      if (byteCount !== expectedBytes) return -1;
      return 5 + byteCount;
    }

    if (req.func === 0x05 || req.func === 0x06 || req.func === 0x0f || req.func === 0x10) {
      return 8;
    }

    return -1;
  }

  private processBuffer(): void {
    this.clearIdleTimer();

    if (!this.pending) {
      // 无挂起 Modbus 请求，所有数据直接按行作为设备日志输出
      this.buffer = this.emitLogLines(this.buffer, 'device', false);
      if (this.buffer.length > 0) {
        this.scheduleIdleFlush();
      }
      return;
    }

    const req = this.pending;
    let firstPotentialOffset = -1;

    for (let i = 0; i < this.buffer.length; i++) {
      if (!this.slaveMatches(this.buffer[i], req.slave)) {
        continue;
      }

      const expectedLen = this.expectedFrameLength(this.buffer, i, req);
      if (expectedLen === -1) {
        continue;
      }

      if (expectedLen === null || this.buffer.length - i < expectedLen) {
        // 可能是半包，先记录最早的候选偏移
        if (firstPotentialOffset === -1) {
          firstPotentialOffset = i;
        }
        continue;
      }

      const candidate = this.buffer.slice(i, i + expectedLen);
      if (verifyCrc16(candidate)) {
        // 找到合法的 Modbus 响应帧！
        if (i > 0) {
          const prefix = this.buffer.slice(0, i);
          this.emitLogLines(prefix, 'device', true);
        }
        const rest = this.buffer.slice(i + expectedLen);
        this.buffer = rest;
        this.pending = null;
        this.callbacks.onModbusFrame(candidate, req);

        // 响应之后的剩余字节立即按普通日志流处理
        if (this.buffer.length > 0) {
          this.processBuffer();
        }
        return;
      }
    }

    // 扫描完仍未得到完整合法帧：
    // 如果存在潜在半包起始点，把它之前的确定非帧字节提前刷出到日志，保留半包继续等下一段数据
    if (firstPotentialOffset > 0) {
      const prefix = this.buffer.slice(0, firstPotentialOffset);
      this.emitLogLines(prefix, 'device', true);
      this.buffer = this.buffer.slice(firstPotentialOffset);
    } else if (firstPotentialOffset === -1 && this.buffer.length > 256) {
      // 缓冲区过大且完全没有候选帧头，刷出旧日志避免内存堆积
      const cut = this.buffer.length - 4;
      const prefix = this.buffer.slice(0, cut);
      this.emitLogLines(prefix, 'device', true);
      this.buffer = this.buffer.slice(cut);
    }
  }
}
