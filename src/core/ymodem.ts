import {
  DEFAULT_YMODEM_OPTIONS,
  type YmodemBlockSize,
  type YmodemEventEntry,
  type YmodemOptions,
  type YmodemProgress,
  type YmodemStage,
} from '../types/ymodem';
import { stripAnsi } from './ansiParser';

/* 标准 YMODEM 控制字符（对齐固件 App/aevac_core/ota/ymodem/ymodem.h） */
export const YMODEM_SOH = 0x01; // 128 字节包头
export const YMODEM_STX = 0x02; // 1024 字节包头
export const YMODEM_EOT = 0x04; // 文件发送结束
export const YMODEM_ACK = 0x06; // 确认
export const YMODEM_NAK = 0x15; // 否认 / 请求重发
export const YMODEM_CAN = 0x18; // 取消传输
export const YMODEM_C = 0x43; // 'C' CRC16 模式握手
export const YMODEM_EOF = 0x1a; // Ctrl-Z 数据尾包填充字节

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/**
 * CRC-16/XMODEM (CCITT): 多项式 0x1021，初值 0x0000，大端序附加于帧尾。
 * 与固件 ymodem.c 中的 CRC16() 算法保持完全一致。
 */
export function crc16Xmodem(data: Uint8Array, offset = 0, length = data.length - offset): number {
  let crc = 0x0000;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    crc ^= data[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

/** 构造单帧 YMODEM 数据包：[SOH|STX][seq][~seq][payload(128|1024)][crcHi][crcLo] */
export function buildYmodemPacket(
  seq: number,
  payload: Uint8Array,
  use1K: boolean,
  padByte: number
): Uint8Array {
  const blockSize = use1K ? 1024 : 128;
  if (payload.length > blockSize) {
    throw new Error(`YMODEM 帧载荷超长: ${payload.length} > ${blockSize}`);
  }
  const frame = new Uint8Array(3 + blockSize + 2);
  const seqByte = seq & 0xff;
  frame[0] = use1K ? YMODEM_STX : YMODEM_SOH;
  frame[1] = seqByte;
  frame[2] = (~seqByte) & 0xff;
  frame.fill(padByte & 0xff, 3, 3 + blockSize);
  frame.set(payload, 3);

  const crc = crc16Xmodem(frame, 3, blockSize);
  frame[3 + blockSize] = (crc >>> 8) & 0xff;
  frame[3 + blockSize + 1] = crc & 0xff;
  return frame;
}

/** 构造第 0 包（文件信息头）：`<filename>\0<decimalSize>\0`，其余填 0x00 */
export function buildYmodemHeaderPacket(fileName: string, fileSize: number): Uint8Array {
  if (!fileName || fileName.length === 0) {
    throw new Error('YMODEM 文件名不能为空');
  }
  if (!Number.isInteger(fileSize) || fileSize < 0) {
    throw new Error(`非法的 YMODEM 文件大小: ${fileSize}`);
  }
  const nameBytes = utf8Encoder.encode(fileName);
  const sizeBytes = utf8Encoder.encode(String(fileSize));
  const metaLen = nameBytes.length + 1 + sizeBytes.length + 1;
  if (metaLen > 1024) {
    throw new Error(`YMODEM 文件头元数据超过 1024 字节 (${metaLen}B)`);
  }
  const payload = new Uint8Array(metaLen);
  payload.set(nameBytes, 0);
  payload[nameBytes.length] = 0x00;
  payload.set(sizeBytes, nameBytes.length + 1);
  payload[metaLen - 1] = 0x00;

  return buildYmodemPacket(0, payload, metaLen > 128, 0x00);
}

/** 构造批传输结束空包：128 字节全 0x00（总长 133 字节） */
export function buildYmodemEmptyHeaderPacket(): Uint8Array {
  return buildYmodemPacket(0, new Uint8Array(0), false, 0x00);
}

/**
 * 将文件内容拆分为 YMODEM 数据帧序列（seq 从 1 起，每 256 包绕回 0x00）。
 * 在 1024B 模式下，若最后一包剩余字节 <= 128B，自动降级为 128B SOH 帧以减少冗余传输。
 */
export function buildYmodemDataPackets(data: Uint8Array, blockSize: YmodemBlockSize): Uint8Array[] {
  const packets: Uint8Array[] = [];
  let offset = 0;
  let seq = 1;

  while (offset < data.length) {
    const remain = data.length - offset;
    const use1K = blockSize === 1024 && remain > 128;
    const chunkLen = Math.min(remain, use1K ? 1024 : 128);
    const slice = data.subarray(offset, offset + chunkLen);
    packets.push(buildYmodemPacket(seq, slice, use1K, YMODEM_EOF));
    offset += chunkLen;
    seq = (seq + 1) & 0xff;
  }

  return packets;
}

export interface YmodemTransport {
  write(bytes: Uint8Array): Promise<void>;
  subscribeRx(listener: (chunk: Uint8Array) => void): () => void;
  onConsoleBytes?: (bytes: Uint8Array) => void;
}

export interface YmodemSenderCallbacks {
  onProgress?: (progress: YmodemProgress) => void;
  onEvent?: (event: YmodemEventEntry) => void;
}

interface ByteWaiter {
  resolve: (byte: number) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export const CONSOLE_MENU_REGEX = /serial\s+options|update\s+firmware|quit\s*-+\s*2/i;
export const CONSOLE_MENU_END_REGEX = /quit\s*-+\s*2[\s\S]*?(?:={4,}|[\r\n])/i;
export const CONSOLE_WAITING_PROMPT_REGEX = /waiting\s+for\s+file\s+to\s+be\s+sent/i;
export const CONSOLE_EXITED_REGEX = /operation\s+timed\s+out|exiting\.\.\.\s*system\s+is\s+starting/i;

const STANDALONE_C_DEBOUNCE_MS = 120;
const MENU_SEND_AFTER_END_MS = 45;
const MENU_SEND_PARTIAL_DEBOUNCE_MS = 120;
const MENU_RETRY_INTERVAL_MS = 400;
const MENU_MAX_SEND_ATTEMPTS = 6;

export class YmodemCancelledError extends Error {
  constructor(message = '用户取消了 YMODEM 传输') {
    super(message);
    this.name = 'YmodemCancelledError';
  }
}

export class YmodemSender {
  private readonly transport: YmodemTransport;
  private readonly callbacks: YmodemSenderCallbacks;
  private readonly options: YmodemOptions;

  private rxQueue: number[] = [];
  private waiter: ByteWaiter | null = null;
  private unsubscribe: (() => void) | null = null;

  private running = false;
  private cancelled = false;
  private eventSeq = 1;

  private stage: YmodemStage = 'idle';
  private consoleTextTail = '';
  private consolePromptSeen = false;
  private consoleEntered = false;
  private pendingCBytes: number[] = [];
  private pendingCTimer: ReturnType<typeof setTimeout> | null = null;
  private menuSendTimer: ReturnType<typeof setTimeout> | null = null;
  private menuRetryTimer: ReturnType<typeof setInterval> | null = null;
  private menuSendAttempts = 0;
  private fileName = '';
  private fileSize = 0;
  private bytesSent = 0;
  private packetsSent = 0;
  private totalPackets = 0;
  private retries = 0;
  private startedAt: number | null = null;

  constructor(
    transport: YmodemTransport,
    options?: Partial<YmodemOptions>,
    callbacks?: YmodemSenderCallbacks
  ) {
    this.transport = transport;
    this.options = { ...DEFAULT_YMODEM_OPTIONS, ...options };
    this.callbacks = callbacks ?? {};
  }

  isRunning(): boolean {
    return this.running;
  }

  async sendFile(fileName: string, data: Uint8Array): Promise<YmodemProgress> {
    if (this.running) {
      throw new Error('已有正在进行的 YMODEM 传输任务');
    }
    if (!fileName.trim()) {
      throw new Error('传输文件名不能为空');
    }
    if (data.length === 0) {
      throw new Error('待下发文件为空（0 字节），主板要求文件大小必须大于 0');
    }

    const headerPacket = buildYmodemHeaderPacket(fileName, data.length);
    const dataPackets = buildYmodemDataPackets(data, this.options.blockSize);
    const emptyPacket = buildYmodemEmptyHeaderPacket();

    this.running = true;
    this.cancelled = false;
    this.rxQueue = [];
    this.consoleTextTail = '';
    this.consolePromptSeen = false;
    this.consoleEntered = false;
    this.clearPreTransferTimers();
    this.pendingCBytes = [];
    this.menuSendAttempts = 0;
    this.fileName = fileName;
    this.fileSize = data.length;
    this.bytesSent = 0;
    this.packetsSent = 0;
    this.totalPackets = dataPackets.length;
    this.retries = 0;
    this.startedAt = Date.now();

    this.unsubscribe = this.transport.subscribeRx((chunk) => this.handleIncomingChunk(chunk));

    try {
      this.emitEvent(
        'info',
        `准备通过 YMODEM-${this.options.blockSize === 1024 ? '1K' : '128'} 下发 ${fileName}（${data.length} 字节，共 ${dataPackets.length} 包）`
      );

      // 阶段 1/2：等待主板菜单自动选 '1' 或直接等待接收端初始 'C'
      if (this.options.autoEnterConsole) {
        this.updateProgress('waiting_console', '等待主板升级菜单（自动发送 1）或 YMODEM 握手字符 C...');
      } else {
        this.updateProgress('waiting_handshake', '等待接收端发送 YMODEM 握手字符 C (0x43)...');
      }

      await this.waitForInitialC();
      this.clearPreTransferTimers();
      this.pendingCBytes = [];

      // 阶段 3：发送第 0 包（文件名 + 大小）并等待 ACK + 'C'
      this.updateProgress('sending_header', '已发送文件头 (Packet 0)，等待主板擦除 Flash 并应答 ACK + C...');
      await this.sendHeaderAndWaitAckC(headerPacket);

      // 阶段 4：逐包发送文件数据
      this.updateProgress('sending_data', `开始传输文件数据 (0 / ${dataPackets.length})...`);
      let sentBytes = 0;
      for (let i = 0; i < dataPackets.length; i++) {
        this.ensureNotCancelled();
        const pkt = dataPackets[i];
        const payloadCap = pkt[0] === YMODEM_STX ? 1024 : 128;
        const rawChunkBytes = Math.min(payloadCap, data.length - sentBytes);

        await this.sendDataPacketWithRetry(pkt, i + 1, dataPackets.length);

        sentBytes += rawChunkBytes;
        this.bytesSent = sentBytes;
        this.packetsSent = i + 1;
        this.updateProgress(
          'sending_data',
          `正在传输第 ${this.packetsSent} / ${this.totalPackets} 包 (${this.bytesSent} / ${this.fileSize} B)`
        );
      }

      // 阶段 5：双 EOT 结束握手（对齐 ymodem.c: EOT -> NAK -> EOT -> ACK + 'C'）
      this.updateProgress('sending_eot', '数据发送完成，执行 EOT 结束握手并等待主板校验...');
      await this.performEotHandshake();

      // 阶段 6：发送全零空包结束会话
      this.updateProgress('sending_empty', '发送 YMODEM 结束空包，等待最终 ACK...');
      await this.sendEmptyPacket(emptyPacket);

      this.emitEvent('success', `YMODEM 文件下发完成：${fileName} (${data.length} 字节)`);
      return this.updateProgress('completed', '文件下发完成！请查看串口回显确认主板 MD5 校验与重启结果。');
    } catch (err) {
      if (err instanceof YmodemCancelledError || this.cancelled) {
        this.emitEvent('warn', err instanceof Error ? err.message : '传输已取消');
        return this.updateProgress('cancelled', '传输已取消', err instanceof Error ? err.message : undefined);
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.emitEvent('error', `传输失败：${msg}`);
      // 尽量通知对端取消，避免对端卡死在收包超时
      try {
        await this.sendCanSequence();
      } catch {
        // ignore write errors during cleanup
      }
      this.updateProgress('error', `传输失败：${msg}`, msg);
      throw err;
    } finally {
      this.cleanup();
    }
  }

  async cancel(reason = '用户手动取消了 YMODEM 传输'): Promise<void> {
    if (!this.running || this.cancelled) return;
    this.cancelled = true;
    const cancelErr = new YmodemCancelledError(reason);
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.reject(cancelErr);
    }
    try {
      await this.sendCanSequence();
    } catch {
      // ignore write failure on disconnect/cancel
    }
  }

  private async sendCanSequence(): Promise<void> {
    const cans = new Uint8Array([YMODEM_CAN, YMODEM_CAN, YMODEM_CAN, YMODEM_CAN, YMODEM_CAN]);
    await this.transport.write(cans);
  }

  private ensureNotCancelled(): void {
    if (this.cancelled) {
      throw new YmodemCancelledError();
    }
  }

  private handleIncomingChunk(chunk: Uint8Array): void {
    if (!this.running || chunk.length === 0) return;

    // 在进入正式数据包传输前的控制台/握手阶段，解析文本菜单并避免把普通日志中的字母 'C' 误当握手字节
    if (this.stage === 'waiting_console' || this.stage === 'waiting_handshake') {
      this.handlePreTransferChunk(chunk);
      return;
    }

    for (let i = 0; i < chunk.length; i++) {
      this.pushRxByte(chunk[i]);
    }
  }

  private clearPreTransferTimers(): void {
    if (this.pendingCTimer !== null) {
      clearTimeout(this.pendingCTimer);
      this.pendingCTimer = null;
    }
    if (this.menuSendTimer !== null) {
      clearTimeout(this.menuSendTimer);
      this.menuSendTimer = null;
    }
    if (this.menuRetryTimer !== null) {
      clearInterval(this.menuRetryTimer);
      this.menuRetryTimer = null;
    }
  }

  private scheduleMenuEnterSend(delayMs: number): void {
    if (this.consolePromptSeen || this.consoleEntered || !this.running) return;
    if (this.menuSendTimer !== null) {
      clearTimeout(this.menuSendTimer);
      this.menuSendTimer = null;
    }
    this.menuSendTimer = setTimeout(() => {
      this.menuSendTimer = null;
      this.triggerMenuEnterOne();
    }, delayMs);
  }

  private triggerMenuEnterOne(): void {
    if (
      !this.running ||
      this.cancelled ||
      this.consolePromptSeen ||
      (this.stage !== 'waiting_console' && this.stage !== 'waiting_handshake')
    ) {
      return;
    }

    this.consoleEntered = true;
    this.menuSendAttempts = 1;
    this.emitEvent('tx', "检测到主板 SerialConsole 菜单，自动发送 '1' 进入 YMODEM 升级");
    this.updateProgress('waiting_handshake', "已自动发送 '1'，等待主板发送握手字符 C (0x43)...");
    void this.transport.write(new Uint8Array([0x31])).catch((err) => {
      this.emitEvent('warn', `自动发送 '1' 失败：${err instanceof Error ? err.message : String(err)}`);
    });

    // 半双工 RS485 保护：若首次 '1' 被总线翻转吞掉，每 400ms 补发一次，直到收到 waiting 提示或 'C'
    if (this.menuRetryTimer !== null) {
      clearInterval(this.menuRetryTimer);
    }
    this.menuRetryTimer = setInterval(() => {
      if (
        !this.running ||
        this.cancelled ||
        this.consolePromptSeen ||
        this.stage !== 'waiting_handshake' ||
        this.menuSendAttempts >= MENU_MAX_SEND_ATTEMPTS
      ) {
        if (this.menuRetryTimer !== null) {
          clearInterval(this.menuRetryTimer);
          this.menuRetryTimer = null;
        }
        return;
      }
      this.menuSendAttempts++;
      this.emitEvent(
        'tx',
        `主板尚未回应，自动补发 '1' (第 ${this.menuSendAttempts}/${MENU_MAX_SEND_ATTEMPTS} 次)`
      );
      void this.transport.write(new Uint8Array([0x31])).catch((err) => {
        this.emitEvent('warn', `补发 '1' 失败：${err instanceof Error ? err.message : String(err)}`);
      });
    }, MENU_RETRY_INTERVAL_MS);
  }

  private handlePreTransferChunk(chunk: Uint8Array): void {
    // 情况 1：纯控制字节块（全是 'C' 或 CAN）
    let allHandshakeCtrl = true;
    let hasCan = false;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === YMODEM_CAN) {
        hasCan = true;
      } else if (chunk[i] !== YMODEM_C) {
        allHandshakeCtrl = false;
        break;
      }
    }

    if (allHandshakeCtrl) {
      // 若包含 CAN，或已进入等待 'C' 阶段（未开启自动菜单 / 已看到 waiting 提示 / 已发送过 '1'），直接送入协议队列
      if (hasCan || !this.options.autoEnterConsole || this.consolePromptSeen || this.consoleEntered) {
        this.clearPreTransferTimers();
        if (this.pendingCBytes.length > 0) {
          const prev = this.pendingCBytes;
          this.pendingCBytes = [];
          for (const b of prev) this.pushRxByte(b);
        }
        for (let i = 0; i < chunk.length; i++) {
          this.pushRxByte(chunk[i]);
        }
        return;
      }

      // 仍在 waiting_console 且尚未检测到菜单时：对孤立 'C' 做 120ms 防抖，
      // 防止 Web Serial 将日志里的字母 'C'（如 "CP=12V"）拆成单字节块误触发握手而吞掉后续菜单
      for (let i = 0; i < chunk.length; i++) {
        this.pendingCBytes.push(chunk[i]);
      }
      if (this.pendingCTimer !== null) {
        clearTimeout(this.pendingCTimer);
      }
      this.pendingCTimer = setTimeout(() => {
        this.pendingCTimer = null;
        if (!this.running || this.cancelled) return;
        if (this.stage !== 'waiting_console' && this.stage !== 'waiting_handshake') return;
        const buffered = this.pendingCBytes;
        this.pendingCBytes = [];
        for (const b of buffered) {
          this.pushRxByte(b);
        }
      }, STANDALONE_C_DEBOUNCE_MS);
      return;
    }

    // 情况 2：收到非纯控制字节 —— 若此前有防抖暂存的 'C'，说明它是日志文本的一部分，合并还原为文本流
    let effectiveChunk = chunk;
    if (this.pendingCBytes.length > 0) {
      if (this.pendingCTimer !== null) {
        clearTimeout(this.pendingCTimer);
        this.pendingCTimer = null;
      }
      const merged = new Uint8Array(this.pendingCBytes.length + chunk.length);
      merged.set(this.pendingCBytes, 0);
      merged.set(chunk, this.pendingCBytes.length);
      this.pendingCBytes = [];
      effectiveChunk = merged;
    }

    // 检查末尾是否粘着握手字符 'C'（例如 "...waiting for file to be sent...\r\nC"）
    let trailingC = 0;
    let end = effectiveChunk.length;
    while (end > 0 && effectiveChunk[end - 1] === YMODEM_C) {
      trailingC++;
      end--;
    }
    const prevByte = end > 0 ? effectiveChunk[end - 1] : 0;
    const rawTextCandidate = effectiveChunk.subarray(0, end);
    const decodedCandidate = stripAnsi(utf8Decoder.decode(rawTextCandidate)).replace(/\0/g, '');
    const candidateTail = (this.consoleTextTail + decodedCandidate).slice(-1024);
    const promptMatchedInChunk = CONSOLE_WAITING_PROMPT_REGEX.test(candidateTail);
    const splitTrailingC =
      trailingC > 0 &&
      (this.consolePromptSeen ||
        promptMatchedInChunk ||
        ((this.consoleEntered || !this.options.autoEnterConsole) &&
          (prevByte === 0x0a || prevByte === 0x0d)));

    const textBytes = splitTrailingC ? rawTextCandidate : effectiveChunk;
    if (textBytes.length > 0) {
      this.transport.onConsoleBytes?.(textBytes);
      const decoded = stripAnsi(utf8Decoder.decode(textBytes)).replace(/\0/g, '');
      this.consoleTextTail = (this.consoleTextTail + decoded).slice(-1024);

      if (CONSOLE_WAITING_PROMPT_REGEX.test(this.consoleTextTail)) {
        this.consolePromptSeen = true;
        this.clearPreTransferTimers();
        if (this.stage === 'waiting_console' || this.stage === 'waiting_handshake') {
          this.updateProgress('waiting_handshake', '主板已进入等待接收状态，等待握手字符 C...');
        }
      } else if (CONSOLE_EXITED_REGEX.test(decoded)) {
        // 本轮菜单超时或已退出，重置状态以便下次主板复位时还能再次自动捕获菜单
        this.clearPreTransferTimers();
        this.consoleEntered = false;
        this.menuSendAttempts = 0;
        this.consoleTextTail = '';
        if (this.options.autoEnterConsole && this.stage === 'waiting_handshake') {
          this.emitEvent('warn', '检测到主板菜单已超时/退出，继续等待下一次复位菜单或 C...');
          this.updateProgress('waiting_console', '主板已退出升级菜单，请复位主板（将自动发送 1）...');
        }
      } else if (this.options.autoEnterConsole && !this.consolePromptSeen && !this.consoleEntered) {
        if (CONSOLE_MENU_END_REGEX.test(this.consoleTextTail)) {
          // 已收到菜单结尾，等待 45ms 让主板释放半双工 RS485 发送线后立刻发送 '1'
          this.scheduleMenuEnterSend(MENU_SEND_AFTER_END_MS);
        } else if (CONSOLE_MENU_REGEX.test(this.consoleTextTail)) {
          // 收到菜单前半段（serial options / update firmware），若后续未凑齐结尾则在 120ms 后自动发送 '1'
          if (this.menuSendTimer === null) {
            this.scheduleMenuEnterSend(MENU_SEND_PARTIAL_DEBOUNCE_MS);
          }
        }
      }
    }

    if (splitTrailingC) {
      this.clearPreTransferTimers();
      for (let i = 0; i < trailingC; i++) {
        this.pushRxByte(YMODEM_C);
      }
    }
  }

  private pushRxByte(byte: number): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve(byte);
    } else {
      this.rxQueue.push(byte);
    }
  }

  private readByte(timeoutMs: number): Promise<number> {
    this.ensureNotCancelled();
    if (this.rxQueue.length > 0) {
      return Promise.resolve(this.rxQueue.shift()!);
    }
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter && this.waiter.timer === timer) {
          this.waiter = null;
        }
        reject(new Error(`等待接收端响应超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
    });
  }

  private async waitForInitialC(): Promise<void> {
    const deadline = Date.now() + this.options.handshakeTimeoutMs;
    let canCount = 0;

    while (true) {
      this.ensureNotCancelled();
      const remain = deadline - Date.now();
      if (remain <= 0) {
        throw new Error(`等待接收端握手字符 'C' 超时 (${Math.round(this.options.handshakeTimeoutMs / 1000)}s)`);
      }

      const b = await this.readByte(remain);
      if (b === YMODEM_C) {
        this.emitEvent('rx', "收到握手字符 'C' (0x43)，开始发送文件头 (Packet 0)");
        return;
      }
      if (b === YMODEM_CAN) {
        canCount++;
        if (canCount >= 2) {
          throw new Error('接收端在握手阶段取消了传输 (CAN)');
        }
      } else {
        canCount = 0;
      }
    }
  }

  private async sendHeaderAndWaitAckC(headerPacket: Uint8Array): Promise<void> {
    for (let attempt = 0; attempt <= this.options.maxRetries; attempt++) {
      this.ensureNotCancelled();
      // 清空可能积压的多余 'C'，再发送第 0 包
      this.rxQueue = [];

      if (attempt > 0) {
        this.retries++;
        this.emitEvent('warn', `重传文件头 Packet 0 (第 ${attempt}/${this.options.maxRetries} 次)`);
      } else {
        this.emitEvent('tx', `发送文件头 Packet 0 (${headerPacket.length}B)：${this.fileName}, ${this.fileSize}B`);
      }
      await this.transport.write(headerPacket);

      const deadline = Date.now() + this.options.headerAckTimeoutMs;
      let gotAck = false;
      let canCount = 0;
      let shouldRetry = false;

      while (true) {
        this.ensureNotCancelled();
        const remain = deadline - Date.now();
        if (remain <= 0) {
          this.emitEvent('warn', `等待文件头应答超时 (${Math.round(this.options.headerAckTimeoutMs / 1000)}s)`);
          shouldRetry = true;
          break;
        }

        let b: number;
        try {
          b = await this.readByte(remain);
        } catch {
          shouldRetry = true;
          break;
        }

        if (b === YMODEM_CAN) {
          canCount++;
          if (canCount >= 2) {
            throw new Error('接收端拒绝文件头 (CAN)：请检查文件大小是否超限或外部 Flash 初始化状态');
          }
          continue;
        }
        canCount = 0;

        if (!gotAck) {
          if (b === YMODEM_ACK) {
            gotAck = true;
            this.emitEvent('rx', "文件头已确认 (ACK)，等待接收端发送 'C' 启动数据传输...");
          } else if (b === YMODEM_NAK) {
            this.emitEvent('warn', '文件头收到 NAK，准备重发');
            shouldRetry = true;
            break;
          } else if (b === YMODEM_C) {
            // 可能是接收端在收到 Packet 0 前周期发出的迟到 'C'，继续等待 ACK
            continue;
          }
        } else {
          if (b === YMODEM_C) {
            this.emitEvent('rx', "收到 'C' (0x43)，开始发送数据包");
            return;
          }
          if (b === YMODEM_ACK) {
            // 忽略重复 ACK
            continue;
          }
          if (b === YMODEM_NAK) {
            shouldRetry = true;
            break;
          }
        }
      }

      if (!shouldRetry) {
        return;
      }
    }

    throw new Error(`文件头 Packet 0 超过最大重试次数 (${this.options.maxRetries})`);
  }

  private async sendDataPacketWithRetry(
    packet: Uint8Array,
    packetIndex: number,
    totalPackets: number
  ): Promise<void> {
    for (let attempt = 0; attempt <= this.options.maxRetries; attempt++) {
      this.ensureNotCancelled();
      if (attempt > 0) {
        this.retries++;
        this.emitEvent(
          'warn',
          `重传数据包 #${packetIndex}/${totalPackets} (seq=0x${packet[1].toString(16).padStart(2, '0')}, 第 ${attempt}/${this.options.maxRetries} 次)`
        );
      }

      await this.transport.write(packet);

      const deadline = Date.now() + this.options.packetTimeoutMs;
      let canCount = 0;
      let shouldRetry = false;

      while (true) {
        this.ensureNotCancelled();
        const remain = deadline - Date.now();
        if (remain <= 0) {
          this.emitEvent('warn', `数据包 #${packetIndex} 应答超时 (${this.options.packetTimeoutMs}ms)`);
          shouldRetry = true;
          break;
        }

        let b: number;
        try {
          b = await this.readByte(remain);
        } catch {
          shouldRetry = true;
          break;
        }

        if (b === YMODEM_ACK) {
          return;
        }
        if (b === YMODEM_NAK) {
          this.emitEvent('warn', `数据包 #${packetIndex} 收到 NAK`);
          shouldRetry = true;
          break;
        }
        if (b === YMODEM_CAN) {
          canCount++;
          if (canCount >= 2) {
            throw new Error(`接收端在第 ${packetIndex} 包取消传输 (CAN)`);
          }
          continue;
        }
        canCount = 0;
      }

      if (!shouldRetry) {
        return;
      }
    }

    throw new Error(`数据包 #${packetIndex} 超过最大重试次数 (${this.options.maxRetries})`);
  }

  private async performEotHandshake(): Promise<void> {
    // 第一次 EOT：标准 YMODEM（以及主板 ymodem.c）在收到第一个 EOT 后先回复 NAK
    let firstEotHandled = false;
    let firstEotAcked = false;

    for (let attempt = 0; attempt <= this.options.maxRetries; attempt++) {
      this.ensureNotCancelled();
      this.emitEvent('tx', attempt === 0 ? '发送第 1 次 EOT (0x04)' : `重发第 1 次 EOT (第 ${attempt} 次)`);
      await this.transport.write(new Uint8Array([YMODEM_EOT]));

      let b: number;
      try {
        b = await this.readByte(this.options.packetTimeoutMs);
      } catch {
        this.retries++;
        continue;
      }

      if (b === YMODEM_NAK) {
        this.emitEvent('rx', '收到第 1 次 EOT 响应 NAK (0x15)，发送第 2 次 EOT');
        firstEotHandled = true;
        break;
      }
      if (b === YMODEM_ACK) {
        this.emitEvent('rx', '第 1 次 EOT 直接收到 ACK (0x06)');
        firstEotHandled = true;
        firstEotAcked = true;
        break;
      }
      if (b === YMODEM_CAN) {
        throw new Error('接收端在 EOT 阶段取消传输 (CAN)');
      }
    }

    if (!firstEotHandled) {
      throw new Error(`第 1 次 EOT 未收到接收端响应（重试 ${this.options.maxRetries} 次）`);
    }

    // 第二次 EOT（标准流程）：等待 ACK 后再等待 'C'
    if (!firstEotAcked) {
      let secondAck = false;
      for (let attempt = 0; attempt <= this.options.maxRetries; attempt++) {
        this.ensureNotCancelled();
        this.emitEvent('tx', '发送第 2 次 EOT (0x04)');
        await this.transport.write(new Uint8Array([YMODEM_EOT]));

        try {
          const b = await this.readByte(this.options.packetTimeoutMs);
          if (b === YMODEM_ACK) {
            secondAck = true;
            this.emitEvent('rx', "收到第 2 次 EOT 响应 ACK (0x06)，等待 'C'...");
            break;
          }
          if (b === YMODEM_CAN) {
            throw new Error('接收端在第 2 次 EOT 阶段取消传输 (CAN)');
          }
        } catch (err) {
          if (err instanceof YmodemCancelledError) throw err;
          this.retries++;
        }
      }
      if (!secondAck) {
        throw new Error('第 2 次 EOT 未收到接收端 ACK');
      }
    }

    // 等待接收端发出 'C' 以请求批结束空包
    const cDeadline = Date.now() + this.options.packetTimeoutMs;
    while (true) {
      this.ensureNotCancelled();
      const remain = cDeadline - Date.now();
      if (remain <= 0) {
        throw new Error("EOT 确认后未收到接收端请求结束包的 'C' (0x43)");
      }
      const b = await this.readByte(remain);
      if (b === YMODEM_C) {
        this.emitEvent('rx', "收到结束阶段 'C' (0x43)，准备发送空包");
        return;
      }
      if (b === YMODEM_CAN) {
        throw new Error('接收端在结束空包握手阶段取消传输 (CAN)');
      }
    }
  }

  private async sendEmptyPacket(emptyPacket: Uint8Array): Promise<void> {
    for (let attempt = 0; attempt <= 3; attempt++) {
      this.ensureNotCancelled();
      this.emitEvent('tx', '发送批结束空包 (128B 全零 SOH)');
      await this.transport.write(emptyPacket);

      try {
        const b = await this.readByte(this.options.packetTimeoutMs);
        if (b === YMODEM_ACK) {
          this.emitEvent('rx', '收到最终 ACK (0x06)，YMODEM 会话结束');
          return;
        }
        if (b === YMODEM_NAK) {
          this.retries++;
          continue;
        }
        if (b === YMODEM_CAN) {
          throw new Error('接收端在结束空包阶段取消传输 (CAN)');
        }
      } catch (err) {
        if (err instanceof YmodemCancelledError) throw err;
        this.retries++;
      }
    }
    throw new Error('结束空包未收到接收端最终 ACK');
  }

  private updateProgress(stage: YmodemStage, message: string, error?: string): YmodemProgress {
    this.stage = stage;
    const now = Date.now();
    const elapsedMs = this.startedAt ? Math.max(1, now - this.startedAt) : 0;
    const speedBps = this.bytesSent > 0 && elapsedMs > 0 ? Math.round((this.bytesSent * 1000) / elapsedMs) : 0;
    const progress: YmodemProgress = {
      stage,
      fileName: this.fileName,
      fileSize: this.fileSize,
      bytesSent: this.bytesSent,
      packetsSent: this.packetsSent,
      totalPackets: this.totalPackets,
      retries: this.retries,
      speedBps,
      startedAt: this.startedAt,
      elapsedMs,
      message,
      error,
    };
    this.callbacks.onProgress?.(progress);
    return progress;
  }

  private emitEvent(level: YmodemEventEntry['level'], message: string): void {
    this.callbacks.onEvent?.({
      id: this.eventSeq++,
      timestamp: Date.now(),
      level,
      message,
    });
  }

  private cleanup(): void {
    this.running = false;
    this.clearPreTransferTimers();
    this.pendingCBytes = [];
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.rxQueue = [];
  }
}
