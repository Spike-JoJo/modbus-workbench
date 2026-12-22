import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  FolderOpen,
  Play,
  Plug,
  PlugZap,
  RotateCcw,
  Send,
  Square,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import { stripAnsi } from '../core/ansiParser';
import { formatYmodemFileNameWithMd5, md5Hex } from '../core/md5';
import type { LogEntry, SerialConnectionState } from '../types/serial';
import type {
  YmodemBlockSize,
  YmodemEventEntry,
  YmodemOptions,
  YmodemProgress,
  YmodemSelectedFile,
  YmodemStage,
} from '../types/ymodem';

const F425_APP_MAX_BYTES = 0x78000; // 480 KiB (GD32F425RET6 应用分区上限)
const MAINBOARD_SERIAL_UPDATE_BAUD = 115200;
const EXFLASH_BIN_NAME_MAX_BYTES = 120; // 主板 Exflash_BinName_Size = 128，保留余量

interface YmodemViewProps {
  serialState: SerialConnectionState;
  selectedFile: YmodemSelectedFile | null;
  autoAppendMd5: boolean;
  wireFileName: string;
  options: YmodemOptions;
  progress: YmodemProgress;
  events: YmodemEventEntry[];
  logs: LogEntry[];
  transferring: boolean;
  onSelectFile: (file: YmodemSelectedFile | null, nextWireName: string) => void;
  onAutoAppendMd5Change: (enabled: boolean) => void;
  onWireFileNameChange: (name: string) => void;
  onOptionsChange: (partial: Partial<YmodemOptions>) => void;
  onStartTransfer: () => void;
  onCancelTransfer: () => void;
  onClearEvents: () => void;
  onClearLogs: () => void;
  onSendConsoleChar: (text: string, label: string) => void;
  onTriggerMockMenu: () => void;
  onConnectSerial: () => void;
  onConnectMock: () => void;
  onApplyRecommendedSerial: () => void;
  onNotify: (msg: string) => void;
}

function formatTs(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  return `${bytes.toLocaleString()} B (${kib.toFixed(2)} KiB)`;
}

function formatSpeed(bps: number): string {
  if (bps <= 0) return '--';
  if (bps >= 1024) return `${(bps / 1024).toFixed(2)} KB/s`;
  return `${bps} B/s`;
}

function formatDuration(ms: number): string {
  if (ms <= 0) return '0.0 s';
  return `${(ms / 1000).toFixed(1)} s`;
}

function stageLabel(stage: YmodemStage): { text: string; tone: string } {
  switch (stage) {
    case 'idle':
      return { text: '就绪', tone: 'neutral' };
    case 'waiting_console':
      return { text: '等待主板菜单', tone: 'info' };
    case 'waiting_handshake':
      return { text: '等待握手 C', tone: 'info' };
    case 'sending_header':
      return { text: '发送文件头 / 擦除 Flash', tone: 'warn' };
    case 'sending_data':
      return { text: '传输数据中', tone: 'info' };
    case 'sending_eot':
      return { text: 'EOT 结束握手', tone: 'info' };
    case 'sending_empty':
      return { text: '发送结束空包', tone: 'info' };
    case 'completed':
      return { text: '下发完成', tone: 'success' };
    case 'cancelled':
      return { text: '已取消', tone: 'warn' };
    case 'error':
      return { text: '传输失败', tone: 'error' };
  }
}

export function YmodemView({
  serialState,
  selectedFile,
  autoAppendMd5,
  wireFileName,
  options,
  progress,
  events,
  logs,
  transferring,
  onSelectFile,
  onAutoAppendMd5Change,
  onWireFileNameChange,
  onOptionsChange,
  onStartTransfer,
  onCancelTransfer,
  onClearEvents,
  onClearLogs,
  onSendConsoleChar,
  onTriggerMockMenu,
  onConnectSerial,
  onConnectMock,
  onApplyRecommendedSerial,
  onNotify,
}: YmodemViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const eventEndRef = useRef<HTMLDivElement | null>(null);
  const consoleEndRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const wireNameBytes = useMemo(() => new TextEncoder().encode(wireFileName).length, [wireFileName]);
  const wireNameHasMd5 = useMemo(() => {
    if (!selectedFile) return false;
    return wireFileName.includes(selectedFile.md5Prefix8);
  }, [selectedFile, wireFileName]);

  const percent = useMemo(() => {
    if (progress.stage === 'completed') return 100;
    if (progress.fileSize <= 0) return 0;
    return Math.min(100, Math.round((progress.bytesSent / progress.fileSize) * 100));
  }, [progress]);

  const recentDeviceLogs = useMemo(() => {
    const filtered = logs.filter((l) => l.source === 'device' || l.source === 'system');
    return filtered.slice(-150);
  }, [logs]);

  useEffect(() => {
    eventEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [events.length]);

  useEffect(() => {
    consoleEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [recentDeviceLogs.length]);

  const loadBrowserFile = async (file: File) => {
    try {
      const arrayBuf = await file.arrayBuffer();
      const data = new Uint8Array(arrayBuf);
      if (data.length === 0) {
        onNotify('所选文件大小为 0 字节，无法下发');
        return;
      }
      const digest = md5Hex(data);
      const formatted = formatYmodemFileNameWithMd5(
        file.name,
        digest,
        autoAppendMd5,
        EXFLASH_BIN_NAME_MAX_BYTES
      );
      const selected: YmodemSelectedFile = {
        originalName: file.name,
        size: data.length,
        data,
        md5Hex: digest,
        md5Prefix8: formatted.md5Prefix8,
      };
      onSelectFile(selected, formatted.wireName);
      onNotify(`已载入文件：${file.name} (${data.length.toLocaleString()} B)`);
    } catch (err) {
      onNotify(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleResetAutoName = () => {
    if (!selectedFile) return;
    const formatted = formatYmodemFileNameWithMd5(
      selectedFile.originalName,
      selectedFile.md5Hex,
      autoAppendMd5,
      EXFLASH_BIN_NAME_MAX_BYTES
    );
    onWireFileNameChange(formatted.wireName);
  };

  const baudMismatch =
    serialState.baudRate !== MAINBOARD_SERIAL_UPDATE_BAUD || serialState.parity !== 'none';
  const stageBadge = stageLabel(progress.stage);
  const canStart =
    serialState.connected &&
    !transferring &&
    selectedFile !== null &&
    wireFileName.trim().length > 0 &&
    wireNameBytes <= 127;

  return (
    <div className="ymodem-shell">
      {/* 顶部连接与波特率状态条 */}
      <div className="ymodem-banner">
        <div className="ymodem-banner-left">
          <Upload size={16} />
          <strong>YMODEM 串口文件下发</strong>
          <span className="ymodem-subtext">
            兼容标准 YMODEM-1K / YMODEM-128 与主板 SerialConsole 固件升级（CRC16-XMODEM）
          </span>
        </div>

        <div className="ymodem-banner-right">
          {!serialState.connected ? (
            <>
              {baudMismatch && (
                <button
                  className="btn btn-xs btn-warning"
                  onClick={onApplyRecommendedSerial}
                  title="主板 SerialConsole 升级使用 115200 8N1"
                >
                  设为 115200 8N1
                </button>
              )}
              <button className="btn btn-xs btn-primary" onClick={onConnectSerial}>
                <Plug size={12} />
                连接串口
              </button>
              <button className="btn btn-xs btn-warning" onClick={onConnectMock}>
                <PlugZap size={12} />
                模拟设备
              </button>
            </>
          ) : (
            <span className="badge badge-rw mono">
              {serialState.portLabel} · {serialState.baudRate} 8{serialState.parity[0].toUpperCase()}
              {serialState.stopBits}
            </span>
          )}
        </div>
      </div>

      {baudMismatch && (
        <div className="ymodem-notice">
          <AlertTriangle size={14} />
          <span>
            主板 <code>SerialConsole</code> 串口升级固定使用 <strong>115200 8N1</strong>（当前配置为{' '}
            <code>
              {serialState.baudRate} 8{serialState.parity[0].toUpperCase()}
              {serialState.stopBits}
            </code>
            ）。
            {serialState.connected
              ? '若对接主板升级，请先断开串口并在顶部切换至 115200 8N1 后重新连接。'
              : '建议先切换至 115200 8N1 再连接串口。'}
          </span>
          {!serialState.connected && (
            <button className="btn btn-xs btn-warning" onClick={onApplyRecommendedSerial}>
              一键切 115200 8N1
            </button>
          )}
        </div>
      )}

      <div className="ymodem-grid">
        {/* 左栏：文件选择、协议参数与传输控制 */}
        <div className="ymodem-left-col">
          {/* 1. 文件选择与 MD5 校验文件名 */}
          <section className="card ymodem-card">
            <div className="ymodem-card-header">
              <span className="card-title" style={{ marginBottom: 0 }}>
                1. 选择待下发文件
              </span>
              {selectedFile && !transferring && (
                <button
                  className="btn btn-xs"
                  onClick={() => {
                    onSelectFile(null, '');
                    if (fileInputRef.current) fileInputRef.current.value = '';
                  }}
                >
                  清除文件
                </button>
              )}
            </div>

            <input
              ref={fileInputRef}
              type="file"
              style={{ display: 'none' }}
              disabled={transferring}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void loadBrowserFile(file);
              }}
            />

            <div
              className={`ymodem-dropzone ${dragging ? 'dragging' : ''} ${transferring ? 'disabled' : ''}`}
              onClick={() => {
                if (!transferring) fileInputRef.current?.click();
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (!transferring) setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                if (transferring) return;
                const file = e.dataTransfer.files?.[0];
                if (file) void loadBrowserFile(file);
              }}
            >
              {selectedFile ? (
                <div className="ymodem-file-summary">
                  <FileCode2 size={24} className="ymodem-file-icon" />
                  <div className="ymodem-file-meta">
                    <div className="ymodem-file-name mono">{selectedFile.originalName}</div>
                    <div className="ymodem-file-stats mono">
                      <span>大小：{formatSize(selectedFile.size)}</span>
                      <span>·</span>
                      <span>
                        MD5 前 8 位：<strong>{selectedFile.md5Prefix8}</strong>
                      </span>
                    </div>
                    <div className="ymodem-file-md5 mono">MD5: {selectedFile.md5Hex}</div>
                  </div>
                </div>
              ) : (
                <div className="ymodem-drop-empty">
                  <FolderOpen size={22} />
                  <div>点击选择固件 / 文件，或将文件拖放到此处</div>
                  <div className="ymodem-drop-hint">支持 .bin 等任意二进制文件（自动计算 MD5）</div>
                </div>
              )}
            </div>

            {selectedFile && selectedFile.size > F425_APP_MAX_BYTES && (
              <div className="ymodem-inline-warn">
                <AlertTriangle size={13} />
                <span>
                  文件大小 ({formatSize(selectedFile.size)}) 超过 GD32F425 默认应用上限 480 KiB，主板
                  <code>_rym_on_begin</code> 可能会返回 CAN 拒绝。
                </span>
              </div>
            )}

            <div className="ymodem-name-config">
              <label className="ymodem-checkbox">
                <input
                  type="checkbox"
                  checked={autoAppendMd5}
                  disabled={transferring}
                  onChange={(e) => onAutoAppendMd5Change(e.target.checked)}
                />
                <span>自动在传输文件名中附带 MD5 前 8 位大写字符（适配主板 serial_update 校验）</span>
              </label>

              <div className="ymodem-wirename-row">
                <span className="ymodem-field-label">实际传输文件名 (Packet 0)</span>
                <div className="ymodem-wirename-input-wrap">
                  <input
                    className="input mono"
                    style={{ flex: 1 }}
                    disabled={transferring || !selectedFile}
                    value={wireFileName}
                    placeholder="选择文件后自动生成..."
                    onChange={(e) => onWireFileNameChange(e.target.value)}
                  />
                  <button
                    className="btn btn-xs"
                    disabled={transferring || !selectedFile}
                    onClick={handleResetAutoName}
                    title="按当前规则重新生成下发文件名"
                  >
                    <RotateCcw size={12} />
                    重置
                  </button>
                </div>
                {selectedFile && (
                  <div className="ymodem-wirename-hints">
                    <span className={`ymodem-pill ${wireNameHasMd5 ? 'ok' : 'warn'}`}>
                      {wireNameHasMd5 ? (
                        <>
                          <CheckCircle2 size={12} />
                          包含 MD5 前 8 位 ({selectedFile.md5Prefix8})，主板 MD5 校验可通过
                        </>
                      ) : (
                        <>
                          <AlertTriangle size={12} />
                          未包含 {selectedFile.md5Prefix8}，主板 serial_update 将提示 file md5 check error
                        </>
                      )}
                    </span>
                    <span className={`mono ${wireNameBytes > 127 ? 'ymodem-text-danger' : 'ymodem-text-dim'}`}>
                      {wireNameBytes} / 127 B
                    </span>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* 2. 协议参数与主板控制台辅助 */}
          <section className="card ymodem-card">
            <div className="ymodem-card-header">
              <span className="card-title" style={{ marginBottom: 0 }}>
                2. 传输参数与主板控制台
              </span>
              <button
                className="btn btn-xs"
                onClick={() => setShowAdvanced((v) => !v)}
              >
                {showAdvanced ? '收起超时参数' : '高级超时参数'}
              </button>
            </div>

            <div className="ymodem-params-row">
              <label className="ymodem-inline-field">
                <span>数据块大小</span>
                <select
                  className="select select-sm mono"
                  disabled={transferring}
                  value={options.blockSize}
                  onChange={(e) =>
                    onOptionsChange({ blockSize: Number(e.target.value) as YmodemBlockSize })
                  }
                >
                  <option value={1024}>YMODEM-1K (1024B，推荐)</option>
                  <option value={128}>YMODEM-128 (128B)</option>
                </select>
              </label>

              <label className="ymodem-checkbox">
                <input
                  type="checkbox"
                  checked={options.autoEnterConsole}
                  disabled={transferring}
                  onChange={(e) => onOptionsChange({ autoEnterConsole: e.target.checked })}
                />
                <span>检测到主板 SerialConsole 菜单时自动发送 1（当前页待机或下发等待期间均生效）</span>
              </label>
            </div>

            {showAdvanced && (
              <div className="ymodem-advanced-grid">
                <div className="field">
                  <label>握手等待超时 (s)</label>
                  <input
                    type="number"
                    min={5}
                    max={600}
                    className="input input-sm mono"
                    disabled={transferring}
                    value={Math.round(options.handshakeTimeoutMs / 1000)}
                    onChange={(e) =>
                      onOptionsChange({
                        handshakeTimeoutMs: Math.max(5, Number(e.target.value) || 120) * 1000,
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>第 0 包擦除超时 (s)</label>
                  <input
                    type="number"
                    min={5}
                    max={120}
                    className="input input-sm mono"
                    disabled={transferring}
                    value={Math.round(options.headerAckTimeoutMs / 1000)}
                    onChange={(e) =>
                      onOptionsChange({
                        headerAckTimeoutMs: Math.max(5, Number(e.target.value) || 30) * 1000,
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>单包应答超时 (s)</label>
                  <input
                    type="number"
                    min={1}
                    max={60}
                    className="input input-sm mono"
                    disabled={transferring}
                    value={Math.round(options.packetTimeoutMs / 1000)}
                    onChange={(e) =>
                      onOptionsChange({
                        packetTimeoutMs: Math.max(1, Number(e.target.value) || 10) * 1000,
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>最大重传次数</label>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    className="input input-sm mono"
                    disabled={transferring}
                    value={options.maxRetries}
                    onChange={(e) =>
                      onOptionsChange({
                        maxRetries: Math.max(1, Math.min(30, Number(e.target.value) || 10)),
                      })
                    }
                  />
                </div>
              </div>
            )}

            <div className="ymodem-console-actions">
              <span className="ymodem-field-label">主板 SerialConsole 快捷操作：</span>
              <button
                className="btn btn-xs"
                disabled={!serialState.connected || transferring}
                onClick={() => onSendConsoleChar('1', "进入升级菜单 ('1')")}
                title="向串口发送字符 '1' 进入主板 YMODEM 接收"
              >
                <Send size={12} />
                发送 1（进入升级）
              </button>
              <button
                className="btn btn-xs"
                disabled={!serialState.connected || transferring}
                onClick={() => onSendConsoleChar('2', "退出菜单 ('2')")}
                title="向串口发送字符 '2' 跳过串口升级启动应用"
              >
                <Send size={12} />
                发送 2（退出菜单）
              </button>
              {serialState.connected && serialState.mode === 'mock' && (
                <button
                  className="btn btn-xs btn-warning"
                  onClick={onTriggerMockMenu}
                  title="在模拟模式下触发一次主板上电 SerialConsole 菜单输出"
                >
                  <RotateCcw size={12} />
                  模拟主板上电菜单
                </button>
              )}
            </div>
          </section>

          {/* 3. 下发控制与进度 */}
          <section className="card ymodem-card">
            <div className="ymodem-card-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="card-title" style={{ marginBottom: 0 }}>
                  3. 下发控制与实时进度
                </span>
                <span className={`ymodem-stage-badge tone-${stageBadge.tone}`}>{stageBadge.text}</span>
              </div>

              <div style={{ display: 'flex', gap: 8 }}>
                {!transferring ? (
                  <button
                    className="btn btn-primary"
                    disabled={!canStart}
                    onClick={onStartTransfer}
                  >
                    <Play size={14} />
                    开始 YMODEM 下发
                  </button>
                ) : (
                  <button className="btn btn-danger" onClick={onCancelTransfer}>
                    <Square size={14} />
                    取消传输
                  </button>
                )}
              </div>
            </div>

            <div className="ymodem-progress-bar-wrap">
              <div className="ymodem-progress-track">
                <div
                  className={`ymodem-progress-fill tone-${stageBadge.tone}`}
                  style={{ width: `${percent}%` }}
                />
              </div>
              <span className="ymodem-progress-pct mono">{percent}%</span>
            </div>

            <div className="ymodem-status-line">{progress.message}</div>
            {progress.error && <div className="error-box">{progress.error}</div>}

            <div className="ymodem-metrics-grid mono">
              <div className="ymodem-metric">
                <span className="ymodem-metric-label">已发送</span>
                <span className="ymodem-metric-val">
                  {progress.bytesSent.toLocaleString()} / {progress.fileSize.toLocaleString()} B
                </span>
              </div>
              <div className="ymodem-metric">
                <span className="ymodem-metric-label">数据包</span>
                <span className="ymodem-metric-val">
                  {progress.packetsSent} / {progress.totalPackets}
                </span>
              </div>
              <div className="ymodem-metric">
                <span className="ymodem-metric-label">平均速率</span>
                <span className="ymodem-metric-val">{formatSpeed(progress.speedBps)}</span>
              </div>
              <div className="ymodem-metric">
                <span className="ymodem-metric-label">重试 / 耗时</span>
                <span className="ymodem-metric-val">
                  {progress.retries} 次 · {formatDuration(progress.elapsedMs)}
                </span>
              </div>
            </div>

            <div className="ymodem-usage-tip">
              推荐流程：① 顶部选 <strong>115200 8N1</strong> 连接主板串口 → ② 选择 <code>.bin</code> 固件 →
              ③ 点击「开始 YMODEM 下发」 → ④ 给主板重新上电或按复位键（开启自动响应后将自动发送 <code>1</code> 并完成刷写）。
            </div>
          </section>
        </div>

        {/* 右栏：协议过程事件 + 主板串口实时回显 */}
        <div className="ymodem-right-col">
          <section className="monitor-pane ymodem-log-pane">
            <div className="toolbar">
              <div className="toolbar-group">
                <strong>YMODEM 协议交互日志 ({events.length})</strong>
              </div>
              <div className="toolbar-group">
                <button className="btn btn-xs" onClick={onClearEvents}>
                  <Trash2 size={12} />
                  清空
                </button>
              </div>
            </div>
            <div className="log-stream">
              {events.length === 0 ? (
                <div className="ymodem-empty-log">暂无传输事件。选择文件并点击「开始 YMODEM 下发」后将实时记录握手与收发状态。</div>
              ) : (
                events.map((ev) => (
                  <div key={ev.id} className={`log-line ymodem-ev-${ev.level}`}>
                    <span className="log-ts">[{formatTs(ev.timestamp)}]</span>
                    <span className="ymodem-ev-tag">[{ev.level.toUpperCase()}]</span>
                    <span>{ev.message}</span>
                  </div>
                ))
              )}
              <div ref={eventEndRef} />
            </div>
          </section>

          <section className="monitor-pane ymodem-log-pane">
            <div className="toolbar">
              <div className="toolbar-group">
                <Terminal size={13} />
                <strong>主板串口控制台回显 ({recentDeviceLogs.length})</strong>
              </div>
              <div className="toolbar-group">
                <button className="btn btn-xs" onClick={onClearLogs}>
                  <Trash2 size={12} />
                  清空
                </button>
              </div>
            </div>
            <div className="log-stream">
              {recentDeviceLogs.length === 0 ? (
                <div className="ymodem-empty-log">
                  等待主板串口输出（如 SerialConsole 菜单、file md5 check ok、firmware update success 等）...
                </div>
              ) : (
                recentDeviceLogs.map((entry) => (
                  <div
                    key={entry.id}
                    className={`log-line ${entry.source === 'system' ? 'system' : ''}`}
                  >
                    <span className="log-ts">[{formatTs(entry.timestamp)}]</span>
                    <span>{stripAnsi(entry.text).replace(/\r?\n$/, '')}</span>
                  </div>
                ))
              )}
              <div ref={consoleEndRef} />
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
