import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Pause, Play, Send, Trash2 } from 'lucide-react';
import { parseAnsiText, stripAnsi } from '../core/ansiParser';
import { bytesToHex } from '../core/modbusRtu';
import type { LogEntry, ModbusPacketEntry } from '../types/serial';

interface LogMonitorViewProps {
  logs: LogEntry[];
  packets: ModbusPacketEntry[];
  connected: boolean;
  onClearLogs: () => void;
  onClearPackets: () => void;
  onSendRawText: (text: string) => Promise<void>;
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

  const logEndRef = useRef<HTMLDivElement | null>(null);
  const pktEndRef = useRef<HTMLDivElement | null>(null);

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
    if (autoScroll) {
      pktEndRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [packets.length, autoScroll]);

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
    a.download = `serial-log-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSend = async () => {
    if (!sendInput) return;
    await onSendRawText(appendCrlf ? `${sendInput}\r\n` : sendInput);
    setSendInput('');
  };

  return (
    <div className="monitor-grid">
      {/* 左侧：设备日志 & 未解析成功的 Modbus 字节 */}
      <section className="monitor-pane">
        <div className="toolbar">
          <div className="toolbar-group">
            <strong>串口日志 / 未解析数据</strong>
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
          </div>
        </div>

        <div className="log-stream">
          {filteredLogs.length === 0 ? (
            <div style={{ color: 'var(--text-dim)', padding: 16 }}>
              暂无日志。所有非 Modbus 文本以及解析失败/超时的串口字节都会实时输出到这里。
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
            placeholder="直接向串口发送文本命令..."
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
      <section className="monitor-pane">
        <div className="toolbar">
          <strong>Modbus RTU 报文监控 ({packets.length})</strong>
          <button className="btn btn-xs" onClick={onClearPackets}>
            <Trash2 size={12} />
            清空报文
          </button>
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
    </div>
  );
}
