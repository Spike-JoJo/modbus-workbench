import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfigEditorView } from './components/ConfigEditorView';
import { LogMonitorView } from './components/LogMonitorView';
import { TopBar, type ActiveTab } from './components/TopBar';
import { WorkbenchView } from './components/WorkbenchView';
import {
  getDefaultProtocolConfig,
  loadSavedProtocolConfig,
  saveProtocolConfig,
} from './config/defaultConfig';
import { decodeRegisterValue, encodeRegisterValue } from './core/dataCodec';
import { planBatchReadChunks, planBatchWriteChunks, type BatchWriteItem } from './core/modbusRtu';
import { SerialModbusManager } from './core/serialManager';
import type { ProtocolConfig, RegisterDef, RegisterRuntimeValue } from './types/protocol';
import type { LogEntry, ModbusPacketEntry, SerialConnectionState } from './types/serial';

const MAX_LOGS = 2000;
const MAX_PACKETS = 800;

export function App() {
  const [config, setConfig] = useState<ProtocolConfig>(() => loadSavedProtocolConfig());
  const [activeTab, setActiveTab] = useState<ActiveTab>('workbench');
  const [slaveAddress, setSlaveAddress] = useState<number>(() => config.defaultSlaveAddress);

  const [serialState, setSerialState] = useState<SerialConnectionState>(() => ({
    connected: false,
    mode: 'webserial',
    portLabel: '未连接',
    baudRate: config.serialDefaults.baudRate,
    dataBits: config.serialDefaults.dataBits,
    stopBits: config.serialDefaults.stopBits,
    parity: config.serialDefaults.parity,
    timeoutMs: config.serialDefaults.timeoutMs,
    frameGapMs: config.serialDefaults.frameGapMs,
  }));

  const [values, setValues] = useState<Record<string, RegisterRuntimeValue>>({});
  const [draftInputs, setDraftInputs] = useState<Record<string, string>>({});
  const [dirtyIds, setDirtyIds] = useState<Set<string>>(() => new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [packets, setPackets] = useState<ModbusPacketEntry[]>([]);
  const [parseFailCount, setParseFailCount] = useState(0);

  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [pollIntervalMs, setPollIntervalMs] = useState(1000);
  const [toast, setToast] = useState<string | null>(null);

  const managerRef = useRef<SerialModbusManager | null>(null);
  const pollTargetsRef = useRef<RegisterDef[]>([]);
  const pollRunningRef = useRef(false);
  const slaveRef = useRef(slaveAddress);
  slaveRef.current = slaveAddress;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  // 初始化串口管理器
  useEffect(() => {
    const mgr = new SerialModbusManager({
      onStateChange: (st) => {
        setSerialState(st);
        if (!st.connected) {
          setPolling(false);
        }
      },
      onLog: (entry) => {
        setLogs((prev) => {
          const next = [...prev, entry];
          return next.length > MAX_LOGS ? next.slice(next.length - MAX_LOGS) : next;
        });
        if (entry.source === 'parse_fail') {
          setParseFailCount((c) => c + 1);
        }
      },
      onPacket: (pkt) => {
        setPackets((prev) => {
          const next = [...prev, pkt];
          return next.length > MAX_PACKETS ? next.slice(next.length - MAX_PACKETS) : next;
        });
      },
    });
    mgr.updateSerialParams({
      baudRate: config.serialDefaults.baudRate,
      dataBits: config.serialDefaults.dataBits,
      stopBits: config.serialDefaults.stopBits,
      parity: config.serialDefaults.parity,
      timeoutMs: config.serialDefaults.timeoutMs,
      frameGapMs: config.serialDefaults.frameGapMs,
    });
    managerRef.current = mgr;

    return () => {
      void mgr.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleConfigChange = (next: ProtocolConfig) => {
    setConfig(next);
    saveProtocolConfig(next);
  };

  const handleResetDefault = () => {
    const def = getDefaultProtocolConfig();
    handleConfigChange(def);
    setSlaveAddress(def.defaultSlaveAddress);
    showToast('已恢复默认 aevac_rtx5 协议配置');
  };

  const handleConnectSerial = async () => {
    try {
      await managerRef.current?.connectWebSerial();
      showToast('串口连接成功');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConnectMock = async () => {
    try {
      await managerRef.current?.connectMock();
      showToast('已启动 Mock 虚拟设备（含混杂日志仿真）');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDisconnect = async () => {
    setPolling(false);
    await managerRef.current?.disconnect();
  };

  const applyReadRegs = useCallback((reg: RegisterDef, rawRegs: number[]) => {
    const decoded = decodeRegisterValue(reg, rawRegs);
    setValues((prev) => ({
      ...prev,
      [reg.id]: {
        rawRegs,
        rawHex: decoded.rawHex,
        displayValue: decoded.displayValue,
        editValue: decoded.editValue,
        updatedAt: Date.now(),
      },
    }));
    // 若用户未手动编辑该行，则同步更新输入框
    setDirtyIds((dirty) => {
      if (!dirty.has(reg.id)) {
        setDraftInputs((prevDraft) => ({ ...prevDraft, [reg.id]: decoded.editValue }));
      }
      return dirty;
    });
  }, []);

  const markRegError = useCallback((regId: string, error: string) => {
    setValues((prev) => ({
      ...prev,
      [regId]: {
        rawRegs: prev[regId]?.rawRegs ?? [],
        rawHex: prev[regId]?.rawHex ?? '',
        displayValue: prev[regId]?.displayValue ?? '',
        editValue: prev[regId]?.editValue ?? '',
        updatedAt: Date.now(),
        error,
      },
    }));
  }, []);

  const handleReadSingle = useCallback(
    async (reg: RegisterDef) => {
      const mgr = managerRef.current;
      if (!mgr || !serialState.connected) return;
      try {
        const res = await mgr.readRegisters(
          slaveRef.current,
          reg.readFunc ?? 3,
          reg.address,
          reg.length,
          `读 ${reg.name} (${reg.code ?? reg.address})`
        );
        if (res.registers) {
          applyReadRegs(reg, res.registers);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        markRegError(reg.id, msg);
        showToast(`读取 ${reg.name} 失败：${msg}`);
      }
    },
    [serialState.connected, applyReadRegs, markRegError, showToast]
  );

  const handleBatchRead = useCallback(
    async (regs: RegisterDef[], silent = false) => {
      const mgr = managerRef.current;
      if (!mgr) return;
      const chunks = planBatchReadChunks(regs);
      if (chunks.length === 0) return;

      if (!silent) setBusy(true);
      let okCount = 0;
      let errCount = 0;

      try {
        for (const chunk of chunks) {
          try {
            const res = await mgr.readRegisters(
              slaveRef.current,
              chunk.func,
              chunk.startAddress,
              chunk.quantity,
              `批量读 ${chunk.registers.length} 项 (${chunk.registers[0].name}...)`
            );
            if (res.registers) {
              for (const reg of chunk.registers) {
                const offset = reg.address - chunk.startAddress;
                const slice = res.registers.slice(offset, offset + reg.length);
                applyReadRegs(reg, slice);
                okCount++;
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            for (const reg of chunk.registers) {
              markRegError(reg.id, msg);
              errCount++;
            }
          }
        }
        if (!silent) {
          showToast(`批量读取完成：成功 ${okCount} 项${errCount > 0 ? `，失败 ${errCount} 项` : ''}`);
        }
      } finally {
        if (!silent) setBusy(false);
      }
    },
    [applyReadRegs, markRegError, showToast]
  );

  const handleWriteSingle = useCallback(
    async (reg: RegisterDef, overrideValue?: string) => {
      const mgr = managerRef.current;
      if (!mgr || !serialState.connected) return;
      const rawInput = overrideValue ?? draftInputs[reg.id] ?? '';
      let encoded: number[];
      try {
        encoded = encodeRegisterValue(reg, rawInput);
      } catch (err) {
        showToast(`编码失败 (${reg.name})：${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      setBusy(true);
      try {
        const writeFc = reg.writeFunc ?? (encoded.length > 1 ? 16 : 6);
        if (encoded.length === 1 && writeFc !== 16) {
          await mgr.writeSingle(
            slaveRef.current,
            writeFc,
            reg.address,
            encoded[0],
            `写 ${reg.name} = ${rawInput}`
          );
        } else {
          await mgr.writeMultiple(
            slaveRef.current,
            reg.address,
            encoded,
            `写 ${reg.name} = ${rawInput}`
          );
        }
        setDirtyIds((prev) => {
          const next = new Set(prev);
          next.delete(reg.id);
          return next;
        });
        showToast(`写入成功：${reg.name}`);
        if (reg.access === 'rw') {
          await handleReadSingle(reg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        markRegError(reg.id, msg);
        showToast(`写入 ${reg.name} 失败：${msg}`);
      } finally {
        setBusy(false);
      }
    },
    [serialState.connected, draftInputs, handleReadSingle, markRegError, showToast]
  );

  const handleBatchWriteDirty = useCallback(
    async (regs: RegisterDef[]) => {
      const mgr = managerRef.current;
      if (!mgr || !serialState.connected) return;

      const items: BatchWriteItem[] = [];
      for (const reg of regs) {
        const val = draftInputs[reg.id] ?? '';
        try {
          const encoded = encodeRegisterValue(reg, val);
          items.push({ reg, regs: encoded });
        } catch (err) {
          showToast(`批量写编码失败 (${reg.name})：${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }

      const chunks = planBatchWriteChunks(items);
      setBusy(true);
      let okCount = 0;
      let errCount = 0;

      try {
        for (const chunk of chunks) {
          try {
            if (chunk.func === 16 || chunk.regs.length > 1) {
              await mgr.writeMultiple(
                slaveRef.current,
                chunk.startAddress,
                chunk.regs,
                `批量写 FC10 (${chunk.items.length} 项)`
              );
            } else {
              await mgr.writeSingle(
                slaveRef.current,
                chunk.func,
                chunk.startAddress,
                chunk.regs[0],
                `批量写 FC06 (${chunk.items[0].reg.name})`
              );
            }
            setDirtyIds((prev) => {
              const next = new Set(prev);
              for (const it of chunk.items) next.delete(it.reg.id);
              return next;
            });
            okCount += chunk.items.length;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            for (const it of chunk.items) {
              markRegError(it.reg.id, msg);
              errCount++;
            }
          }
        }
        showToast(`批量写入完成：成功 ${okCount} 项${errCount > 0 ? `，失败 ${errCount} 项` : ''}`);
        const readableWritten = regs.filter((r) => r.access === 'rw');
        if (readableWritten.length > 0) {
          await handleBatchRead(readableWritten, true);
        }
      } finally {
        setBusy(false);
      }
    },
    [serialState.connected, draftInputs, markRegError, handleBatchRead, showToast]
  );

  const handleQuickModeWrite = async (address: number, value: number, label: string) => {
    const mgr = managerRef.current;
    if (!mgr || !serialState.connected) return;
    setBusy(true);
    try {
      await mgr.writeSingle(slaveRef.current, 6, address, value, label);
      showToast(`已发送：${label}`);
    } catch (err) {
      showToast(`${label} 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  // 定时轮询循环
  useEffect(() => {
    if (!polling || !serialState.connected) return;
    let cancelled = false;

    const tick = async () => {
      if (cancelled || pollRunningRef.current) return;
      pollRunningRef.current = true;
      try {
        await handleBatchRead(pollTargetsRef.current, true);
      } finally {
        pollRunningRef.current = false;
      }
    };

    void tick();
    const timer = setInterval(() => {
      void tick();
    }, pollIntervalMs);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [polling, serialState.connected, pollIntervalMs, handleBatchRead]);

  const handleTogglePolling = (targets: RegisterDef[]) => {
    if (polling) {
      setPolling(false);
      showToast('已停止定时轮询');
    } else {
      pollTargetsRef.current = targets;
      setPolling(true);
      showToast(`已启动定时轮询（${targets.length} 项，周期 ${pollIntervalMs}ms）`);
    }
  };

  const handleTabChange = (tab: ActiveTab) => {
    setActiveTab(tab);
    if (tab === 'logs') {
      setParseFailCount(0);
    }
  };

  return (
    <div className="app-shell">
      <TopBar
        activeTab={activeTab}
        onTabChange={handleTabChange}
        serialState={serialState}
        slaveAddress={slaveAddress}
        onSlaveAddressChange={setSlaveAddress}
        onSerialParamChange={(p) => managerRef.current?.updateSerialParams(p)}
        onConnectSerial={() => void handleConnectSerial()}
        onConnectMock={() => void handleConnectMock()}
        onDisconnect={() => void handleDisconnect()}
        parseFailCount={parseFailCount}
        protocolName={config.protocolName}
      />

      {activeTab === 'workbench' && (
        <WorkbenchView
          config={config}
          connected={serialState.connected}
          values={values}
          draftInputs={draftInputs}
          dirtyIds={dirtyIds}
          selectedIds={selectedIds}
          polling={polling}
          pollIntervalMs={pollIntervalMs}
          busy={busy}
          onDraftChange={(id, val) => {
            setDraftInputs((prev) => ({ ...prev, [id]: val }));
            setDirtyIds((prev) => new Set(prev).add(id));
          }}
          onToggleSelect={(id) => {
            setSelectedIds((prev) => {
              const next = new Set(prev);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            });
          }}
          onSelectMany={(ids, select) => {
            setSelectedIds((prev) => {
              const next = new Set(prev);
              for (const id of ids) {
                if (select) next.add(id);
                else next.delete(id);
              }
              return next;
            });
          }}
          onReadSingle={handleReadSingle}
          onWriteSingle={handleWriteSingle}
          onBatchRead={(regs) => handleBatchRead(regs, false)}
          onBatchWriteDirty={handleBatchWriteDirty}
          onTogglePolling={handleTogglePolling}
          onPollIntervalChange={setPollIntervalMs}
          onQuickModeWrite={handleQuickModeWrite}
        />
      )}

      {activeTab === 'config' && (
        <ConfigEditorView
          config={config}
          onConfigChange={handleConfigChange}
          onResetDefault={handleResetDefault}
          onNotify={showToast}
        />
      )}

      {activeTab === 'logs' && (
        <LogMonitorView
          logs={logs}
          packets={packets}
          connected={serialState.connected}
          onClearLogs={() => {
            setLogs([]);
            setParseFailCount(0);
          }}
          onClearPackets={() => setPackets([])}
          onSendRawText={async (text) => {
            try {
              await managerRef.current?.sendRawText(text);
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
            }
          }}
        />
      )}

      {toast && <div className="status-toast">{toast}</div>}
    </div>
  );
}

export default App;
