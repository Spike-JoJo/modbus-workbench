import { useEffect, useState } from 'react';
import { Check, Copy, Download, KeyRound, Lock, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  BleRecoveryState,
  ModbusAuthRole,
  formatRecoveryKey,
  isValidBlePin,
  isValidRecoveryKey,
  type DeviceAuthStatus,
} from '../core/modbusAuth';

export type DeviceAuthModalMode =
  | 'setup_init'
  | 'login'
  | 'recovery_login'
  | 'recovery_save'
  | 'change_pin';

interface DeviceAuthModalProps {
  open: boolean;
  mode: DeviceAuthModalMode;
  status: DeviceAuthStatus | null;
  recoveryKeyPlain: string | null;
  busy: boolean;
  error: string | null;
  infoNotice?: string | null;
  onModeChange: (mode: DeviceAuthModalMode) => void;
  onClose: () => void;
  onRefreshStatus: () => Promise<void>;
  onSetupInitialPin: (pin: string) => Promise<void>;
  onLoginPin: (pin: string) => Promise<void>;
  onLoginRecovery: (recoveryKey: string) => Promise<void>;
  onConfirmRecoverySaved: () => Promise<void>;
  onChangePin: (newPin: string) => Promise<void>;
}

function formatSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m} 分 ${s.toString().padStart(2, '0')} 秒` : `${s} 秒`;
}

export function DeviceAuthModal({
  open,
  mode,
  status,
  recoveryKeyPlain,
  busy,
  error,
  infoNotice,
  onModeChange,
  onClose,
  onRefreshStatus,
  onSetupInitialPin,
  onLoginPin,
  onLoginRecovery,
  onConfirmRecoverySaved,
  onChangePin,
}: DeviceAuthModalProps) {
  const [pinInput, setPinInput] = useState('');
  const [pinConfirm, setPinConfirm] = useState('');
  const [recoveryInput, setRecoveryInput] = useState('');
  const [localErr, setLocalErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (open) {
      setPinInput('');
      setPinConfirm('');
      setRecoveryInput('');
      setLocalErr(null);
      setCopied(false);
    }
  }, [open, mode]);

  if (!open) return null;

  const displayError = localErr ?? error;
  const setupExpired = Boolean(status && !status.pinConfigured && !status.setupWindowOpen);
  const isRecoverySession = status?.role === ModbusAuthRole.L1_RECOVERY;
  const formattedRecovery = recoveryKeyPlain ? formatRecoveryKey(recoveryKeyPlain) : '';

  const handleCopyRecovery = async () => {
    if (!formattedRecovery) return;
    try {
      await navigator.clipboard.writeText(formattedRecovery);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setLocalErr('浏览器未授权剪贴板，请手动选中并复制上方密钥');
    }
  };

  const handleDownloadRecovery = () => {
    if (!formattedRecovery) return;
    const content = [
      'AEVAC 充电桩蓝牙管理 PIN 恢复密钥',
      '====================================',
      `恢复密钥: ${formattedRecovery}`,
      `导出时间: ${new Date().toLocaleString()}`,
      '',
      '安全提示：',
      '1. 忘记 6 位管理 PIN 时，可使用此恢复密钥重置 PIN。',
      '2. 每次通过恢复密钥重置 PIN 后，旧恢复密钥会立即作废；用新 PIN 重新登录后将自动签发新的恢复密钥。',
      '3. 请妥善保管，勿泄露给他人。',
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `aevac-ble-recovery-key.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSubmitInitPin = async () => {
    setLocalErr(null);
    if (!isValidBlePin(pinInput)) {
      setLocalErr('PIN 必须为 6 位纯数字（000000–999999）');
      return;
    }
    if (pinInput !== pinConfirm) {
      setLocalErr('两次输入的 6 位 PIN 不一致');
      return;
    }
    await onSetupInitialPin(pinInput);
  };

  const handleSubmitLogin = async () => {
    setLocalErr(null);
    if (!isValidBlePin(pinInput)) {
      setLocalErr('请输入 6 位纯数字 PIN');
      return;
    }
    await onLoginPin(pinInput);
  };

  const handleSubmitRecoveryLogin = async () => {
    setLocalErr(null);
    if (!isValidRecoveryKey(recoveryInput)) {
      setLocalErr('请输入 16 位有效恢复密钥（支持带连字符，不含 0/O/1/I）');
      return;
    }
    await onLoginRecovery(recoveryInput);
  };

  const handleSubmitChangePin = async () => {
    setLocalErr(null);
    if (!isValidBlePin(pinInput)) {
      setLocalErr('新 PIN 必须为 6 位纯数字');
      return;
    }
    if (pinInput !== pinConfirm) {
      setLocalErr('两次输入的新 PIN 不一致');
      return;
    }
    await onChangePin(pinInput);
  };

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!busy && mode !== 'recovery_save') onClose();
      }}
    >
      <div className="modal-card device-auth-modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="device-auth-modal-head">
          <div className="device-auth-modal-title">
            {mode === 'recovery_save' ? (
              <ShieldCheck size={17} style={{ color: '#4ade80' }} />
            ) : mode === 'recovery_login' ? (
              <KeyRound size={17} style={{ color: '#fbbf24' }} />
            ) : (
              <Lock size={17} style={{ color: '#38bdf8' }} />
            )}
            <span>
              {mode === 'setup_init' && '首次连接 · 设置蓝牙管理 PIN'}
              {mode === 'login' && '设备安全认证 (L1 用户)'}
              {mode === 'recovery_login' && '使用恢复密钥重置 PIN'}
              {mode === 'recovery_save' && '请妥善保存恢复密钥'}
              {mode === 'change_pin' &&
                (isRecoverySession ? '重置新的 6 位蓝牙管理 PIN' : '修改蓝牙管理 PIN')}
            </span>
          </div>
          <button
            className="btn btn-xs"
            disabled={busy}
            onClick={() => void onRefreshStatus()}
            title="刷新设备认证状态"
          >
            <RefreshCw size={12} />
            刷新状态
          </button>
        </div>

        {infoNotice && <div className="device-auth-notice">{infoNotice}</div>}

        {mode === 'setup_init' && (
          <>
            {setupExpired ? (
              <div className="device-auth-warn">
                <ShieldAlert size={16} />
                <div>
                  <strong>首次激活窗口已超时（上电 10 分钟限制）</strong>
                  <div style={{ marginTop: 4 }}>
                    为防止设备长时间未激活被他人抢先设置 PIN，当前已关闭首次设密窗口。请将充电桩断电重启，或通过机内有线串口执行“重置蓝牙管理
                    PIN”后在 10 分钟内完成设置。
                  </div>
                </div>
              </div>
            ) : (
              <>
                <p className="device-auth-desc">
                  该充电桩尚未设置蓝牙管理 PIN。设置后将自动完成 L1 认证并为您生成一把<strong>一次性恢复密钥</strong>（忘记
                  PIN 时可用于重置）。
                  {status && status.setupRemainS > 0 && (
                    <span className="device-auth-countdown">
                      {' '}
                      · 激活窗口剩余 {formatSec(status.setupRemainS)}
                    </span>
                  )}
                </p>

                <label className="device-auth-field">
                  <span>设置 6 位数字 PIN</span>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    className="input mono"
                    placeholder="请输入 6 位数字"
                    autoFocus
                    disabled={busy}
                    value={pinInput}
                    onChange={(e) => {
                      setPinInput(e.target.value.replace(/\D/g, '').slice(0, 6));
                      setLocalErr(null);
                    }}
                  />
                </label>

                <label className="device-auth-field">
                  <span>再次确认 6 位数字 PIN</span>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    className="input mono"
                    placeholder="请再次输入 6 位数字"
                    disabled={busy}
                    value={pinConfirm}
                    onChange={(e) => {
                      setPinConfirm(e.target.value.replace(/\D/g, '').slice(0, 6));
                      setLocalErr(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleSubmitInitPin();
                    }}
                  />
                </label>
              </>
            )}

            {displayError && <div className="log-relay-error">{displayError}</div>}

            <div className="device-auth-actions">
              <button className="btn" disabled={busy} onClick={onClose}>
                暂不设置 (仅 L0 只读)
              </button>
              {!setupExpired && (
                <button
                  className="btn btn-primary"
                  disabled={busy || pinInput.length !== 6 || pinConfirm.length !== 6}
                  onClick={() => void handleSubmitInitPin()}
                >
                  {busy ? '设置并认证中...' : '设置 PIN 并登录'}
                </button>
              )}
            </div>
          </>
        )}

        {mode === 'login' && (
          <>
            <p className="device-auth-desc">
              蓝牙通道默认处于 <strong>L0 只读</strong>。输入 6 位管理 PIN 后，上位机将读取设备一次性随机码
              Nonce 并通过 HMAC-SHA256 完成提权（空中不传输明文 PIN），提权后可操作无感蓝牙使能、配对窗口与清空绑定。
            </p>

            {status?.lockedOut && status.lockoutRemainS > 0 && (
              <div className="device-auth-warn">
                <ShieldAlert size={16} />
                <span>防爆破锁定中，请等待 {status.lockoutRemainS} 秒后再试。</span>
              </div>
            )}

            <label className="device-auth-field">
              <span>6 位管理 PIN</span>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                className="input mono"
                placeholder="请输入 6 位数字 PIN"
                autoFocus
                disabled={busy}
                value={pinInput}
                onChange={(e) => {
                  setPinInput(e.target.value.replace(/\D/g, '').slice(0, 6));
                  setLocalErr(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSubmitLogin();
                }}
              />
            </label>

            {displayError && <div className="log-relay-error">{displayError}</div>}

            <div className="device-auth-footer-split">
              <button
                type="button"
                className="btn btn-xs"
                disabled={busy || status?.recoveryState === BleRecoveryState.NONE}
                title={
                  status?.recoveryState === BleRecoveryState.NONE
                    ? '当前设备没有有效恢复密钥'
                    : '忘记 PIN 时可用之前保存的 16 位恢复密钥重置'
                }
                onClick={() => onModeChange('recovery_login')}
              >
                <KeyRound size={12} />
                忘记 PIN？用恢复密钥重置
              </button>

              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn" disabled={busy} onClick={onClose}>
                  稍后 (L0 只读)
                </button>
                <button
                  className="btn btn-primary"
                  disabled={busy || pinInput.length !== 6}
                  onClick={() => void handleSubmitLogin()}
                >
                  {busy ? '认证中...' : '验证并提权 (L1)'}
                </button>
              </div>
            </div>
          </>
        )}

        {mode === 'recovery_login' && (
          <>
            <p className="device-auth-desc">
              请输入此前保存的 <strong>16 位恢复密钥</strong>（如 <code>A3K9-M7P2-X4Q8-W5N6</code>）。恢复密钥登录后
              <strong>仅允许重置新 PIN</strong>，重置成功将立即清除旧恢复密钥；随后用新 PIN 重新登录时会自动生成新恢复密钥。
            </p>

            <label className="device-auth-field">
              <span>16 位恢复密钥</span>
              <input
                type="text"
                className="input mono"
                placeholder="XXXX-XXXX-XXXX-XXXX"
                autoFocus
                disabled={busy}
                value={recoveryInput}
                onChange={(e) => {
                  setRecoveryInput(e.target.value.toUpperCase());
                  setLocalErr(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSubmitRecoveryLogin();
                }}
              />
            </label>

            {displayError && <div className="log-relay-error">{displayError}</div>}

            <div className="device-auth-footer-split">
              <button className="btn btn-xs" disabled={busy} onClick={() => onModeChange('login')}>
                返回 PIN 登录
              </button>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn" disabled={busy} onClick={onClose}>
                  取消
                </button>
                <button
                  className="btn btn-warning"
                  disabled={busy || !recoveryInput.trim()}
                  onClick={() => void handleSubmitRecoveryLogin()}
                >
                  {busy ? '校验中...' : '验证恢复密钥'}
                </button>
              </div>
            </div>
          </>
        )}

        {mode === 'recovery_save' && (
          <>
            <div className="device-auth-warn">
              <ShieldAlert size={16} />
              <div>
                <strong>请立即复制或导出保存下方恢复密钥！</strong>
                <div style={{ marginTop: 3 }}>
                  点击“我已妥善保存”确认后，设备将锁定不再重复明文回读。若今后忘记管理 PIN，可凭此密钥重置。
                </div>
              </div>
            </div>

            <div className="recovery-key-box mono">
              {formattedRecovery || '（未能读取恢复密钥）'}
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn btn-xs" disabled={!formattedRecovery || busy} onClick={() => void handleCopyRecovery()}>
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? '已复制到剪贴板' : '复制恢复密钥'}
              </button>
              <button className="btn btn-xs" disabled={!formattedRecovery || busy} onClick={handleDownloadRecovery}>
                <Download size={12} />
                导出备份文件 (.txt)
              </button>
            </div>

            {displayError && <div className="log-relay-error">{displayError}</div>}

            <div className="device-auth-actions">
              <button className="btn" disabled={busy} onClick={onClose}>
                稍后提醒
              </button>
              <button
                className="btn btn-success"
                disabled={busy || !formattedRecovery}
                onClick={() => void onConfirmRecoverySaved()}
              >
                {busy ? '确认中...' : '我已妥善保存，继续'}
              </button>
            </div>
          </>
        )}

        {mode === 'change_pin' && (
          <>
            <p className="device-auth-desc">
              {isRecoverySession
                ? '恢复密钥已通过验证。新 PIN 将经 HMAC 密钥流加密写入设备；写入成功后旧恢复密钥会立即作废，请使用新 PIN 重新登录以生成新恢复密钥。'
                : '新 PIN 将经当前会话密钥流加密写入设备。修改成功后当前会话会退回 L0，请用新 PIN 重新登录。'}
            </p>

            <label className="device-auth-field">
              <span>新 6 位数字 PIN</span>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                className="input mono"
                placeholder="请输入 6 位新数字 PIN"
                autoFocus
                disabled={busy}
                value={pinInput}
                onChange={(e) => {
                  setPinInput(e.target.value.replace(/\D/g, '').slice(0, 6));
                  setLocalErr(null);
                }}
              />
            </label>

            <label className="device-auth-field">
              <span>确认新 6 位数字 PIN</span>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                className="input mono"
                placeholder="请再次输入新 PIN"
                disabled={busy}
                value={pinConfirm}
                onChange={(e) => {
                  setPinConfirm(e.target.value.replace(/\D/g, '').slice(0, 6));
                  setLocalErr(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSubmitChangePin();
                }}
              />
            </label>

            {displayError && <div className="log-relay-error">{displayError}</div>}

            <div className="device-auth-actions">
              <button className="btn" disabled={busy} onClick={onClose}>
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={busy || pinInput.length !== 6 || pinConfirm.length !== 6}
                onClick={() => void handleSubmitChangePin()}
              >
                {busy ? '加密写入中...' : '确认修改 PIN'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
