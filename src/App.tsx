import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyRound, Lock, LogOut, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { ConfigEditorView } from './components/ConfigEditorView';
import { DeviceAuthModal, type DeviceAuthModalMode } from './components/DeviceAuthModal';
import { LogMonitorView } from './components/LogMonitorView';
import { TopBar, type ActiveTab } from './components/TopBar';
import { WorkbenchView } from './components/WorkbenchView';
import { CardWhitelistPanel } from './components/CardWhitelistPanel';
import { YmodemView } from './components/YmodemView';
import {
  getDefaultProtocolConfig,
  loadSavedProtocolConfig,
  saveProtocolConfig,
} from './config/defaultConfig';
import {
  isLocalEnvironment,
  loadSessionConfigUnlocked,
  saveSessionConfigUnlocked,
  verifyAdminPasscode,
} from './core/accessControl';
import type { TransportChannel } from './core/channelRouting';
import { decodeRegisterValue, encodeRegisterValue } from './core/dataCodec';
import {
  getEmptyRelayStatus,
  loadLogRelayConfig,
  LogRelayBridge,
  saveLogRelayConfig,
} from './core/logRelayClient';
import {
  getRegisterSegments,
  planBatchReadChunks,
  planBatchWriteChunks,
  type BatchWriteItem,
} from './core/modbusRtu';
import {
  BleRecoveryState,
  ModbusAuthRole,
  changePinAuthenticated,
  confirmRecoveryKeySaved,
  loginWithRecoveryKey,
  loginWithUserPin,
  logoutDeviceAuth,
  readDeviceAuthStatus,
  readEncryptedRecoveryKey,
  regenerateRecoveryKey,
  setupInitialPinAndLogin,
  type DeviceAuthSession,
  type DeviceAuthStatus,
} from './core/modbusAuth';
import {
  CARD_WL_MAX_PER_TYPE,
  bindWhitelistCard,
  clearAllWhitelistCards,
  deleteWhitelistCard,
  listWhitelistCards,
  readWhitelistStatus,
  setWhitelistBindWindow,
  type CardWhitelistEntry,
  type ParsedWhitelistCard,
} from './core/cardWhitelist';
import { stripAnsi } from './core/ansiParser';
import { formatYmodemFileNameWithMd5 } from './core/md5';
import { SerialModbusManager } from './core/serialManager';
import {
  CONSOLE_EXITED_REGEX,
  CONSOLE_MENU_END_REGEX,
  CONSOLE_MENU_REGEX,
  CONSOLE_WAITING_PROMPT_REGEX,
  YMODEM_C,
  YmodemCancelledError,
  YmodemSender,
  type YmodemTransport,
} from './core/ymodem';
import type { LogRelayConfig, LogRelayUiState } from './types/logRelay';
import type { ProtocolConfig, RegisterDef, RegisterFeedback, RegisterRuntimeValue } from './types/protocol';
import type { LogEntry, ModbusPacketEntry, SerialConnectionState } from './types/serial';
import {
  DEFAULT_YMODEM_OPTIONS,
  type YmodemEventEntry,
  type YmodemOptions,
  type YmodemProgress,
  type YmodemSelectedFile,
} from './types/ymodem';

const MAX_LOGS = 2000;
const MAX_PACKETS = 800;
const MAX_YMODEM_EVENTS = 500;

const INITIAL_YMODEM_PROGRESS: YmodemProgress = {
  stage: 'idle',
  fileName: '',
  fileSize: 0,
  bytesSent: 0,
  packetsSent: 0,
  totalPackets: 0,
  retries: 0,
  speedBps: 0,
  startedAt: null,
  elapsedMs: 0,
  message: '尚未开始传输。请选择待下发文件并连接串口。',
};

export interface AppProps {
  channel?: TransportChannel;
}

export function App({ channel = 'serial' }: AppProps) {
  const isBleMode = channel === 'ble';
  const [isLocal] = useState<boolean>(() => isLocalEnvironment());
  const [sessionUnlocked, setSessionUnlocked] = useState<boolean>(() =>
    loadSessionConfigUnlocked()
  );
  const [unlockModalOpen, setUnlockModalOpen] = useState(false);
  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcodeError, setPasscodeError] = useState<string | null>(null);
  const [verifyingPasscode, setVerifyingPasscode] = useState(false);

  const showLogRelay = isLocal && !isBleMode;
  const canEditConfig = !isBleMode && (isLocal || sessionUnlocked);

  const [config, setConfig] = useState<ProtocolConfig>(() => loadSavedProtocolConfig());
  const [activeTab, setActiveTab] = useState<ActiveTab>('workbench');
  const [slaveAddress, setSlaveAddress] = useState<number>(() => config.defaultSlaveAddress);

  const [serialState, setSerialState] = useState<SerialConnectionState>(() => ({
    connected: false,
    mode: isBleMode ? 'webble' : 'webserial',
    portLabel: '未连接',
    baudRate: config.serialDefaults.baudRate,
    dataBits: config.serialDefaults.dataBits,
    stopBits: config.serialDefaults.stopBits,
    parity: config.serialDefaults.parity,
    timeoutMs: config.serialDefaults.timeoutMs,
    frameGapMs: config.serialDefaults.frameGapMs,
  }));

  const [values, setValues] = useState<Record<string, RegisterRuntimeValue>>({});
  const [feedbacks, setFeedbacks] = useState<Record<string, RegisterFeedback>>({});
  const [draftInputs, setDraftInputs] = useState<Record<string, string>>({});
  const [dirtyIds, setDirtyIds] = useState<Set<string>>(() => new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [packets, setPackets] = useState<ModbusPacketEntry[]>([]);
  const [parseFailCount, setParseFailCount] = useState(0);

  const [relayConfig, setRelayConfig] = useState<LogRelayConfig>(() => loadLogRelayConfig());
  const [relayUi, setRelayUi] = useState<LogRelayUiState>(() => ({
    checking: true,
    available: false,
    busy: false,
    status: getEmptyRelayStatus(loadLogRelayConfig()),
    error: null,
  }));

  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [pollIntervalMs, setPollIntervalMs] = useState(1000);
  const [toast, setToast] = useState<string | null>(null);

  const [deviceAuthStatus, setDeviceAuthStatus] = useState<DeviceAuthStatus | null>(null);
  const [deviceAuthSession, setDeviceAuthSession] = useState<DeviceAuthSession | null>(null);
  const [deviceAuthModalOpen, setDeviceAuthModalOpen] = useState(false);
  const [deviceAuthModalMode, setDeviceAuthModalMode] = useState<DeviceAuthModalMode>('login');
  const [deviceAuthBusy, setDeviceAuthBusy] = useState(false);
  const [deviceAuthError, setDeviceAuthError] = useState<string | null>(null);
  const [deviceAuthNotice, setDeviceAuthNotice] = useState<string | null>(null);
  const [recoveryKeyPlain, setRecoveryKeyPlain] = useState<string | null>(null);

  const [whitelistEntries, setWhitelistEntries] = useState<CardWhitelistEntry[]>([]);
  const [whitelistLoading, setWhitelistLoading] = useState(false);
  const [whitelistLoadedOnce, setWhitelistLoadedOnce] = useState(false);
  const [whitelistError, setWhitelistError] = useState<string | null>(null);

  const bleWriteLocked =
    isBleMode && serialState.connected && deviceAuthStatus?.role !== ModbusAuthRole.L1_USER;
  const bleWriteLockedReason = !deviceAuthStatus?.pinConfigured
    ? '设备尚未设置初始蓝牙管理 PIN，请先完成首次设置并登录 L1'
    : '蓝牙通道当前为 L0 只读（或恢复模式），请先输入 6 位 PIN 完成 L1 认证后再写入';

  const [ymodemFile, setYmodemFile] = useState<YmodemSelectedFile | null>(null);
  const [ymodemAutoAppendMd5, setYmodemAutoAppendMd5] = useState(true);
  const [ymodemWireFileName, setYmodemWireFileName] = useState('');
  const [ymodemOptions, setYmodemOptions] = useState<YmodemOptions>(() => ({
    ...DEFAULT_YMODEM_OPTIONS,
  }));
  const [ymodemProgress, setYmodemProgress] = useState<YmodemProgress>(INITIAL_YMODEM_PROGRESS);
  const [ymodemEvents, setYmodemEvents] = useState<YmodemEventEntry[]>([]);
  const [ymodemTransferring, setYmodemTransferring] = useState(false);

  const managerRef = useRef<SerialModbusManager | null>(null);
  const ymodemSenderRef = useRef<YmodemSender | null>(null);
  const ymodemEventIdRef = useRef(1);
  const activeTabRef = useRef<ActiveTab>(activeTab);
  activeTabRef.current = activeTab;
  const ymodemAutoEnterRef = useRef<boolean>(ymodemOptions.autoEnterConsole);
  ymodemAutoEnterRef.current = ymodemOptions.autoEnterConsole;
  const ymodemTransferringRef = useRef<boolean>(ymodemTransferring);
  ymodemTransferringRef.current = ymodemTransferring;
  const idleConsoleTailRef = useRef('');
  const idleMenuSendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleMenuRetryTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const idleMenuCooldownUntilRef = useRef(0);
  const relayBridgeRef = useRef<LogRelayBridge | null>(null);
  const relayConfigRef = useRef<LogRelayConfig>(relayConfig);
  relayConfigRef.current = relayConfig;
  const pollTargetsRef = useRef<RegisterDef[]>([]);
  const pollRunningRef = useRef(false);
  const slaveRef = useRef(slaveAddress);
  slaveRef.current = slaveAddress;
  const feedbackSeqRef = useRef(1);
  const feedbackTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const valuesRef = useRef<Record<string, RegisterRuntimeValue>>({});

  const setRegFeedback = useCallback(
    (regIds: string[], status: RegisterFeedback['status'], changedMap?: Record<string, boolean>) => {
      const seq = feedbackSeqRef.current++;
      const now = Date.now();
      const CHANGED_HOLD_MS = 3000;

      setFeedbacks((prev) => {
        const next = { ...prev };
        for (const id of regIds) {
          const prevFb = prev[id];
          const isNewChange = Boolean(changedMap?.[id]);
          const keepPrevChange =
            (status === 'read_ok' || status === 'pending') &&
            !isNewChange &&
            prevFb?.changedUntil !== undefined &&
            prevFb.changedUntil > now;

          const changed = isNewChange || keepPrevChange;
          const changedUntil = isNewChange
            ? now + CHANGED_HOLD_MS
            : keepPrevChange
              ? prevFb?.changedUntil
              : undefined;

          next[id] = { status, changed, changedUntil, seq };
        }
        return next;
      });

      for (const id of regIds) {
        const oldTimer = feedbackTimersRef.current.get(id);
        if (oldTimer) {
          clearTimeout(oldTimer);
          feedbackTimersRef.current.delete(id);
        }
        if (status === 'read_ok' || status === 'write_ok') {
          const holdMs = changedMap?.[id] ? CHANGED_HOLD_MS : 1400;
          const timer = setTimeout(() => {
            feedbackTimersRef.current.delete(id);
            setFeedbacks((prev) => {
              const cur = prev[id];
              if (!cur) return prev;
              if (cur.seq !== seq && (!cur.changedUntil || cur.changedUntil > Date.now())) {
                return prev;
              }
              if (cur.changedUntil && cur.changedUntil > Date.now()) {
                return prev;
              }
              const next = { ...prev };
              delete next[id];
              return next;
            });
          }, holdMs);
          feedbackTimersRef.current.set(id, timer);
        }
      }
    },
    []
  );

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const durationMs = toast.length > 30 ? 6000 : 3200;
    const t = setTimeout(() => setToast(null), durationMs);
    return () => clearTimeout(t);
  }, [toast]);

  // 仅在本地调试环境初始化日志端口转发桥
  useEffect(() => {
    if (!showLogRelay) {
      setRelayUi((prev) => ({ ...prev, checking: false, available: false }));
      return;
    }

    const bridge = new LogRelayBridge(relayConfigRef.current, {
      onPushStats: ({ clientCount, forwardedCount }) => {
        setRelayUi((prev) => ({
          ...prev,
          available: true,
          error: null,
          status: {
            ...prev.status,
            clientCount,
            forwardedCount,
            lastForwardAt: Date.now(),
          },
        }));
      },
      onPushError: (message) => {
        setRelayUi((prev) => ({
          ...prev,
          error: message,
        }));
      },
    });
    relayBridgeRef.current = bridge;

    return () => {
      bridge.dispose();
      relayBridgeRef.current = null;
    };
  }, [showLogRelay]);

  const refreshRelayStatus = useCallback(async (apiBaseUrlOverride?: string) => {
    if (!showLogRelay) return;
    const bridge = relayBridgeRef.current;
    if (!bridge) return;
    const targetApiUrl = apiBaseUrlOverride ?? relayConfigRef.current.apiBaseUrl;
    const res = await bridge.fetchStatus(targetApiUrl);
    if (res.available && res.status) {
      bridge.setActive(res.status.running);
      setRelayUi((prev) => ({
        ...prev,
        checking: false,
        available: true,
        status: res.status!,
        error: res.status!.lastError ?? null,
      }));
    } else {
      bridge.setActive(false);
      setRelayUi((prev) => ({
        ...prev,
        checking: false,
        available: false,
        status: { ...prev.status, running: false, clientCount: 0, tcpClientCount: 0, httpClientCount: 0 },
        error: res.error,
      }));
    }
  }, [showLogRelay]);

  useEffect(() => {
    relayBridgeRef.current?.setConfig(relayConfig);
  }, [relayConfig]);

  useEffect(() => {
    if (!showLogRelay) return;
    setRelayUi((prev) => ({ ...prev, checking: true }));
    void refreshRelayStatus(relayConfig.apiBaseUrl);
  }, [showLogRelay, relayConfig.apiBaseUrl, refreshRelayStatus]);

  useEffect(() => {
    if (!showLogRelay) return;
    if (activeTab !== 'logs' && !relayUi.status.running) return;
    void refreshRelayStatus();
    const timer = setInterval(() => {
      void refreshRelayStatus();
    }, 2500);
    return () => clearInterval(timer);
  }, [showLogRelay, activeTab, relayUi.status.running, refreshRelayStatus]);

  const handleRelayConfigChange = useCallback(
    (partial: Partial<LogRelayConfig>) => {
      setRelayConfig((prev) => {
        const next: LogRelayConfig = { ...prev, ...partial };
        saveLogRelayConfig(next);
        relayBridgeRef.current?.setConfig(next);
        return next;
      });
    },
    []
  );

  const handleStartRelay = useCallback(
    async (overrideConfig?: LogRelayConfig) => {
      const bridge = relayBridgeRef.current;
      if (!bridge) return;
      const cfg = overrideConfig ?? relayConfigRef.current;
      if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
        showToast('端口号必须是 1–65535 之间的整数');
        return;
      }

      setRelayUi((prev) => ({ ...prev, busy: true, error: null }));
      try {
        const status = await bridge.start(cfg);
        setRelayUi({
          checking: false,
          available: true,
          busy: false,
          status,
          error: null,
        });
        showToast(`日志转发已开启：${status.host}:${status.port}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setRelayUi((prev) => ({ ...prev, busy: false, error: msg }));
        showToast(`开启日志转发失败：${msg}`);
      }
    },
    [showToast]
  );

  const handleStopRelay = useCallback(async () => {
    const bridge = relayBridgeRef.current;
    if (!bridge) return;
    setRelayUi((prev) => ({ ...prev, busy: true, error: null }));
    try {
      const status = await bridge.stop(relayConfigRef.current.apiBaseUrl);
      setRelayUi((prev) => ({
        ...prev,
        checking: false,
        available: true,
        busy: false,
        status,
        error: null,
      }));
      showToast('已停止日志端口转发');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRelayUi((prev) => ({ ...prev, busy: false, error: msg }));
      showToast(`停止日志转发失败：${msg}`);
    }
  }, [showToast]);

  const handleClearRelayBuffer = useCallback(async () => {
    const bridge = relayBridgeRef.current;
    if (!bridge) return;
    try {
      const status = await bridge.clearRemoteBuffer(relayConfigRef.current.apiBaseUrl);
      setRelayUi((prev) => ({ ...prev, status }));
      showToast('已清空转发缓存日志');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }, [showToast]);

  // 初始化串口管理器
  useEffect(() => {
    const clearIdleMenuTimers = () => {
      if (idleMenuSendTimerRef.current !== null) {
        clearTimeout(idleMenuSendTimerRef.current);
        idleMenuSendTimerRef.current = null;
      }
      if (idleMenuRetryTimerRef.current !== null) {
        clearInterval(idleMenuRetryTimerRef.current);
        idleMenuRetryTimerRef.current = null;
      }
    };

    const appendYmodemEvent = (level: YmodemEventEntry['level'], message: string) => {
      setYmodemEvents((prev) => {
        const entry: YmodemEventEntry = {
          id: ymodemEventIdRef.current++,
          timestamp: Date.now(),
          level,
          message,
        };
        const next = [...prev, entry];
        return next.length > MAX_YMODEM_EVENTS ? next.slice(next.length - MAX_YMODEM_EVENTS) : next;
      });
    };

    const mgr = new SerialModbusManager({
      onStateChange: (st) => {
        setSerialState(st);
        if (!st.connected) {
          setPolling(false);
          clearIdleMenuTimers();
          idleConsoleTailRef.current = '';
          setDeviceAuthStatus(null);
          setDeviceAuthSession(null);
          setDeviceAuthModalOpen(false);
          setDeviceAuthError(null);
          setDeviceAuthNotice(null);
          setRecoveryKeyPlain(null);
          setWhitelistEntries([]);
          setWhitelistLoadedOnce(false);
          setWhitelistError(null);
        }
      },
      onLog: (entry) => {
        setLogs((prev) => {
          const next = [...prev, entry];
          return next.length > MAX_LOGS ? next.slice(next.length - MAX_LOGS) : next;
        });
        relayBridgeRef.current?.enqueue(entry);
        if (entry.source === 'parse_fail') {
          setParseFailCount((c) => c + 1);
        }

        // 在「YMODEM 升级」页签待机时，若开启了自动响应菜单，则检测到 SerialConsole 菜单即自动发 '1' 留住升级窗口
        if (
          entry.source === 'device' &&
          activeTabRef.current === 'ymodem' &&
          ymodemAutoEnterRef.current &&
          !ymodemTransferringRef.current &&
          !mgr.isRawSessionActive()
        ) {
          // 收到独立 'C' 握手字节说明主板已在等待 YMODEM，立即停止待机补发
          if (entry.rawBytes.length > 0 && entry.rawBytes.every((b) => b === YMODEM_C)) {
            clearIdleMenuTimers();
            idleConsoleTailRef.current = '';
            return;
          }

          const clean = stripAnsi(entry.text).replace(/\0/g, '');
          idleConsoleTailRef.current = (idleConsoleTailRef.current + clean).slice(-1024);

          if (CONSOLE_WAITING_PROMPT_REGEX.test(idleConsoleTailRef.current)) {
            clearIdleMenuTimers();
            idleConsoleTailRef.current = '';
            appendYmodemEvent('rx', '主板已进入 YMODEM 等待接收状态，点击「开始 YMODEM 下发」即可立即传输');
            return;
          }

          if (CONSOLE_EXITED_REGEX.test(clean)) {
            clearIdleMenuTimers();
            idleConsoleTailRef.current = '';
            idleMenuCooldownUntilRef.current = 0;
            return;
          }

          if (Date.now() < idleMenuCooldownUntilRef.current) {
            return;
          }

          const scheduleIdleSend = (delayMs: number) => {
            if (idleMenuSendTimerRef.current !== null) {
              clearTimeout(idleMenuSendTimerRef.current);
            }
            idleMenuSendTimerRef.current = setTimeout(() => {
              idleMenuSendTimerRef.current = null;
              if (
                activeTabRef.current !== 'ymodem' ||
                !ymodemAutoEnterRef.current ||
                ymodemTransferringRef.current ||
                mgr.isRawSessionActive() ||
                !mgr.getState().connected
              ) {
                return;
              }
              idleMenuCooldownUntilRef.current = Date.now() + 2500;
              idleConsoleTailRef.current = '';
              let attempts = 1;
              appendYmodemEvent('tx', "待机检测到主板 SerialConsole 菜单，自动发送 '1' 进入升级等待状态");
              showToast("检测到主板升级菜单，已自动发送 '1' 进入 YMODEM 等待状态");
              void mgr.sendRawText('1').catch(() => {});

              if (idleMenuRetryTimerRef.current !== null) {
                clearInterval(idleMenuRetryTimerRef.current);
              }
              idleMenuRetryTimerRef.current = setInterval(() => {
                if (
                  attempts >= 4 ||
                  activeTabRef.current !== 'ymodem' ||
                  !ymodemAutoEnterRef.current ||
                  ymodemTransferringRef.current ||
                  mgr.isRawSessionActive() ||
                  !mgr.getState().connected
                ) {
                  clearIdleMenuTimers();
                  return;
                }
                attempts++;
                appendYmodemEvent('tx', `主板尚未回应，待机补发 '1' (第 ${attempts}/4 次)`);
                void mgr.sendRawText('1').catch(() => {});
              }, 400);
            }, delayMs);
          };

          if (CONSOLE_MENU_END_REGEX.test(idleConsoleTailRef.current)) {
            scheduleIdleSend(45);
          } else if (CONSOLE_MENU_REGEX.test(idleConsoleTailRef.current) && idleMenuSendTimerRef.current === null) {
            scheduleIdleSend(120);
          }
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
      clearIdleMenuTimers();
      void ymodemSenderRef.current?.cancel('应用关闭');
      void mgr.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleConfigChange = (next: ProtocolConfig) => {
    if (!canEditConfig) {
      showToast('当前无协议配置修改权限，请先验证管理员口令');
      return;
    }
    setConfig(next);
    saveProtocolConfig(next);
  };

  const handleResetDefault = () => {
    if (!canEditConfig) {
      showToast('当前无协议配置修改权限，请先验证管理员口令');
      return;
    }
    const def = getDefaultProtocolConfig();
    handleConfigChange(def);
    setSlaveAddress(def.defaultSlaveAddress);
    showToast('已恢复默认 aevac_rtx5 协议配置');
  };

  const handleOpenUnlockModal = () => {
    setPasscodeInput('');
    setPasscodeError(null);
    setUnlockModalOpen(true);
  };

  const handleVerifyPasscode = async () => {
    if (!passcodeInput.trim()) {
      setPasscodeError('请输入管理口令');
      return;
    }
    setVerifyingPasscode(true);
    setPasscodeError(null);
    try {
      const ok = await verifyAdminPasscode(passcodeInput);
      if (!ok) {
        setPasscodeError('口令不正确，请重试');
        return;
      }
      saveSessionConfigUnlocked(true);
      setSessionUnlocked(true);
      setUnlockModalOpen(false);
      setPasscodeInput('');
      setActiveTab('config');
      showToast('已解锁协议配置权限（仅本次会话有效）');
    } finally {
      setVerifyingPasscode(false);
    }
  };

  const handleLockConfig = () => {
    saveSessionConfigUnlocked(false);
    setSessionUnlocked(false);
    if (activeTab === 'config') {
      setActiveTab('workbench');
    }
    showToast('已锁定协议配置权限');
  };

  useEffect(() => {
    if (isBleMode && (activeTab === 'ymodem' || activeTab === 'config')) {
      setActiveTab('workbench');
    }
  }, [isBleMode, activeTab]);

  // 本地 1 秒倒计时刷新会话 TTL / 锁定 / 首次激活窗口展示
  useEffect(() => {
    if (!serialState.connected || !deviceAuthStatus) return;
    const hasTimer =
      deviceAuthStatus.sessionTtlS > 0 ||
      deviceAuthStatus.lockoutRemainS > 0 ||
      deviceAuthStatus.setupRemainS > 0;
    if (!hasTimer) return;
    const timer = setInterval(() => {
      setDeviceAuthStatus((prev) => {
        if (!prev) return prev;
        const nextTtl = Math.max(0, prev.sessionTtlS - 1);
        const nextLock = Math.max(0, prev.lockoutRemainS - 1);
        const nextSetup = Math.max(0, prev.setupRemainS - 1);
        const expiredSession = prev.sessionTtlS > 0 && nextTtl === 0;
        if (expiredSession) {
          setDeviceAuthSession(null);
          setWhitelistEntries([]);
          setWhitelistLoadedOnce(false);
        }
        return {
          ...prev,
          role: expiredSession ? ModbusAuthRole.L0 : prev.role,
          sessionTtlS: nextTtl,
          lockoutRemainS: nextLock,
          lockedOut: nextLock > 0,
          setupRemainS: nextSetup,
          setupWindowOpen: !prev.pinConfigured && nextSetup > 0,
        };
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [
    serialState.connected,
    deviceAuthStatus?.sessionTtlS ? 1 : 0,
    deviceAuthStatus?.lockoutRemainS ? 1 : 0,
    deviceAuthStatus?.setupRemainS ? 1 : 0,
  ]);

  const refreshDeviceAuthStatus = useCallback(
    async (silent = false): Promise<DeviceAuthStatus | null> => {
      const mgr = managerRef.current;
      if (!mgr || !mgr.getState().connected) return null;
      try {
        const st = await readDeviceAuthStatus(mgr, slaveRef.current);
        setDeviceAuthStatus(st);
        if (st.role === ModbusAuthRole.L0) {
          setDeviceAuthSession(null);
        }
        return st;
      } catch (err) {
        if (!silent) {
          showToast(`读取设备认证状态失败：${err instanceof Error ? err.message : String(err)}`);
        }
        return null;
      }
    },
    [showToast]
  );

  const openDeviceAuthFlow = useCallback(
    async (preferredMode?: DeviceAuthModalMode) => {
      setDeviceAuthError(null);
      setDeviceAuthNotice(null);
      const st = (await refreshDeviceAuthStatus(true)) ?? deviceAuthStatus;
      if (preferredMode) {
        setDeviceAuthModalMode(preferredMode);
        setDeviceAuthModalOpen(true);
        return;
      }
      if (st && !st.pinConfigured) {
        setDeviceAuthModalMode('setup_init');
      } else if (st?.role === ModbusAuthRole.L1_RECOVERY) {
        setDeviceAuthModalMode('change_pin');
      } else if (st?.role === ModbusAuthRole.L1_USER) {
        if (st.recoveryState === BleRecoveryState.PENDING_SAVE && deviceAuthSession) {
          try {
            setDeviceAuthBusy(true);
            const mgr = managerRef.current;
            if (mgr) {
              const key = await readEncryptedRecoveryKey(
                mgr,
                slaveRef.current,
                deviceAuthSession.sessionSecret,
                deviceAuthSession.sessionNonce
              );
              setRecoveryKeyPlain(key);
              setDeviceAuthModalMode('recovery_save');
              setDeviceAuthModalOpen(true);
              return;
            }
          } catch (err) {
            setDeviceAuthError(err instanceof Error ? err.message : String(err));
          } finally {
            setDeviceAuthBusy(false);
          }
        }
        setDeviceAuthModalMode('change_pin');
      } else {
        setDeviceAuthModalMode('login');
      }
      setDeviceAuthModalOpen(true);
    },
    [deviceAuthSession, deviceAuthStatus, refreshDeviceAuthStatus]
  );

  const handleSetupInitialPin = async (pin: string) => {
    const mgr = managerRef.current;
    if (!mgr) return;
    setDeviceAuthBusy(true);
    setDeviceAuthError(null);
    setDeviceAuthNotice(null);
    try {
      const session = await setupInitialPinAndLogin(mgr, slaveRef.current, pin);
      setDeviceAuthStatus(session.status);
      setDeviceAuthSession(session);
      showToast('蓝牙管理 PIN 设置成功，已自动提权 L1');
      if (session.status.recoveryState === BleRecoveryState.PENDING_SAVE) {
        const key = await readEncryptedRecoveryKey(
          mgr,
          slaveRef.current,
          session.sessionSecret,
          session.sessionNonce
        );
        setRecoveryKeyPlain(key);
        setDeviceAuthModalMode('recovery_save');
      } else {
        setDeviceAuthModalOpen(false);
      }
      void refreshWhitelistCardsRef.current?.(true);
    } catch (err) {
      setDeviceAuthError(err instanceof Error ? err.message : String(err));
      await refreshDeviceAuthStatus(true);
    } finally {
      setDeviceAuthBusy(false);
    }
  };

  const handleLoginWithPin = async (pin: string) => {
    const mgr = managerRef.current;
    if (!mgr) return;
    setDeviceAuthBusy(true);
    setDeviceAuthError(null);
    setDeviceAuthNotice(null);
    try {
      const session = await loginWithUserPin(mgr, slaveRef.current, pin);
      setDeviceAuthStatus(session.status);
      setDeviceAuthSession(session);
      showToast('L1 认证成功，已解锁无感蓝牙与白名单卡管理权限');
      if (session.status.recoveryState === BleRecoveryState.PENDING_SAVE) {
        const key = await readEncryptedRecoveryKey(
          mgr,
          slaveRef.current,
          session.sessionSecret,
          session.sessionNonce
        );
        setRecoveryKeyPlain(key);
        setDeviceAuthModalMode('recovery_save');
      } else {
        setDeviceAuthModalOpen(false);
      }
      void refreshWhitelistCardsRef.current?.(true);
    } catch (err) {
      setDeviceAuthError(err instanceof Error ? err.message : String(err));
      await refreshDeviceAuthStatus(true);
    } finally {
      setDeviceAuthBusy(false);
    }
  };

  const handleLoginWithRecovery = async (rawKey: string) => {
    const mgr = managerRef.current;
    if (!mgr) return;
    setDeviceAuthBusy(true);
    setDeviceAuthError(null);
    setDeviceAuthNotice(null);
    try {
      const session = await loginWithRecoveryKey(mgr, slaveRef.current, rawKey);
      setDeviceAuthStatus(session.status);
      setDeviceAuthSession(session);
      setDeviceAuthNotice('恢复密钥验证通过。请立即设置新的 6 位 PIN（完成后旧恢复密钥将自动清除）。');
      setDeviceAuthModalMode('change_pin');
    } catch (err) {
      setDeviceAuthError(err instanceof Error ? err.message : String(err));
      await refreshDeviceAuthStatus(true);
    } finally {
      setDeviceAuthBusy(false);
    }
  };

  const handleConfirmRecoverySaved = async () => {
    const mgr = managerRef.current;
    if (!mgr) return;
    setDeviceAuthBusy(true);
    setDeviceAuthError(null);
    try {
      const st = await confirmRecoveryKeySaved(mgr, slaveRef.current);
      setDeviceAuthStatus(st);
      setRecoveryKeyPlain(null);
      setDeviceAuthModalOpen(false);
      showToast('已确认保存恢复密钥，可开始配置无感蓝牙');
    } catch (err) {
      setDeviceAuthError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeviceAuthBusy(false);
    }
  };

  const handleRegenerateRecovery = async () => {
    const mgr = managerRef.current;
    if (!mgr || !deviceAuthSession) return;
    if (!window.confirm('重新生成恢复密钥将立即作废旧恢复密钥，确认继续？')) {
      return;
    }
    setDeviceAuthBusy(true);
    setDeviceAuthError(null);
    setDeviceAuthNotice(null);
    try {
      const { recoveryKey, status } = await regenerateRecoveryKey(
        mgr,
        slaveRef.current,
        deviceAuthSession.sessionSecret,
        deviceAuthSession.sessionNonce
      );
      setDeviceAuthStatus(status);
      setRecoveryKeyPlain(recoveryKey);
      setDeviceAuthModalMode('recovery_save');
      setDeviceAuthModalOpen(true);
      showToast('已生成新的恢复密钥，请妥善保存');
    } catch (err) {
      showToast(`重新生成恢复密钥失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeviceAuthBusy(false);
    }
  };

  const handleChangePin = async (newPin: string) => {
    const mgr = managerRef.current;
    if (!mgr || !deviceAuthSession) return;
    const wasRecovery = deviceAuthStatus?.role === ModbusAuthRole.L1_RECOVERY;
    setDeviceAuthBusy(true);
    setDeviceAuthError(null);
    try {
      const st = await changePinAuthenticated(
        mgr,
        slaveRef.current,
        newPin,
        deviceAuthSession.sessionSecret,
        deviceAuthSession.sessionNonce
      );
      setDeviceAuthStatus(st);
      setDeviceAuthSession(null);
      setRecoveryKeyPlain(null);
      setDeviceAuthModalMode('login');
      setDeviceAuthNotice(
        wasRecovery
          ? '新 PIN 已生效，旧恢复密钥已清除！请用新 PIN 登录一次以生成新的恢复密钥。'
          : '新 PIN 已生效，当前会话已退回 L0，请用新 PIN 重新登录。'
      );
      showToast('PIN 修改成功，请用新 PIN 重新登录');
    } catch (err) {
      setDeviceAuthError(err instanceof Error ? err.message : String(err));
      await refreshDeviceAuthStatus(true);
    } finally {
      setDeviceAuthBusy(false);
    }
  };

  const handleLogoutDeviceAuth = async () => {
    const mgr = managerRef.current;
    if (!mgr) return;
    setDeviceAuthBusy(true);
    try {
      const st = await logoutDeviceAuth(mgr, slaveRef.current);
      setDeviceAuthStatus(st);
      setDeviceAuthSession(null);
      setRecoveryKeyPlain(null);
      setWhitelistEntries([]);
      setWhitelistLoadedOnce(false);
      setWhitelistError(null);
      showToast('已退出 L1 认证，回到 L0 只读状态');
    } catch (err) {
      showToast(`退出认证失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeviceAuthBusy(false);
    }
  };

  const runBlePostConnectFlow = async () => {
    const st = await refreshDeviceAuthStatus(true);
    if (st) {
      if (!st.pinConfigured) {
        setDeviceAuthError(null);
        setDeviceAuthNotice(null);
        setDeviceAuthModalMode('setup_init');
        setDeviceAuthModalOpen(true);
      } else if (st.role === ModbusAuthRole.L0) {
        setDeviceAuthError(null);
        setDeviceAuthNotice(null);
        setDeviceAuthModalMode('login');
        setDeviceAuthModalOpen(true);
      }
    }
    const bleReadable = config.registers.filter(
      (r) => r.transports?.includes('ble') && r.access !== 'wo'
    );
    if (bleReadable.length > 0) {
      void handleBatchRead(bleReadable, true);
    }
  };

  const handleConnectSerial = async () => {
    try {
      await managerRef.current?.connectWebSerial();
      showToast('串口连接成功');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConnectBluetooth = async () => {
    try {
      await managerRef.current?.connectWebBluetooth();
      showToast('蓝牙连接成功（已开放无感蓝牙、白名单卡管理与认证区）');
      await runBlePostConnectFlow();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConnectMock = async () => {
    try {
      if (isBleMode) {
        await managerRef.current?.connectMock('ble');
        showToast('已启动 Mock 虚拟蓝牙桩（无感蓝牙、白名单卡与 PIN 认证仿真）');
        await runBlePostConnectFlow();
      } else {
        await managerRef.current?.connectMock('serial');
        showToast('已启动 Mock 虚拟设备（含混杂日志仿真）');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDisconnect = async () => {
    setPolling(false);
    await managerRef.current?.disconnect();
  };

  const applyReadRegs = useCallback(
    (reg: RegisterDef, rawRegs: number[]) => {
      const decoded = decodeRegisterValue(reg, rawRegs);
      const prevVal = valuesRef.current[reg.id];
      const changed = Boolean(prevVal && prevVal.rawHex !== decoded.rawHex);
      const nextVal: RegisterRuntimeValue = {
        rawRegs,
        rawHex: decoded.rawHex,
        displayValue: decoded.displayValue,
        editValue: decoded.editValue,
        updatedAt: Date.now(),
      };
      valuesRef.current[reg.id] = nextVal;

      setValues((prev) => ({
        ...prev,
        [reg.id]: nextVal,
      }));
      setRegFeedback([reg.id], 'read_ok', { [reg.id]: changed });
      // 若用户未手动编辑该行，则同步更新输入框
      setDirtyIds((dirty) => {
        if (!dirty.has(reg.id)) {
          setDraftInputs((prevDraft) => ({ ...prevDraft, [reg.id]: decoded.editValue }));
        }
        return dirty;
      });
    },
    [setRegFeedback]
  );

  const markRegError = useCallback(
    (regId: string, error: string) => {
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
      setRegFeedback([regId], 'error');
    },
    [setRegFeedback]
  );

  const handleReadSingle = useCallback(
    async (reg: RegisterDef) => {
      const mgr = managerRef.current;
      if (!mgr || !serialState.connected) return;
      setRegFeedback([reg.id], 'pending');
      try {
        const segments = getRegisterSegments(reg);
        const allRegs: number[] = [];
        for (let idx = 0; idx < segments.length; idx++) {
          const seg = segments[idx];
          const segLabel =
            segments.length > 1
              ? `读 ${reg.name} [${idx + 1}/${segments.length}] (${seg.code ?? seg.address})`
              : `读 ${reg.name} (${reg.code ?? reg.address})`;
          const res = await mgr.readRegisters(
            slaveRef.current,
            reg.readFunc ?? 3,
            seg.address,
            seg.length,
            segLabel
          );
          if (!res.registers) {
            throw new Error('响应缺少寄存器数据');
          }
          allRegs.push(...res.registers);
        }
        applyReadRegs(reg, allRegs);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        markRegError(reg.id, msg);
        showToast(`读取 ${reg.name} 失败：${msg}`);
      }
    },
    [serialState.connected, applyReadRegs, markRegError, setRegFeedback, showToast]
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

      const accum = new Map<
        string,
        { reg: RegisterDef; regs: number[]; received: Set<number>; segmentCount: number; failed: boolean }
      >();

      try {
        for (const chunk of chunks) {
          setRegFeedback(
            chunk.registers.map((r) => r.id),
            'pending'
          );
          try {
            const res = await mgr.readRegisters(
              slaveRef.current,
              chunk.func,
              chunk.startAddress,
              chunk.quantity,
              `批量读 ${chunk.registers.length} 项 (${chunk.registers[0].name}...)`
            );
            if (res.registers) {
              for (const slice of chunk.slices) {
                let state = accum.get(slice.reg.id);
                if (!state) {
                  state = {
                    reg: slice.reg,
                    regs: new Array<number>(slice.reg.length).fill(0),
                    received: new Set<number>(),
                    segmentCount: slice.segmentCount,
                    failed: false,
                  };
                  accum.set(slice.reg.id, state);
                }
                if (state.failed) continue;

                const segRegs = res.registers.slice(slice.chunkOffset, slice.chunkOffset + slice.length);
                for (let k = 0; k < segRegs.length; k++) {
                  state.regs[slice.targetOffset + k] = segRegs[k];
                }
                state.received.add(slice.segmentIndex);

                if (state.received.size === state.segmentCount) {
                  applyReadRegs(state.reg, state.regs);
                  okCount++;
                }
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            for (const slice of chunk.slices) {
              let state = accum.get(slice.reg.id);
              if (!state) {
                state = {
                  reg: slice.reg,
                  regs: [],
                  received: new Set<number>(),
                  segmentCount: slice.segmentCount,
                  failed: false,
                };
                accum.set(slice.reg.id, state);
              }
              if (!state.failed) {
                state.failed = true;
                markRegError(slice.reg.id, msg);
                errCount++;
              }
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
    [applyReadRegs, markRegError, setRegFeedback, showToast]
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
      setRegFeedback([reg.id], 'pending');
      try {
        const segments = getRegisterSegments(reg);
        const valueSummary = rawInput === '' ? '(空)' : rawInput;
        let offset = 0;
        for (let idx = 0; idx < segments.length; idx++) {
          const seg = segments[idx];
          const segRegs = encoded.slice(offset, offset + seg.length);
          offset += seg.length;
          const writeFc = reg.writeFunc ?? (segRegs.length > 1 ? 16 : 6);
          const segSummary =
            segments.length > 1
              ? `写 ${reg.name} [${idx + 1}/${segments.length}] (${seg.code ?? seg.address}) = ${valueSummary}`
              : `写 ${reg.name} = ${valueSummary}`;
          if (segRegs.length === 1 && writeFc !== 16) {
            await mgr.writeSingle(slaveRef.current, writeFc, seg.address, segRegs[0], segSummary);
          } else {
            await mgr.writeMultiple(slaveRef.current, seg.address, segRegs, segSummary);
          }
        }
        setDirtyIds((prev) => {
          const next = new Set(prev);
          next.delete(reg.id);
          return next;
        });
        setRegFeedback([reg.id], 'write_ok');
        showToast(`写入成功：${reg.name}`);
        if (reg.access === 'rw') {
          await handleReadSingle(reg);
          setRegFeedback([reg.id], 'write_ok');
        }
        if (reg.id === 'card_wl_clear_all' && (!isBleMode || !bleWriteLocked)) {
          void refreshWhitelistCardsRef.current?.(true);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        markRegError(reg.id, msg);
        showToast(`写入 ${reg.name} 失败：${msg}`);
        if (isBleMode && msg.includes('0x04')) {
          void refreshDeviceAuthStatus(true);
        }
      } finally {
        setBusy(false);
      }
    },
    [
      serialState.connected,
      bleWriteLocked,
      draftInputs,
      handleReadSingle,
      isBleMode,
      markRegError,
      refreshDeviceAuthStatus,
      setRegFeedback,
      showToast,
    ]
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

      const writeProgress = new Map<
        string,
        { reg: RegisterDef; done: Set<number>; total: number; failed: boolean }
      >();

      try {
        for (const chunk of chunks) {
          const ids = Array.from(new Set(chunk.items.map((it) => it.reg.id)));
          setRegFeedback(ids, 'pending');
          try {
            if (chunk.func === 16 || chunk.regs.length > 1) {
              const label =
                chunk.items.length === 1 && (chunk.items[0].segmentCount ?? 1) > 1
                  ? `批量写 FC10 (${chunk.items[0].reg.name} [${(chunk.items[0].segmentIndex ?? 0) + 1}/${chunk.items[0].segmentCount}])`
                  : `批量写 FC10 (${chunk.items.length} 项)`;
              await mgr.writeMultiple(slaveRef.current, chunk.startAddress, chunk.regs, label);
            } else {
              await mgr.writeSingle(
                slaveRef.current,
                chunk.func,
                chunk.startAddress,
                chunk.regs[0],
                `批量写 FC06 (${chunk.items[0].reg.name})`
              );
            }

            const completedIds: string[] = [];
            for (const it of chunk.items) {
              const total = it.segmentCount ?? 1;
              const segIdx = it.segmentIndex ?? 0;
              let prog = writeProgress.get(it.reg.id);
              if (!prog) {
                prog = { reg: it.reg, done: new Set<number>(), total, failed: false };
                writeProgress.set(it.reg.id, prog);
              }
              if (prog.failed) continue;
              prog.done.add(segIdx);
              if (prog.done.size === prog.total) {
                completedIds.push(it.reg.id);
                okCount++;
              }
            }
            if (completedIds.length > 0) {
              setDirtyIds((prev) => {
                const next = new Set(prev);
                for (const id of completedIds) next.delete(id);
                return next;
              });
              setRegFeedback(completedIds, 'write_ok');
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            for (const it of chunk.items) {
              let prog = writeProgress.get(it.reg.id);
              if (!prog) {
                prog = { reg: it.reg, done: new Set<number>(), total: it.segmentCount ?? 1, failed: false };
                writeProgress.set(it.reg.id, prog);
              }
              if (!prog.failed) {
                prog.failed = true;
                markRegError(it.reg.id, msg);
                errCount++;
              }
            }
          }
        }
        showToast(`批量写入完成：成功 ${okCount} 项${errCount > 0 ? `，失败 ${errCount} 项` : ''}`);
        const readableWritten = regs.filter((r) => r.access === 'rw' && !writeProgress.get(r.id)?.failed);
        if (readableWritten.length > 0) {
          await handleBatchRead(readableWritten, true);
          setRegFeedback(
            readableWritten.map((r) => r.id),
            'write_ok'
          );
        }
      } finally {
        setBusy(false);
      }
    },
    [serialState.connected, draftInputs, markRegError, handleBatchRead, setRegFeedback, showToast]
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

  const handleSelectYmodemFile = (file: YmodemSelectedFile | null, nextWireName: string) => {
    setYmodemFile(file);
    setYmodemWireFileName(nextWireName);
    setYmodemProgress(
      file
        ? {
            ...INITIAL_YMODEM_PROGRESS,
            fileName: nextWireName,
            fileSize: file.size,
            message: `已就绪：${nextWireName} (${file.size.toLocaleString()} B)，点击「开始 YMODEM 下发」等待主板握手。`,
          }
        : INITIAL_YMODEM_PROGRESS
    );
  };

  const handleYmodemAutoAppendMd5Change = (enabled: boolean) => {
    setYmodemAutoAppendMd5(enabled);
    if (ymodemFile) {
      const formatted = formatYmodemFileNameWithMd5(
        ymodemFile.originalName,
        ymodemFile.md5Hex,
        enabled,
        120
      );
      setYmodemWireFileName(formatted.wireName);
    }
  };

  const handleStartYmodemTransfer = async () => {
    const mgr = managerRef.current;
    if (!mgr || !serialState.connected) {
      showToast('请先连接串口');
      return;
    }
    if (!ymodemFile) {
      showToast('请先选择待下发的文件');
      return;
    }
    const targetName = ymodemWireFileName.trim();
    if (!targetName) {
      showToast('实际传输文件名不能为空');
      return;
    }
    if (ymodemTransferring || ymodemSenderRef.current) {
      showToast('已有 YMODEM 传输任务正在进行');
      return;
    }

    if (polling) {
      setPolling(false);
      showToast('已自动停止 Modbus 定时轮询以进行 YMODEM 文件下发');
    }

    // 清理待机菜单自动发送定时器，避免与即将启动的 YmodemSender 冲突
    if (idleMenuSendTimerRef.current !== null) {
      clearTimeout(idleMenuSendTimerRef.current);
      idleMenuSendTimerRef.current = null;
    }
    if (idleMenuRetryTimerRef.current !== null) {
      clearInterval(idleMenuRetryTimerRef.current);
      idleMenuRetryTimerRef.current = null;
    }
    idleConsoleTailRef.current = '';

    let rxListener: ((chunk: Uint8Array) => void) | null = null;
    let sender: YmodemSender | null = null;
    let releaseRaw: (() => void) | null = null;

    try {
      releaseRaw = mgr.acquireRawSession(
        (chunk) => rxListener?.(chunk),
        (reason) => {
          void sender?.cancel(reason);
        }
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
      return;
    }

    const transport: YmodemTransport = {
      write: (bytes) => mgr.sendRawBytes(bytes),
      subscribeRx: (listener) => {
        rxListener = listener;
        return () => {
          if (rxListener === listener) {
            rxListener = null;
          }
        };
      },
      onConsoleBytes: (bytes) => mgr.pushConsoleBytesToLog(bytes),
    };

    sender = new YmodemSender(transport, ymodemOptions, {
      onProgress: (p) => setYmodemProgress(p),
      onEvent: (ev) => {
        setYmodemEvents((prev) => {
          const entry: YmodemEventEntry = { ...ev, id: ymodemEventIdRef.current++ };
          const next = [...prev, entry];
          return next.length > MAX_YMODEM_EVENTS ? next.slice(next.length - MAX_YMODEM_EVENTS) : next;
        });
      },
    });

    ymodemSenderRef.current = sender;
    setYmodemTransferring(true);

    try {
      const result = await sender.sendFile(targetName, ymodemFile.data);
      if (result.stage === 'completed') {
        showToast(`YMODEM 下发完成：${targetName}`);
      } else if (result.stage === 'cancelled') {
        showToast('YMODEM 传输已取消');
      }
    } catch (err) {
      if (!(err instanceof YmodemCancelledError)) {
        showToast(`YMODEM 下发失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      releaseRaw();
      if (ymodemSenderRef.current === sender) {
        ymodemSenderRef.current = null;
      }
      setYmodemTransferring(false);
    }
  };

  const handleCancelYmodemTransfer = async () => {
    if (!ymodemSenderRef.current) return;
    await ymodemSenderRef.current.cancel('用户手动取消了 YMODEM 传输');
  };

  const handleSendConsoleChar = async (text: string, label: string) => {
    const mgr = managerRef.current;
    if (!mgr || !serialState.connected) return;
    try {
      await mgr.sendRawText(text);
      showToast(`已发送：${label}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTriggerMockMenu = () => {
    try {
      managerRef.current?.triggerMockBootMenu();
      showToast('已触发 Mock 主板 SerialConsole 上电菜单');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const ymodemPercent =
    ymodemProgress.stage === 'completed'
      ? 100
      : ymodemProgress.fileSize > 0
        ? Math.min(100, Math.round((ymodemProgress.bytesSent / ymodemProgress.fileSize) * 100))
        : 0;

  const handleTabChange = (tab: ActiveTab) => {
    if (isBleMode && (tab === 'ymodem' || tab === 'config')) {
      return;
    }
    if (tab === 'config' && !canEditConfig) {
      handleOpenUnlockModal();
      return;
    }
    setActiveTab(tab);
    if (tab === 'logs') {
      setParseFailCount(0);
    }
  };

  const refreshWhitelistCardsRef = useRef<((silent?: boolean) => Promise<void>) | null>(null);

  const syncWhitelistStatusRegs = useCallback(
    (rawRegs: number[]) => {
      const ids = [
        'card_wl_enable',
        'card_wl_bind_window',
        'card_wl_total_count',
        'card_wl_logical_count',
        'card_wl_uid_count',
        'card_wl_max_per_type',
        'card_wl_last_result',
        'card_wl_revision',
      ];
      for (let i = 0; i < ids.length && i < rawRegs.length; i++) {
        const reg = config.registers.find((r) => r.id === ids[i]);
        if (reg) {
          applyReadRegs(reg, [rawRegs[i]]);
        }
      }
    },
    [applyReadRegs, config.registers]
  );

  const handleRefreshWhitelistCards = useCallback(
    async (silent = false) => {
      const mgr = managerRef.current;
      if (!mgr || !mgr.getState().connected) return;
      setWhitelistLoading(true);
      setWhitelistError(null);
      try {
        const snap = await listWhitelistCards(mgr, slaveRef.current);
        syncWhitelistStatusRegs(snap.status.rawRegs);
        setWhitelistEntries(snap.entries);
        setWhitelistLoadedOnce(true);
        if (!silent) {
          showToast(`已查询白名单卡列表：共 ${snap.entries.length} 张`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setWhitelistError(msg);
        if (!silent) {
          showToast(`查询白名单卡列表失败：${msg}`);
        }
        if (isBleMode && msg.includes('0x04')) {
          void refreshDeviceAuthStatus(true);
        }
      } finally {
        setWhitelistLoading(false);
      }
    },
    [isBleMode, refreshDeviceAuthStatus, showToast, syncWhitelistStatusRegs]
  );

  refreshWhitelistCardsRef.current = handleRefreshWhitelistCards;

  const handleBindWhitelistCard = useCallback(
    async (card: ParsedWhitelistCard) => {
      const mgr = managerRef.current;
      if (!mgr || !mgr.getState().connected) return;
      setBusy(true);
      setWhitelistError(null);
      try {
        await bindWhitelistCard(mgr, slaveRef.current, card);
        showToast(`白名单卡绑定成功：${card.displayId}`);
        await handleRefreshWhitelistCards(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setWhitelistError(msg);
        showToast(msg);
        if (isBleMode && msg.includes('0x04')) {
          void refreshDeviceAuthStatus(true);
        }
        throw err;
      } finally {
        setBusy(false);
      }
    },
    [handleRefreshWhitelistCards, isBleMode, refreshDeviceAuthStatus, showToast]
  );

  const handleDeleteWhitelistCard = useCallback(
    async (entry: CardWhitelistEntry) => {
      const mgr = managerRef.current;
      if (!mgr || !mgr.getState().connected) return;
      setBusy(true);
      setWhitelistError(null);
      try {
        await deleteWhitelistCard(mgr, slaveRef.current, entry);
        showToast(`已删除白名单卡：${entry.displayId}`);
        await handleRefreshWhitelistCards(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setWhitelistError(msg);
        showToast(msg);
        if (isBleMode && msg.includes('0x04')) {
          void refreshDeviceAuthStatus(true);
        }
      } finally {
        setBusy(false);
      }
    },
    [handleRefreshWhitelistCards, isBleMode, refreshDeviceAuthStatus, showToast]
  );

  const handleClearAllWhitelistCards = useCallback(async () => {
    const mgr = managerRef.current;
    if (!mgr || !mgr.getState().connected) return;
    setBusy(true);
    setWhitelistError(null);
    try {
      await clearAllWhitelistCards(mgr, slaveRef.current);
      showToast('已清空全部白名单卡');
      await handleRefreshWhitelistCards(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setWhitelistError(msg);
      showToast(msg);
      if (isBleMode && msg.includes('0x04')) {
        void refreshDeviceAuthStatus(true);
      }
    } finally {
      setBusy(false);
    }
  }, [handleRefreshWhitelistCards, isBleMode, refreshDeviceAuthStatus, showToast]);

  const handleSetWhitelistBindWindow = useCallback(
    async (seconds: number) => {
      const mgr = managerRef.current;
      if (!mgr || !mgr.getState().connected) return;
      setBusy(true);
      setWhitelistError(null);
      try {
        await setWhitelistBindWindow(mgr, slaveRef.current, seconds);
        showToast(seconds > 0 ? `已开启刷卡绑定窗口 (${seconds}s)` : '已关闭刷卡绑定窗口');
        const st = await readWhitelistStatus(mgr, slaveRef.current);
        syncWhitelistStatusRegs(st.rawRegs);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setWhitelistError(msg);
        showToast(`设置刷卡绑定窗口失败：${msg}`);
        if (isBleMode && msg.includes('0x04')) {
          void refreshDeviceAuthStatus(true);
        }
      } finally {
        setBusy(false);
      }
    },
    [isBleMode, refreshDeviceAuthStatus, showToast, syncWhitelistStatusRegs]
  );

  const bleAuthBanner =
    isBleMode && serialState.connected ? (
    <div
      className={`device-auth-banner ${
        deviceAuthStatus?.role === ModbusAuthRole.L1_USER
          ? 'is-l1'
          : deviceAuthStatus && !deviceAuthStatus.pinConfigured
            ? 'is-init'
            : 'is-locked'
      }`}
    >
      <div className="device-auth-banner-info">
        {deviceAuthStatus?.role === ModbusAuthRole.L1_USER ? (
          <>
            <ShieldCheck size={16} style={{ color: '#4ade80', flexShrink: 0 }} />
            <div>
              <strong>L1 已认证</strong>
              <span>
                {' '}
                · 已解锁无感蓝牙与白名单卡管理（会话剩余 {deviceAuthStatus.sessionTtlS}s，断开自动失效）
              </span>
              {deviceAuthStatus.recoveryState === BleRecoveryState.PENDING_SAVE && (
                <span className="device-auth-pending-tag"> · 恢复密钥待保存确认</span>
              )}
            </div>
          </>
        ) : deviceAuthStatus && !deviceAuthStatus.pinConfigured ? (
          <>
            <ShieldAlert size={16} style={{ color: '#fbbf24', flexShrink: 0 }} />
            <div>
              <strong>尚未设置初始蓝牙 PIN</strong>
              <span>
                {deviceAuthStatus.setupWindowOpen
                  ? ` · 请在激活窗口内设置 6 位管理 PIN（剩余 ${deviceAuthStatus.setupRemainS}s），当前仅 L0 只读`
                  : ' · 首次激活窗口已超时，请重启充电桩或通过串口重置 PIN'}
              </span>
            </div>
          </>
        ) : deviceAuthStatus?.role === ModbusAuthRole.L1_RECOVERY ? (
          <>
            <KeyRound size={16} style={{ color: '#fbbf24', flexShrink: 0 }} />
            <div>
              <strong>恢复模式 (仅允许重置 PIN)</strong>
              <span> · 请先设置新 PIN，再以新 PIN 登录解锁无感蓝牙与白名单卡管理</span>
            </div>
          </>
        ) : (
          <>
            <Lock size={16} style={{ color: '#38bdf8', flexShrink: 0 }} />
            <div>
              <strong>蓝牙通道当前为 L0 只读</strong>
              <span>
                {' '}
                · 可读取无感蓝牙与白名单计数；查卡号明细、绑定/删除卡或修改配置前请先输入 6 位 PIN 提权
                {deviceAuthStatus?.lockedOut && deviceAuthStatus.lockoutRemainS > 0
                  ? `（锁定冷却中 ${deviceAuthStatus.lockoutRemainS}s）`
                  : ''}
              </span>
            </div>
          </>
        )}
      </div>

      <div className="device-auth-banner-actions">
        <button
          className="btn btn-xs"
          disabled={deviceAuthBusy}
          onClick={() => void refreshDeviceAuthStatus(false)}
          title="重新读取 0x0340–0x0345 设备认证状态"
        >
          <RefreshCw size={12} />
          刷新
        </button>

        {deviceAuthStatus?.role === ModbusAuthRole.L1_USER ? (
          <>
            {deviceAuthStatus.recoveryState === BleRecoveryState.PENDING_SAVE && (
              <button
                className="btn btn-xs btn-warning"
                disabled={deviceAuthBusy}
                onClick={() => void openDeviceAuthFlow()}
              >
                <KeyRound size={12} />
                查看并保存恢复密钥
              </button>
            )}
            <button
              className="btn btn-xs"
              disabled={deviceAuthBusy}
              onClick={() => void openDeviceAuthFlow('change_pin')}
            >
              修改 PIN
            </button>
            <button
              className="btn btn-xs"
              disabled={deviceAuthBusy}
              onClick={() => void handleRegenerateRecovery()}
            >
              重新生成恢复密钥
            </button>
            <button
              className="btn btn-xs btn-danger"
              disabled={deviceAuthBusy}
              onClick={() => void handleLogoutDeviceAuth()}
            >
              <LogOut size={12} />
              退出 L1
            </button>
          </>
        ) : deviceAuthStatus && !deviceAuthStatus.pinConfigured ? (
          <button
            className="btn btn-xs btn-primary"
            disabled={deviceAuthBusy}
            onClick={() => void openDeviceAuthFlow('setup_init')}
          >
            <KeyRound size={12} />
            设置初始 PIN
          </button>
        ) : deviceAuthStatus?.role === ModbusAuthRole.L1_RECOVERY ? (
          <button
            className="btn btn-xs btn-warning"
            disabled={deviceAuthBusy}
            onClick={() => void openDeviceAuthFlow('change_pin')}
          >
            设置新 PIN
          </button>
        ) : (
          <button
            className="btn btn-xs btn-primary"
            disabled={deviceAuthBusy}
            onClick={() => void openDeviceAuthFlow('login')}
          >
            <Lock size={12} />
            输入 PIN 认证
          </button>
        )}
      </div>
    </div>
  ) : null;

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
        onConnectBluetooth={() => void handleConnectBluetooth()}
        onConnectMock={() => void handleConnectMock()}
        onDisconnect={() => void handleDisconnect()}
        parseFailCount={parseFailCount}
        isLocal={isLocal}
        canEditConfig={canEditConfig}
        onRequestUnlockConfig={handleOpenUnlockModal}
        onLockConfig={handleLockConfig}
        relayRunning={showLogRelay && relayUi.status.running}
        relayPort={relayUi.status.port}
        relayClientCount={relayUi.status.clientCount}
        protocolName={config.protocolName}
        ymodemActive={ymodemTransferring}
        ymodemPercent={ymodemPercent}
        isBleMode={isBleMode}
        deviceAuthStatus={isBleMode ? deviceAuthStatus : null}
        onOpenDeviceAuth={isBleMode ? () => void openDeviceAuthFlow() : undefined}
      />

      {activeTab === 'workbench' && (
        <WorkbenchView
          config={config}
          connected={serialState.connected}
          isBleMode={isBleMode}
          writeDisabled={bleWriteLocked}
          writeDisabledReason={bleWriteLockedReason}
          authBanner={bleAuthBanner}
          sectionExtras={{
            card_whitelist_card: (
              <CardWhitelistPanel
                connected={serialState.connected}
                busy={busy || ymodemTransferring}
                isBleMode={isBleMode}
                writeDisabled={bleWriteLocked}
                writeDisabledReason={bleWriteLockedReason}
                entries={whitelistEntries}
                loading={whitelistLoading}
                loadedOnce={whitelistLoadedOnce}
                error={whitelistError}
                bindRemainingS={values['card_wl_bind_window']?.rawRegs?.[0] ?? 0}
                totalCount={values['card_wl_total_count']?.rawRegs?.[0] ?? whitelistEntries.length}
                logicalCount={values['card_wl_logical_count']?.rawRegs?.[0] ?? 0}
                uidCount={values['card_wl_uid_count']?.rawRegs?.[0] ?? 0}
                maxPerType={values['card_wl_max_per_type']?.rawRegs?.[0] ?? CARD_WL_MAX_PER_TYPE}
                onRefreshList={() => handleRefreshWhitelistCards(false)}
                onBindCard={handleBindWhitelistCard}
                onDeleteCard={handleDeleteWhitelistCard}
                onClearAll={handleClearAllWhitelistCards}
                onSetBindWindow={handleSetWhitelistBindWindow}
                onRequestAuth={isBleMode ? () => void openDeviceAuthFlow() : undefined}
              />
            ),
          }}
          values={values}
          feedbacks={feedbacks}
          draftInputs={draftInputs}
          dirtyIds={dirtyIds}
          selectedIds={selectedIds}
          polling={polling}
          pollIntervalMs={pollIntervalMs}
          busy={busy || ymodemTransferring}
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

      {!isBleMode && activeTab === 'ymodem' && (
        <YmodemView
          serialState={serialState}
          selectedFile={ymodemFile}
          autoAppendMd5={ymodemAutoAppendMd5}
          wireFileName={ymodemWireFileName}
          options={ymodemOptions}
          progress={ymodemProgress}
          events={ymodemEvents}
          logs={logs}
          transferring={ymodemTransferring}
          onSelectFile={handleSelectYmodemFile}
          onAutoAppendMd5Change={handleYmodemAutoAppendMd5Change}
          onWireFileNameChange={setYmodemWireFileName}
          onOptionsChange={(partial) => setYmodemOptions((prev) => ({ ...prev, ...partial }))}
          onStartTransfer={() => void handleStartYmodemTransfer()}
          onCancelTransfer={() => void handleCancelYmodemTransfer()}
          onClearEvents={() => setYmodemEvents([])}
          onClearLogs={() => {
            setLogs([]);
            setParseFailCount(0);
          }}
          onSendConsoleChar={(text, label) => void handleSendConsoleChar(text, label)}
          onTriggerMockMenu={handleTriggerMockMenu}
          onConnectSerial={() => void handleConnectSerial()}
          onConnectMock={() => void handleConnectMock()}
          onApplyRecommendedSerial={() => {
            managerRef.current?.updateSerialParams({
              baudRate: 115200,
              dataBits: 8,
              stopBits: 1,
              parity: 'none',
            });
            showToast('已将串口参数设为 115200 8N1');
          }}
          onNotify={showToast}
        />
      )}

      {!isBleMode && activeTab === 'config' && canEditConfig && (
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
          isBleMode={isBleMode}
          showLogRelay={showLogRelay}
          relayConfig={relayConfig}
          relayUi={relayUi}
          onRelayConfigChange={handleRelayConfigChange}
          onStartRelay={() => void handleStartRelay()}
          onStopRelay={() => void handleStopRelay()}
          onRefreshRelay={() => void refreshRelayStatus()}
          onClearRelayBuffer={() => void handleClearRelayBuffer()}
          onNotify={showToast}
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

      {isBleMode && (
        <DeviceAuthModal
          open={deviceAuthModalOpen}
          mode={deviceAuthModalMode}
          status={deviceAuthStatus}
          recoveryKeyPlain={recoveryKeyPlain}
          busy={deviceAuthBusy}
          error={deviceAuthError}
          infoNotice={deviceAuthNotice}
          onModeChange={(m) => {
            setDeviceAuthError(null);
            setDeviceAuthNotice(null);
            setDeviceAuthModalMode(m);
          }}
          onClose={() => setDeviceAuthModalOpen(false)}
          onRefreshStatus={async () => {
            await refreshDeviceAuthStatus(false);
          }}
          onSetupInitialPin={handleSetupInitialPin}
          onLoginPin={handleLoginWithPin}
          onLoginRecovery={handleLoginWithRecovery}
          onConfirmRecoverySaved={handleConfirmRecoverySaved}
          onChangePin={handleChangePin}
        />
      )}

      {!isBleMode && unlockModalOpen && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!verifyingPasscode) setUnlockModalOpen(false);
          }}
        >
          <div
            className="modal-card auth-modal-card"
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 15 }}>
              <Lock size={16} />
              <span>协议配置权限验证</span>
            </div>
            <div style={{ color: 'var(--text-muted)', fontSize: 12.5 }}>
              当前为线上只读模式。请输入管理口令以解锁「协议配置」页面；解锁状态仅在当前浏览器会话内有效，可随时手动锁定。
            </div>
            <input
              type="password"
              className="input mono"
              autoFocus
              placeholder="请输入管理口令..."
              value={passcodeInput}
              disabled={verifyingPasscode}
              onChange={(e) => {
                setPasscodeInput(e.target.value);
                if (passcodeError) setPasscodeError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleVerifyPasscode();
                if (e.key === 'Escape' && !verifyingPasscode) setUnlockModalOpen(false);
              }}
            />
            {passcodeError && <div className="log-relay-error">{passcodeError}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button
                className="btn"
                disabled={verifyingPasscode}
                onClick={() => setUnlockModalOpen(false)}
              >
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={verifyingPasscode || !passcodeInput}
                onClick={() => void handleVerifyPasscode()}
              >
                {verifyingPasscode ? '校验中...' : '解锁编辑'}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div
          className="status-toast"
          role="status"
          onClick={() => setToast(null)}
          title="点击关闭提示"
        >
          {toast}
        </div>
      )}
    </div>
  );
}

export default App;
