import { useState, type FormEvent } from 'react';
import {
  Copy,
  CreditCard,
  Lock,
  Plus,
  Radio,
  RefreshCw,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  CARD_WL_MAX_PER_TYPE,
  CARD_WL_MAX_TOTAL,
  CardWhitelistType,
  parseWhitelistCardInput,
  type CardInputKindMode,
  type CardWhitelistEntry,
  type ParsedWhitelistCard,
} from '../core/cardWhitelist';

export interface CardWhitelistPanelProps {
  connected: boolean;
  busy: boolean;
  isBleMode?: boolean;
  writeDisabled?: boolean;
  writeDisabledReason?: string;
  entries: CardWhitelistEntry[];
  loading: boolean;
  loadedOnce: boolean;
  error: string | null;
  bindRemainingS: number;
  totalCount: number;
  logicalCount: number;
  uidCount: number;
  maxPerType: number;
  onRefreshList: () => Promise<void>;
  onBindCard: (card: ParsedWhitelistCard) => Promise<void>;
  onDeleteCard: (entry: CardWhitelistEntry) => Promise<void>;
  onClearAll: () => Promise<void>;
  onSetBindWindow: (seconds: number) => Promise<void>;
  onRequestAuth?: () => void;
}

export function CardWhitelistPanel({
  connected,
  busy,
  isBleMode = false,
  writeDisabled = false,
  writeDisabledReason,
  entries,
  loading,
  loadedOnce,
  error,
  bindRemainingS,
  totalCount,
  logicalCount,
  uidCount,
  maxPerType,
  onRefreshList,
  onBindCard,
  onDeleteCard,
  onClearAll,
  onSetBindWindow,
  onRequestAuth,
}: CardWhitelistPanelProps) {
  const [inputMode, setInputMode] = useState<CardInputKindMode>('auto');
  const [cardInput, setCardInput] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const effectiveMaxPerType = maxPerType > 0 ? maxPerType : CARD_WL_MAX_PER_TYPE;
  const effectiveMaxTotal = effectiveMaxPerType * 2 || CARD_WL_MAX_TOTAL;
  const bleNeedsL1 = isBleMode && writeDisabled;
  const disabledActions = !connected || busy || loading || writeDisabled;

  const handleSubmitBind = async (e: FormEvent) => {
    e.preventDefault();
    setInputError(null);
    let parsed: ParsedWhitelistCard;
    try {
      parsed = parseWhitelistCardInput(cardInput, inputMode);
    } catch (err) {
      setInputError(err instanceof Error ? err.message : String(err));
      return;
    }
    try {
      await onBindCard(parsed);
      setCardInput('');
    } catch (err) {
      setInputError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteOne = (entry: CardWhitelistEntry) => {
    const typeLabel =
      entry.cardType === CardWhitelistType.LOGICAL ? '逻辑卡' : `物理 UID (${entry.dataLen}B)`;
    if (!window.confirm(`确认从白名单删除 ${typeLabel}「${entry.displayId}」？`)) {
      return;
    }
    void onDeleteCard(entry);
  };

  const handleClearAllClick = () => {
    if (
      !window.confirm(
        `确认清空全部已绑定白名单卡？（当前共 ${totalCount} 张，逻辑卡与物理 UID 卡将一并清除）`
      )
    ) {
      return;
    }
    void onClearAll();
  };

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(text);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === text ? null : cur));
      }, 1400);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="wl-panel">
      {/* 刷卡绑定快捷控制 */}
      <div className="wl-subblock">
        <div className="wl-subblock-head">
          <span className="wl-subblock-title">
            <Radio size={13} />
            刷卡录入模式 (0x0329)
          </span>
          <span className={`wl-badge ${bindRemainingS > 0 ? 'wl-badge-live' : ''}`}>
            {bindRemainingS > 0 ? `录入中 · 剩 ${bindRemainingS}s` : '未开启'}
          </span>
        </div>
        <div className="wl-btn-row">
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={disabledActions}
            onClick={() => void onSetBindWindow(30)}
            title={
              writeDisabled
                ? writeDisabledReason ?? '请先完成 L1 认证'
                : '开启 30 秒刷卡录入窗口，刷卡即绑定并自动退出'
            }
          >
            开启刷卡绑定 (30s)
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={disabledActions}
            onClick={() => void onSetBindWindow(60)}
            title={writeDisabled ? writeDisabledReason ?? '请先完成 L1 认证' : '开启 60 秒刷卡录入窗口'}
          >
            开启 (60s)
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={disabledActions || bindRemainingS === 0}
            onClick={() => void onSetBindWindow(0)}
          >
            <XCircle size={12} />
            关闭窗口
          </button>
        </div>
      </div>

      {/* 上位机直接绑定卡号 */}
      <div className="wl-subblock">
        <div className="wl-subblock-head">
          <span className="wl-subblock-title">
            <Plus size={13} />
            上位机直接绑定卡号 (0x0330–0x0339)
          </span>
          <span className="wl-subblock-hint">支持物理 UID (4/7/10B Hex) 或 16 位 61 开头逻辑卡</span>
        </div>
        <form className="wl-bind-form" onSubmit={(e) => void handleSubmitBind(e)}>
          <select
            className="select select-sm wl-type-select"
            value={inputMode}
            disabled={disabledActions}
            onChange={(e) => {
              setInputMode(e.target.value as CardInputKindMode);
              setInputError(null);
            }}
            aria-label="卡号类型"
          >
            <option value="auto">自动识别</option>
            <option value="uid">物理卡 UID (Hex)</option>
            <option value="logical">逻辑卡号 (16位 61开头)</option>
          </select>
          <input
            type="text"
            className="input input-sm mono wl-card-input"
            disabled={disabledActions}
            value={cardInput}
            onChange={(e) => {
              setCardInput(e.target.value);
              if (inputError) setInputError(null);
            }}
            placeholder={
              inputMode === 'logical'
                ? '16 位逻辑卡号，如 6100000000000001'
                : inputMode === 'uid'
                  ? '4/7/10 字节十六进制，如 04A1B2C3'
                  : '输入 UID (如 04A1B2C3) 或逻辑卡 (如 6100000000000001)'
            }
          />
          <button
            type="submit"
            className="btn btn-xs btn-success"
            disabled={disabledActions || !cardInput.trim()}
            title={writeDisabled ? writeDisabledReason ?? '请先完成 L1 认证' : '直接写入设备白名单'}
          >
            <Plus size={12} />
            绑定卡号
          </button>
        </form>
        {inputError && <div className="wl-error-msg">{inputError}</div>}
      </div>

      {/* 已绑定白名单卡号列表 */}
      <div className="wl-subblock">
        <div className="wl-subblock-head wl-list-head">
          <div className="wl-list-title-wrap">
            <span className="wl-subblock-title">
              <CreditCard size={13} />
              已绑定卡号列表 (0x0380–0x049F)
            </span>
            <span className="wl-badge">
              共 {totalCount}/{effectiveMaxTotal} · 逻辑 {logicalCount}/{effectiveMaxPerType} · 物理{' '}
              {uidCount}/{effectiveMaxPerType}
            </span>
          </div>
          <div className="wl-btn-row">
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={!connected || busy || loading || bleNeedsL1}
              onClick={() => void onRefreshList()}
              title={
                bleNeedsL1
                  ? '蓝牙通道查询卡号明细需先完成 L1 PIN 认证'
                  : '查询并刷新全部已绑定卡号列表'
              }
            >
              <RefreshCw size={12} className={loading ? 'spin' : ''} />
              {loading ? '查询中...' : '查询/刷新卡列表'}
            </button>
            <button
              type="button"
              className="btn btn-xs btn-danger"
              disabled={disabledActions || totalCount === 0}
              onClick={handleClearAllClick}
              title={writeDisabled ? writeDisabledReason ?? '请先完成 L1 认证' : '清空全部逻辑卡与物理卡'}
            >
              <Trash2 size={12} />
              清空全部
            </button>
          </div>
        </div>

        {bleNeedsL1 ? (
          <div className="wl-lock-box">
            <Lock size={14} />
            <span>
              当前蓝牙为 L0 只读态，可查看绑定张数；完成 L1 PIN 认证后可列出具体卡号并执行绑定/删除。
            </span>
            {onRequestAuth && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={!connected || busy}
                onClick={onRequestAuth}
              >
                输入 PIN 认证
              </button>
            )}
          </div>
        ) : (
          <>
            {error && <div className="wl-error-msg">{error}</div>}
            {!connected ? (
              <div className="wl-empty">请先连接设备后再查询白名单卡列表</div>
            ) : !loadedOnce && entries.length === 0 ? (
              <div className="wl-empty">
                点击「查询/刷新卡列表」拉取设备当前绑定的全部卡号（支持单条指定删除）
              </div>
            ) : entries.length === 0 ? (
              <div className="wl-empty">当前暂无已绑定的白名单卡</div>
            ) : (
              <div className="wl-card-list">
                {entries.map((entry, idx) => {
                  const isLogical = entry.cardType === CardWhitelistType.LOGICAL;
                  return (
                    <div
                      key={`${entry.cardType}-${entry.displayId}-${entry.slotIndex}`}
                      className="wl-card-row"
                    >
                      <span className="wl-card-idx mono">#{idx + 1}</span>
                      <span
                        className={`wl-type-pill ${isLogical ? 'wl-type-logical' : 'wl-type-uid'}`}
                      >
                        {isLogical ? '逻辑卡 16B' : `物理UID ${entry.dataLen}B`}
                      </span>
                      <span className="wl-card-id mono" title={entry.displayId}>
                        {entry.displayId}
                      </span>
                      <div className="wl-row-actions">
                        <button
                          type="button"
                          className="btn btn-xs"
                          onClick={() => void handleCopy(entry.displayId)}
                          title="复制卡号"
                        >
                          <Copy size={11} />
                          {copiedId === entry.displayId ? '已复制' : '复制'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-danger"
                          disabled={disabledActions}
                          onClick={() => handleDeleteOne(entry)}
                          title="从白名单删除此卡"
                        >
                          <Trash2 size={11} />
                          删除
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
