import { Activity, Bluetooth, Cpu, KeyRound, Lock, Plug, PlugZap, Settings2, ShieldCheck, Terminal, Unlock, Upload } from 'lucide-react';
import { ModbusAuthRole, type DeviceAuthStatus } from '../core/modbusAuth';
import type { SerialConnectionState } from '../types/serial';

export type ActiveTab = 'workbench' | 'ymodem' | 'config' | 'logs';

interface TopBarProps {
  activeTab: ActiveTab;
  onTabChange: (tab: ActiveTab) => void;
  serialState: SerialConnectionState;
  slaveAddress: number;
  onSlaveAddressChange: (addr: number) => void;
  onSerialParamChange: (partial: Partial<SerialConnectionState>) => void;
  onConnectSerial: () => void;
  onConnectBluetooth: () => void;
  onConnectMock: () => void;
  onDisconnect: () => void;
  parseFailCount: number;
  isLocal: boolean;
  canEditConfig: boolean;
  onRequestUnlockConfig: () => void;
  onLockConfig: () => void;
  relayRunning?: boolean;
  relayPort?: number;
  relayClientCount?: number;
  protocolName: string;
  ymodemActive?: boolean;
  ymodemPercent?: number;
  isBleMode?: boolean;
  deviceAuthStatus?: DeviceAuthStatus | null;
  onOpenDeviceAuth?: () => void;
}

const BAUD_RATES = [4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

export function TopBar({
  activeTab,
  onTabChange,
  serialState,
  slaveAddress,
  onSlaveAddressChange,
  onSerialParamChange,
  onConnectSerial,
  onConnectBluetooth,
  onConnectMock,
  onDisconnect,
  parseFailCount,
  isLocal,
  canEditConfig,
  onRequestUnlockConfig,
  onLockConfig,
  relayRunning = false,
  relayPort = 19000,
  relayClientCount = 0,
  protocolName,
  ymodemActive = false,
  ymodemPercent = 0,
  isBleMode = false,
  deviceAuthStatus = null,
  onOpenDeviceAuth,
}: TopBarProps) {
  const showSerialParams = !isBleMode;
  const dotClass = !serialState.connected
    ? 'brand-dot'
    : serialState.mode === 'mock'
      ? 'brand-dot mock'
      : 'brand-dot online';

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand" title={protocolName}>
          <span className={dotClass} />
          {isBleMode ? <Bluetooth size={16} /> : <Cpu size={16} />}
          <span>{isBleMode ? '无感蓝牙工作台' : 'Modbus 串口工作台'}</span>
        </div>

        <nav className="nav-tabs">
          <button
            className={`nav-tab ${activeTab === 'workbench' ? 'active' : ''}`}
            onClick={() => onTabChange('workbench')}
          >
            <Activity size={14} />
            {isBleMode ? '无感蓝牙' : '工作台'}
          </button>
          {!isBleMode && (
            <button
              className={`nav-tab ${activeTab === 'ymodem' ? 'active' : ''}`}
              onClick={() => onTabChange('ymodem')}
            >
              <Upload size={14} />
              YMODEM 升级
              {ymodemActive && <span className="badge-relay-live">{ymodemPercent}%</span>}
            </button>
          )}
          {canEditConfig && !isBleMode && (
            <button
              className={`nav-tab ${activeTab === 'config' ? 'active' : ''}`}
              onClick={() => onTabChange('config')}
            >
              <Settings2 size={14} />
              协议配置
            </button>
          )}
          <button
            className={`nav-tab ${activeTab === 'logs' ? 'active' : ''}`}
            onClick={() => onTabChange('logs')}
          >
            <Terminal size={14} />
            {isBleMode ? '蓝牙报文' : '串口日志与报文'}
            {relayRunning && (
              <span
                className="badge-relay-live"
                title={`日志转发运行中：端口 ${relayPort}，当前 ${relayClientCount} 个监听客户端`}
              >
                :{relayPort}
              </span>
            )}
            {parseFailCount > 0 && <span className="badge-count">{parseFailCount}</span>}
          </button>
        </nav>

        {!isLocal && !isBleMode &&
          (!canEditConfig ? (
            <button
              className="btn btn-xs auth-pill"
              onClick={onRequestUnlockConfig}
              title="线上模式默认隐藏协议配置，点击输入管理口令解锁"
            >
              <Lock size={12} />
            </button>
          ) : (
            <button
              className="btn btn-xs auth-pill unlocked"
              onClick={onLockConfig}
              title="当前已临时解锁协议配置权限，点击重新锁定"
            >
              <Unlock size={12} />
              锁定配置
            </button>
          ))}
      </div>

      <div className="topbar-right">
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text-muted)' }}>
          从机
          <input
            type="number"
            min={0}
            max={255}
            className="input input-sm mono"
            style={{ width: 58 }}
            value={slaveAddress}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (!Number.isNaN(v) && v >= 0 && v <= 255) onSlaveAddressChange(v);
            }}
            title="从机地址 (1-247，0=广播，255=通配)"
          />
        </label>

        {showSerialParams && (
          <>
            <select
              className="select select-sm mono topbar-serial-param"
              disabled={serialState.connected}
              value={serialState.baudRate}
              onChange={(e) => onSerialParamChange({ baudRate: Number(e.target.value) })}
              title="波特率"
            >
              {BAUD_RATES.map((b) => (
                <option key={b} value={b}>
                  {b} bps
                </option>
              ))}
            </select>

            <select
              className="select select-sm mono topbar-serial-param"
              disabled={serialState.connected}
              value={serialState.parity}
              onChange={(e) =>
                onSerialParamChange({ parity: e.target.value as SerialConnectionState['parity'] })
              }
              title="校验位"
            >
              <option value="none">8N1</option>
              <option value="even">8E1</option>
              <option value="odd">8O1</option>
            </select>
          </>
        )}

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text-muted)' }}>
          超时
          <input
            type="number"
            min={100}
            max={5000}
            step={100}
            className="input input-sm mono"
            style={{ width: 64 }}
            value={serialState.timeoutMs}
            onChange={(e) => onSerialParamChange({ timeoutMs: Math.max(100, Number(e.target.value) || 600) })}
          />
          ms
        </label>

        {!serialState.connected ? (
          <div className="topbar-connect-actions">
            {!isBleMode ? (
              <button className="btn btn-primary" onClick={onConnectSerial}>
                <Plug size={14} />
                连接串口
              </button>
            ) : (
              <button
                className="btn btn-primary"
                onClick={onConnectBluetooth}
                title="通过 Web Bluetooth 连接 ESP8684 蓝牙透传 (Service 0xA002)"
              >
                <Bluetooth size={14} />
                连接蓝牙
              </button>
            )}
            <button
              className="btn btn-warning"
              onClick={onConnectMock}
              title={
                isBleMode
                  ? '无硬件时模拟蓝牙通道无感充电与 PIN 认证流程'
                  : '无硬件时模拟充电桩响应与混杂日志'
              }
            >
              <PlugZap size={14} />
              模拟设备
            </button>
          </div>
        ) : (
          <div className="topbar-connect-actions">
            {onOpenDeviceAuth && (
              <button
                className={`btn btn-xs device-auth-pill ${
                  deviceAuthStatus?.role === ModbusAuthRole.L1_USER
                    ? 'is-l1'
                    : deviceAuthStatus?.role === ModbusAuthRole.L1_RECOVERY
                      ? 'is-recovery'
                      : isBleMode
                        ? 'is-locked'
                        : ''
                }`}
                onClick={onOpenDeviceAuth}
                title="查看或切换充电桩设备权限（L0 只读 / L1 PIN 认证 / 恢复密钥）"
              >
                {deviceAuthStatus?.role === ModbusAuthRole.L1_USER ? (
                  <>
                    <ShieldCheck size={12} />
                    L1 已认证
                    {deviceAuthStatus.sessionTtlS > 0 && ` (${deviceAuthStatus.sessionTtlS}s)`}
                  </>
                ) : deviceAuthStatus?.role === ModbusAuthRole.L1_RECOVERY ? (
                  <>
                    <KeyRound size={12} />
                    恢复模式
                  </>
                ) : deviceAuthStatus && !deviceAuthStatus.pinConfigured ? (
                  <>
                    <KeyRound size={12} />
                    需设 PIN
                  </>
                ) : (
                  <>
                    <Lock size={12} />
                    {isBleMode ? 'L0 只读 · 解锁' : '设备认证'}
                  </>
                )}
              </button>
            )}
            <span className="badge badge-rw topbar-port-badge" title={serialState.portLabel}>
              {serialState.portLabel}
            </span>
            <button className="btn btn-danger" onClick={onDisconnect}>
              断开
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
