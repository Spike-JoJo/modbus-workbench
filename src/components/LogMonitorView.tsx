import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Copy,
  Download,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Square,
  Trash2,
} from 'lucide-react';
import { parseAnsiText, stripAnsi } from '../core/ansiParser';
import {
  DEFAULT_STANDALONE_API_URL,
  getDisplayApiOrigin,
} from '../core/logRelayClient';
import { bytesToHex } from '../core/modbusRtu';
import type { LogRelayBindHost, LogRelayConfig, LogRelayUiState } from '../types/logRelay';
import type { LogEntry, ModbusPacketEntry } from '../types/serial';

interface LogMonitorViewProps {
  logs: LogEntry[];
  packets: ModbusPacketEntry[];
  connected: boolean;
  isBleMode?: boolean;
  showLogRelay: boolean;
  relayConfig: LogRelayConfig;
  relayUi: LogRelayUiState;
  onRelayConfigChange: (partial: Partial<LogRelayConfig>) => void;
  onStartRelay: () => void;
  onStopRelay: () => void;
  onRefreshRelay: () => void;
  onClearRelayBuffer: () => void;
  onNotify: (msg: string) => void;
  onClearLogs: () => void;
  onClearPackets: () => void;
  onSendRawText: (text: string) => Promise<void>;
}

const PACKETS_COLLAPSED_STORAGE_KEY = 'modbus_workbench_packets_collapsed_v1';

function loadPacketsCollapsed(): boolean {
  try {
    return localStorage.getItem(PACKETS_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function savePacketsCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(PACKETS_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // 忽略存储不可用场景
  }
}

function formatTs(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function getPlainLogText(entry: LogEntry): string {
  if (entry.ansiSegments) {
    return entry.ansiSegments.map((seg) => seg.text).join('');
  }
  return stripAnsi(entry.text).replace(/\r?\n$/, '');
}

export function LogMonitorView({
  logs,
  packets,
  connected,
  isBleMode = false,
  showLogRelay,
  relayConfig,
  relayUi,
  onRelayConfigChange,
  onStartRelay,
  onStopRelay,
  onRefreshRelay,
  onClearRelayBuffer,
  onNotify,
  onClearLogs,
  onClearPackets,
  onSendRawText,
}: LogMonitorViewProps) {
  const [viewMode, setViewMode] = useState<'text' | 'hex'>('text');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'device' | 'parse_fail' | 'system'>('all');
  const [keyword, setKeyword] = useState('');
  const [showTimestamp, setShowTimestamp] = useState(true);
  const [autoScroll, setAutoScroll] = useState(true);
  const [sendInput, setSendInput] = useState('');
  const [appendCrlf, setAppendCrlf] = useState(true);
  const [relaySettingsOpen, setRelaySettingsOpen] = useState(false);
  const [portInput, setPortInput] = useState(String(relayConfig.port));
  const [packetsCollapsed, setPacketsCollapsed] = useState<boolean>(() => loadPacketsCollapsed());

  const togglePacketsCollapsed = (next?: boolean) => {
    setPacketsCollapsed((prev) => {
      const value = next ?? !prev;
      savePacketsCollapsed(value);
      return value;
    });
  };

  const logEndRef = useRef<HTMLDivElement | null>(null);
  const pktEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setPortInput(String(relayConfig.port));
  }, [relayConfig.port]);

  const activeHost = relayUi.status.running ? relayUi.status.host : relayConfig.host;
  const activePort = relayUi.status.running ? relayUi.status.port : relayConfig.port;
  const connectHost = activeHost === '0.0.0.0' ? '127.0.0.1' : activeHost;
  const tcpListenCmd = `nc ${connectHost} ${activePort}`;
  const apiOrigin = getDisplayApiOrigin(relayConfig.apiBaseUrl);
  const httpStreamCmd = `curl -N ${apiOrigin}/api/log-relay/stream`;
  const httpRecentCmd = `curl "${apiOrigin}/api/log-relay/recent?limit=100"`;

  const copyCommand = async (cmd: string, label: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      onNotify(`已复制${label}：${cmd}`);
    } catch {
      onNotify(`复制失败，请手动复制：${cmd}`);
    }
  };

  const commitPortInput = () => {
    const parsed = Number(portInput.trim());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      if (parsed !== relayConfig.port) {
        onRelayConfigChange({ port: parsed });
      }
    } else {
      setPortInput(String(relayConfig.port));
    }
  };

  const filteredLogs = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return logs.filter((item) => {
      if (sourceFilter !== 'all' && item.source !== sourceFilter) return false;
      if (!kw) return true;
      const plain = getPlainLogText(item).toLowerCase();
      const hex = bytesToHex(item.rawBytes).toLowerCase();
      return plain.includes(kw) || hex.includes(kw);
    });
  }, [logs, sourceFilter, keyword]);

  useEffect(() => {
    if (autoScroll) {
      logEndRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [filteredLogs.length, autoScroll]);

  useEffect(() => {
    if (autoScroll && !packetsCollapsed) {
      pktEndRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [packets.length, autoScroll, packetsCollapsed]);

  const handleExportLog = () => {
    const lines = filteredLogs.map((l) => {
      const prefix = showTimestamp ? `[${formatTs(l.timestamp)}] ` : '';
      const tag = l.source === 'parse_fail' ? '[PARSE_FAIL] ' : l.source === 'system' ? '[SYS] ' : '';
      const body = viewMode === 'hex' ? bytesToHex(l.rawBytes) : getPlainLogText(l);
      return `${prefix}${tag}${body}`;
    });
    const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${isBleMode ? 'ble' : 'serial'}-log-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSend = async () => {
    if (!sendInput) return;
    await onSendRawText(appendCrlf ? `${sendInput}\r\n` : sendInput);
    setSendInput('');
  };

  return (
    <div className={`monitor-grid ${packetsCollapsed ? 'packets-collapsed' : ''}`}>
      {/* 左侧：设备日志 & 未解析成功的 Modbus 字节 */}
      <section className="monitor-pane">
        <div className="toolbar">
          <div className="toolbar-group">
            <strong>{isBleMode ? '蓝牙日志 / 未解析数据' : '串口日志 / 未解析数据'}</strong>
            <select
              className="select select-sm"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as typeof sourceFilter)}
            >
              <option value="all">全部来源 ({logs.length})</option>
              <option value="device">设备日志</option>
              <option value="parse_fail">Modbus 解析失败</option>
              <option value="system">系统提示</option>
            </select>
            <input
              className="input input-sm"
              style={{ width: 170 }}
              placeholder="关键词 / HEX 过滤..."
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
            />
          </div>

          <div className="toolbar-group">
            <button
              className={`btn btn-xs ${viewMode === 'text' ? 'btn-primary' : ''}`}
              onClick={() => setViewMode('text')}
            >
              文本 (ANSI)
            </button>
            <button
              className={`btn btn-xs ${viewMode === 'hex' ? 'btn-primary' : ''}`}
              onClick={() => setViewMode('hex')}
            >
              HEX
            </button>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={showTimestamp}
                onChange={(e) => setShowTimestamp(e.target.checked)}
              />
              时间戳
            </label>
            <button
              className={`btn btn-xs ${autoScroll ? 'btn-success' : ''}`}
              onClick={() => setAutoScroll((v) => !v)}
              title="暂停/恢复自动滚动"
            >
              {autoScroll ? <Pause size={12} /> : <Play size={12} />}
              {autoScroll ? '滚动中' : '已暂停'}
            </button>
            <button className="btn btn-xs" onClick={handleExportLog}>
              <Download size={12} />
              导出 .log
            </button>
            <button className="btn btn-xs" onClick={onClearLogs}>
              <Trash2 size={12} />
              清空
            </button>
            <button
              className={`btn btn-xs ${packetsCollapsed ? 'btn-primary' : ''}`}
              onClick={() => togglePacketsCollapsed()}
              title={
                packetsCollapsed
                  ? '展开右侧 Modbus RTU 报文监控'
                  : `收起右侧 Modbus RTU 报文监控以扩大${isBleMode ? '蓝牙' : '串口'}日志区域`
              }
            >
              {packetsCollapsed ? <PanelRightOpen size={12} /> : <PanelRightClose size={12} />}
              {packetsCollapsed ? `显示报文 (${packets.length})` : '隐藏报文'}
            </button>
          </div>
        </div>

        {/* 串口日志端口转发栏（仅本地调试环境显示） */}
        {showLogRelay && (
        <div className="log-relay-bar">
          <div className="log-relay-row">
            <div className="toolbar-group">
              <span
                className={`relay-dot ${
                  relayUi.status.running ? 'running' : !relayUi.available && !relayUi.checking ? 'offline' : ''
                }`}
              />
              <span className="log-relay-title">日志端口转发</span>
              <span className="log-relay-addr mono">
                {relayConfig.host}:
                <input
                  type="number"
                  min={1}
                  max={65535}
                  className="input input-sm mono"
                  style={{ width: 74 }}
                  disabled={relayUi.status.running || relayUi.busy}
                  value={portInput}
                  onChange={(e) => {
                    setPortInput(e.target.value);
                    const n = Number(e.target.value);
                    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
                      onRelayConfigChange({ port: n });
                    }
                  }}
                  onBlur={commitPortInput}
                  title={relayUi.status.running ? '停止转发后可修改监听端口' : 'TCP 转发端口 (1–65535)'}
                />
              </span>

              {!relayUi.status.running ? (
                <button
                  className="btn btn-xs btn-primary"
                  disabled={relayUi.busy || !relayUi.available}
                  onClick={onStartRelay}
                  title={
                    relayUi.available
                      ? '开启本地 TCP 日志广播端口，外部任务可并发监听'
                      : '未检测到本地转发服务，请展开设置查看启动方法'
                  }
                >
                  <Radio size={12} />
                  {relayUi.busy ? '启动中...' : '开启转发'}
                </button>
              ) : (
                <button
                  className="btn btn-xs btn-danger"
                  disabled={relayUi.busy}
                  onClick={onStopRelay}
                >
                  <Square size={11} />
                  {relayUi.busy ? '停止中...' : '停止转发'}
                </button>
              )}

              {relayUi.status.running && (
                <>
                  <span className="badge badge-rw" title="TCP 端口监听中">
                    监听中 :{relayUi.status.port}
                  </span>
                  <span
                    className="log-relay-meta mono"
                    title={`TCP 客户端 ${relayUi.status.tcpClientCount}，HTTP 流客户端 ${relayUi.status.httpClientCount}`}
                  >
                    {relayUi.status.clientCount} 客户端 · {relayUi.status.forwardedCount} 行
                  </span>
                  <button
                    className="btn btn-xs"
                    onClick={() => void copyCommand(tcpListenCmd, '监听命令')}
                    title={`复制命令：${tcpListenCmd}`}
                  >
                    <Copy size={12} />
                    复制监听命令
                  </button>
                </>
              )}

              {!relayUi.status.running && !relayUi.checking && !relayUi.available && (
                <>
                  <span className="badge badge-wo">未检测到转发服务</span>
                  <button className="btn btn-xs" onClick={onRefreshRelay} title="重新检测本地转发服务">
                    <RefreshCw size={12} />
                    重试
                  </button>
                </>
              )}
            </div>

            <div className="toolbar-group">
              <button
                className={`btn btn-xs ${relaySettingsOpen ? 'btn-primary' : ''}`}
                onClick={() => setRelaySettingsOpen((v) => !v)}
                title="配置转发格式、监听地址与外部连接命令"
              >
                <SlidersHorizontal size={12} />
                转发设置
              </button>
            </div>
          </div>

          {relayUi.error && <div className="log-relay-error">{relayUi.error}</div>}

          {relaySettingsOpen && (
            <div className="log-relay-panel">
              <div className="log-relay-panel-row">
                <label className="log-relay-field">
                  监听地址
                  <select
                    className="select select-sm mono"
                    disabled={relayUi.status.running}
                    value={relayConfig.host}
                    onChange={(e) => onRelayConfigChange({ host: e.target.value as LogRelayBindHost })}
                  >
                    <option value="127.0.0.1">仅本机 (127.0.0.1)</option>
                    <option value="0.0.0.0">局域网 (0.0.0.0)</option>
                  </select>
                </label>

                <label className="log-relay-field">
                  新连接回放
                  <select
                    className="select select-sm"
                    disabled={relayUi.status.running}
                    value={relayConfig.replayLines}
                    onChange={(e) => onRelayConfigChange({ replayLines: Number(e.target.value) })}
                  >
                    <option value={0}>不回放 (仅实时)</option>
                    <option value={50}>最近 50 行</option>
                    <option value={200}>最近 200 行</option>
                  </select>
                </label>

                {relayUi.available && (
                  <button
                    className="btn btn-xs"
                    disabled={relayUi.status.recentCount === 0}
                    onClick={onClearRelayBuffer}
                    title="清空服务端最近日志缓存"
                  >
                    <Trash2 size={11} />
                    清空缓存 ({relayUi.status.recentCount})
                  </button>
                )}
              </div>

              <div className="log-relay-panel-row">
                <label className="log-relay-check">
                  <input
                    type="checkbox"
                    checked={relayConfig.includeTimestamp}
                    onChange={(e) => onRelayConfigChange({ includeTimestamp: e.target.checked })}
                  />
                  附带时间戳
                </label>
                <label className="log-relay-check">
                  <input
                    type="checkbox"
                    checked={relayConfig.stripAnsi}
                    onChange={(e) => onRelayConfigChange({ stripAnsi: e.target.checked })}
                  />
                  去除 ANSI 转义码
                </label>
                <label className="log-relay-check">
                  <input
                    type="checkbox"
                    checked={relayConfig.includeParseFail}
                    onChange={(e) => onRelayConfigChange({ includeParseFail: e.target.checked })}
                  />
                  包含未解析数据
                </label>
                <label className="log-relay-check">
                  <input
                    type="checkbox"
                    checked={relayConfig.includeSystem}
                    onChange={(e) => onRelayConfigChange({ includeSystem: e.target.checked })}
                  />
                  包含系统提示
                </label>
              </div>

              <div className="log-relay-panel-row">
                <label className="log-relay-field" style={{ flex: 1, minWidth: 260 }}>
                  转发服务地址
                  <input
                    className="input input-sm mono"
                    style={{ flex: 1 }}
                    placeholder="留空 = 自动使用本地 Vite 内置服务；静态页面可填 http://127.0.0.1:5179"
                    value={relayConfig.apiBaseUrl}
                    onChange={(e) => onRelayConfigChange({ apiBaseUrl: e.target.value })}
                  />
                </label>
                {!relayUi.available && relayConfig.apiBaseUrl !== DEFAULT_STANDALONE_API_URL && (
                  <button
                    className="btn btn-xs"
                    onClick={() => onRelayConfigChange({ apiBaseUrl: DEFAULT_STANDALONE_API_URL })}
                  >
                    填入本地 5179
                  </button>
                )}
                <button
                  className="btn btn-xs"
                  onClick={() => void copyCommand('npm run log-relay', '启动命令')}
                  title="静态部署或 GitHub Pages 访问时，可在本地终端启动独立转发服务"
                >
                  <Copy size={11} />
                  复制 npm run log-relay
                </button>
              </div>

              <div className="log-relay-cmds">
                <div className="log-relay-cmd-item">
                  <span className="log-relay-cmd-label">TCP 实时监听</span>
                  <code className="mono">{tcpListenCmd}</code>
                  <button
                    className="btn btn-xs"
                    onClick={() => void copyCommand(tcpListenCmd, 'TCP 监听命令')}
                  >
                    <Copy size={11} />
                  </button>
                </div>
                <div className="log-relay-cmd-item">
                  <span className="log-relay-cmd-label">HTTP 实时流</span>
                  <code className="mono">{httpStreamCmd}</code>
                  <button
                    className="btn btn-xs"
                    onClick={() => void copyCommand(httpStreamCmd, 'HTTP 流命令')}
                  >
                    <Copy size={11} />
                  </button>
                </div>
                <div className="log-relay-cmd-item">
                  <span className="log-relay-cmd-label">拉取最近日志</span>
                  <code className="mono">{httpRecentCmd}</code>
                  <button
                    className="btn btn-xs"
                    onClick={() => void copyCommand(httpRecentCmd, '缓存读取命令')}
                  >
                    <Copy size={11} />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
        )}

        <div className="log-stream">
          {filteredLogs.length === 0 ? (
            <div style={{ color: 'var(--text-dim)', padding: 16 }}>
              暂无日志。所有非 Modbus 文本以及解析失败/超时的{isBleMode ? '蓝牙' : '串口'}字节都会实时输出到这里。
            </div>
          ) : (
            filteredLogs.map((entry) => {
              const rowClass =
                entry.source === 'parse_fail'
                  ? 'log-line parse-fail'
                  : entry.source === 'system'
                    ? 'log-line system'
                    : 'log-line';

              return (
                <div key={entry.id} className={rowClass}>
                  {showTimestamp && <span className="log-ts">[{formatTs(entry.timestamp)}]</span>}
                  {entry.source === 'parse_fail' && (
                    <span className="badge badge-wo" style={{ flexShrink: 0 }}>
                      未解析
                    </span>
                  )}
                  <span style={{ whiteSpace: 'pre-wrap' }}>
                    {viewMode === 'hex'
                      ? bytesToHex(entry.rawBytes)
                      : (entry.ansiSegments ?? parseAnsiText(entry.text.replace(/\r?\n$/, ''))).map((seg, i) => (
                          <span
                            key={i}
                            style={{
                              color: seg.color,
                              backgroundColor: seg.backgroundColor,
                              fontWeight: seg.bold ? 700 : undefined,
                            }}
                          >
                            {seg.text}
                          </span>
                        ))}
                    {entry.source === 'parse_fail' && viewMode === 'text' && (
                      <span style={{ color: 'var(--text-dim)', marginLeft: 8 }}>
                        [HEX: {bytesToHex(entry.rawBytes)}]
                      </span>
                    )}
                  </span>
                </div>
              );
            })
          )}
          <div ref={logEndRef} />
        </div>

        <div className="log-send-bar">
          <input
            className="input mono"
            style={{ flex: 1 }}
            placeholder={isBleMode ? '直接向蓝牙发送文本命令...' : '直接向串口发送文本命令...'}
            value={sendInput}
            disabled={!connected}
            onChange={(e) => setSendInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSend();
            }}
          />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={appendCrlf}
              onChange={(e) => setAppendCrlf(e.target.checked)}
            />
            CRLF
          </label>
          <button className="btn btn-primary" disabled={!connected || !sendInput} onClick={() => void handleSend()}>
            <Send size={13} />
            发送
          </button>
        </div>
      </section>

      {/* 右侧：Modbus 报文收发监控 */}
      {!packetsCollapsed && (
      <section className="monitor-pane">
        <div className="toolbar">
          <strong>Modbus RTU 报文监控 ({packets.length})</strong>
          <div className="toolbar-group">
            <button className="btn btn-xs" onClick={onClearPackets}>
              <Trash2 size={12} />
              清空报文
            </button>
            <button
              className="btn btn-xs"
              onClick={() => togglePacketsCollapsed(true)}
              title="收起 Modbus RTU 报文监控"
            >
              <PanelRightClose size={12} />
              收起
            </button>
          </div>
        </div>

        <div className="log-stream" style={{ padding: 0 }}>
          {packets.length === 0 ? (
            <div style={{ color: 'var(--text-dim)', padding: 16 }}>
              暂无 Modbus 通讯报文。在工作台发起读/写后，这里会显示完整 TX/RX 原始 HEX、耗时与异常解析。
            </div>
          ) : (
            packets.map((pkt) => (
              <div key={pkt.id} className={`packet-row ${pkt.isError ? 'err' : ''}`}>
                <div className="packet-meta">
                  <span>
                    <span
                      className={
                        pkt.direction === 'TX'
                          ? 'dir-tx'
                          : pkt.direction === 'RX'
                            ? 'dir-rx'
                            : 'dir-err'
                      }
                    >
                      [{pkt.direction}]
                    </span>{' '}
                    <span style={{ color: 'var(--text-dim)' }}>{formatTs(pkt.timestamp)}</span>{' '}
                    <span>{pkt.summary}</span>
                  </span>
                  {pkt.durationMs !== undefined && (
                    <span style={{ color: 'var(--text-dim)' }}>{pkt.durationMs}ms</span>
                  )}
                </div>
                {pkt.rawBytes.length > 0 && (
                  <div style={{ color: '#cbd5e1' }}>{bytesToHex(pkt.rawBytes)}</div>
                )}
              </div>
            ))
          )}
          <div ref={pktEndRef} />
        </div>
      </section>
      )}
    </div>
  );
}
