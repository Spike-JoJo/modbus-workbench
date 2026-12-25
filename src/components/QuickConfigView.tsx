import { useMemo, type ReactNode } from 'react';
import {
  CheckSquare,
  Cpu,
  CreditCard,
  DownloadCloud,
  Gauge,
  LayoutGrid,
  Network,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Table2,
  UploadCloud,
  Wifi,
  Wrench,
  Zap,
} from 'lucide-react';
import { formatRegisterAddressSummary } from '../core/modbusRtu';
import type {
  QuickSectionDef,
  QuickSectionIcon,
  RegisterDef,
  RegisterFeedback,
  RegisterRuntimeValue,
} from '../types/protocol';

interface QuickConfigViewProps {
  modeLabel: string;
  sections: QuickSectionDef[];
  sectionExtras?: Record<string, ReactNode>;
  registerMap: Map<string, RegisterDef>;
  quickActions: RegisterDef[];
  connected: boolean;
  busy: boolean;
  writeDisabled?: boolean;
  writeDisabledReason?: string;
  values: Record<string, RegisterRuntimeValue>;
  feedbacks: Record<string, RegisterFeedback>;
  draftInputs: Record<string, string>;
  dirtyIds: Set<string>;
  viewMode: 'cards' | 'table';
  onViewModeChange: (mode: 'cards' | 'table') => void;
  onDraftChange: (regId: string, val: string) => void;
  onReadSingle: (reg: RegisterDef) => Promise<void>;
  onWriteSingle: (reg: RegisterDef, overrideValue?: string) => Promise<void>;
  onBatchRead: (regs: RegisterDef[]) => Promise<void>;
  onBatchWriteDirty: (regs: RegisterDef[]) => Promise<void>;
}

function renderSectionIcon(icon?: QuickSectionIcon) {
  switch (icon) {
    case 'device':
      return <Cpu size={15} />;
    case 'server':
      return <Server size={15} />;
    case 'ethernet':
      return <Network size={15} />;
    case 'wifi':
      return <Wifi size={15} />;
    case 'cellular':
      return <Radio size={15} />;
    case 'gauge':
      return <Gauge size={15} />;
    case 'wrench':
      return <Wrench size={15} />;
    case 'card':
      return <CreditCard size={15} />;
    default:
      return <LayoutGrid size={15} />;
  }
}

function formatSwVersionHint(regId: string, rt?: RegisterRuntimeValue): string | null {
  if (regId !== 'p093_sw_ver' || !rt || rt.error || rt.rawRegs.length === 0) return null;
  const raw = rt.rawRegs[0];
  const major = Math.floor(raw / 1000);
  const minor = Math.floor((raw % 1000) / 100);
  const amend = Math.floor((raw % 100) / 10);
  const debug = raw % 10;
  return `V${major}.${minor}.${amend}.${debug}`;
}

function getStatusTone(regId: string, rt?: RegisterRuntimeValue): 'ok' | 'warn' | 'err' | 'muted' {
  if (!rt || rt.error) return 'muted';
  if (regId === 'p057_net_link' || regId === 'p058_proto_state') {
    if (rt.editValue === '2') return 'ok';
    if (rt.editValue === '1' || rt.editValue === '3') return 'warn';
  }
  if (regId === 'p056_rssi') {
    const n = Number(rt.editValue);
    if (!Number.isNaN(n)) {
      if (n < 0) {
        // WiFi RSSI (dBm 负值)
        if (n >= -70) return 'ok';
        if (n >= -85) return 'warn';
        return 'err';
      }
      // 4G CSQ (正值 1..31)
      if (n >= 15 && n <= 31) return 'ok';
      if (n > 0 && n < 15) return 'warn';
    }
  }
  if (regId === 'accu_p015_chg_state') {
    if (rt.editValue === '2') return 'ok';
    if (rt.editValue === '1') return 'warn';
    if (rt.editValue === '3') return 'err';
  }
  if (regId === 'rn_calibrated' || regId === 'rn_valid') {
    if (rt.editValue === '1') return 'ok';
    if (rt.editValue === '0') return 'warn';
  }
  if (regId === 'rn_error') {
    if (rt.editValue === '0') return 'ok';
    if (rt.editValue !== '') return 'err';
  }
  if (regId === 'p098_alarm' && rt.rawRegs.length > 0) {
    return rt.rawRegs[0] === 0 ? 'ok' : 'err';
  }
  if (regId === 'card_wl_bind_window' && rt.rawRegs.length > 0) {
    return rt.rawRegs[0] > 0 ? 'warn' : 'muted';
  }
  if (regId === 'card_wl_last_result' && rt.rawRegs.length > 0) {
    if (rt.rawRegs[0] === 1) return 'ok';
    if (rt.rawRegs[0] >= 2) return 'err';
  }
  return 'muted';
}

export function QuickConfigView({
  modeLabel,
  sections,
  sectionExtras,
  registerMap,
  quickActions,
  connected,
  busy,
  writeDisabled = false,
  writeDisabledReason,
  values,
  feedbacks,
  draftInputs,
  dirtyIds,
  viewMode,
  onViewModeChange,
  onDraftChange,
  onReadSingle,
  onWriteSingle,
  onBatchRead,
  onBatchWriteDirty,
}: QuickConfigViewProps) {
  const resolvedSections = useMemo(
    () =>
      sections.map((sec) => ({
        ...sec,
        registers: sec.registerIds
          .map((id) => registerMap.get(id))
          .filter((r): r is RegisterDef => Boolean(r)),
      })),
    [sections, registerMap]
  );

  const allQuickRegs = useMemo(
    () => resolvedSections.flatMap((s) => s.registers),
    [resolvedSections]
  );

  const readableQuickRegs = useMemo(
    () => allQuickRegs.filter((r) => r.access !== 'wo'),
    [allQuickRegs]
  );

  const dirtyQuickRegs = useMemo(
    () => allQuickRegs.filter((r) => dirtyIds.has(r.id) && r.access !== 'ro'),
    [allQuickRegs, dirtyIds]
  );

  // 平台服务器 IP/域名模式联动：0=IP, 1=域名
  const addrModeValue = draftInputs['p188_addr_choose'] ?? values['p188_addr_choose']?.editValue ?? '';
  const isIpMode = addrModeValue === '0';
  const isDomainMode = addrModeValue === '1';

  // 以太网 DHCP/静态模式联动：读 0=Static, 1=DHCP；写 65280(0xFF00)=Static, 1=DHCP
  const ethModeValue = draftInputs['p266_eth_dhcp'] ?? values['p266_eth_dhcp']?.editValue ?? '';
  const isEthDhcp = ethModeValue === '1';
  const isEthStatic = ethModeValue === '0' || ethModeValue === '65280';

  const triggerQuickAction = (reg: RegisterDef) => {
    const val = reg.triggerValue ?? 0xff00;
    if (
      reg.dangerous &&
      !window.confirm(`确认执行“${reg.name}” (写入 0x${val.toString(16).toUpperCase()})？`)
    ) {
      return;
    }
    void onWriteSingle(reg, String(val));
  };

  const renderFeedbackPill = (fb?: RegisterFeedback) => {
    if (!fb) return null;
    if (fb.status === 'pending') return <span className="fb-pill fb-pill-pending">读写中</span>;
    if (fb.status === 'read_ok') {
      return fb.changed ? (
        <span className="fb-pill fb-pill-changed">✓ 已更新</span>
      ) : (
        <span className="fb-pill fb-pill-read">✓ 已读</span>
      );
    }
    if (fb.status === 'write_ok') return <span className="fb-pill fb-pill-write">✓ 已写</span>;
    return null;
  };

  const renderFieldRow = (reg: RegisterDef) => {
    const rt = values[reg.id];
    const fb = feedbacks[reg.id];
    const isDirty = dirtyIds.has(reg.id);
    const draft = draftInputs[reg.id] ?? rt?.editValue ?? '';
    const canRead = reg.access !== 'wo';
    const canWrite = reg.access !== 'ro';

    // 联动提示状态
    let relationBadge: { text: string; tone: 'active' | 'muted' } | null = null;
    let isMuted = false;
    if (reg.id === 'p041_server_ip') {
      if (isIpMode) relationBadge = { text: '当前生效', tone: 'active' };
      else if (isDomainMode) {
        relationBadge = { text: 'IP 模式生效', tone: 'muted' };
        isMuted = true;
      }
    } else if (reg.id === 'p189_domain') {
      if (isDomainMode) relationBadge = { text: '当前生效', tone: 'active' };
      else if (isIpMode) {
        relationBadge = { text: '域名模式生效', tone: 'muted' };
        isMuted = true;
      }
    } else if (reg.id === 'p257_eth_ip' || reg.id === 'p259_eth_gw' || reg.id === 'p261_eth_mask') {
      if (isEthStatic) relationBadge = { text: '静态生效', tone: 'active' };
      else if (isEthDhcp) {
        relationBadge = { text: 'DHCP 下忽略', tone: 'muted' };
        isMuted = true;
      }
    }

    const rowClasses = [
      'quick-field',
      isDirty ? 'quick-field-dirty' : '',
      isMuted ? 'quick-field-muted' : '',
      fb?.status === 'pending' ? 'quick-field-pending' : '',
      fb?.status === 'error' ? 'quick-field-error' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const allowEmptyWrite = reg.dataType === 'string';
    const isEthDhcpReg = reg.id === 'p266_eth_dhcp';
    // 防止用户把读回来的 0 直接当 Static 写入（固件写 0xFF00=65280 才是 Static）
    const effectiveWriteValue =
      isEthDhcpReg && draft === '0' ? '65280' : draft;

    const roTone = !canWrite ? getStatusTone(reg.id, rt) : 'muted';
    const roBoxClass = [
      'quick-ro-box',
      'mono',
      reg.dataType === 'bitmask' ? 'quick-ro-wrap' : '',
      roTone === 'ok' ? 'quick-ro-ok' : '',
      roTone === 'err' ? 'quick-ro-err' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div key={reg.id} className={rowClasses}>
        <div className="quick-field-head">
          <div className="quick-field-title">
            <span className="quick-field-name">{reg.name}</span>
            {reg.code && <span className="val-hex">{reg.code}</span>}
            <span className="val-hex">{formatRegisterAddressSummary(reg)}</span>
            {relationBadge && (
              <span
                className={`quick-rel-badge ${
                  relationBadge.tone === 'active' ? 'quick-rel-active' : 'quick-rel-muted'
                }`}
              >
                {relationBadge.text}
              </span>
            )}
          </div>
          <div className="quick-field-current">
            {rt?.error ? (
              <span className="val-err" title={rt.error}>
                {rt.error}
              </span>
            ) : rt ? (
              <span className={`quick-cur-val ${fb?.changed ? 'val-changed' : ''}`} title={rt.rawHex}>
                当前: {rt.displayValue}
              </span>
            ) : (
              <span className="quick-cur-empty">未读取</span>
            )}
            {renderFeedbackPill(fb)}
          </div>
        </div>

        <div className="quick-field-controls">
          {!canWrite ? (
            <div className={roBoxClass} title={rt?.displayValue}>
              {rt?.error ? '读取失败' : rt ? rt.displayValue : '—'}
            </div>
          ) : reg.dataType === 'trigger' ? (
            <button
              className={`btn btn-xs ${reg.dangerous ? 'btn-danger' : 'btn-warning'}`}
              disabled={!connected || busy || writeDisabled}
              onClick={() => triggerQuickAction(reg)}
              title={
                writeDisabled
                  ? writeDisabledReason ?? '请先完成设备认证'
                  : reg.description ?? `触发 ${reg.name}`
              }
            >
              <Zap size={12} />
              触发执行 (0x{(reg.triggerValue ?? 0xff00).toString(16).toUpperCase()})
            </button>
          ) : isEthDhcpReg ? (
            <div className="quick-segment">
              <button
                type="button"
                className={`quick-seg-btn ${isEthDhcp ? 'active' : ''}`}
                onClick={() => onDraftChange(reg.id, '1')}
                title="写入 1 启用 DHCP 自动获取"
              >
                DHCP 自动 (写 1)
              </button>
              <button
                type="button"
                className={`quick-seg-btn ${isEthStatic ? 'active' : ''}`}
                onClick={() => onDraftChange(reg.id, '65280')}
                title="写入 0xFF00 (65280) 启用静态 IP"
              >
                静态 IP (写 0xFF00)
              </button>
            </div>
          ) : reg.enumMap && Object.keys(reg.enumMap).length > 0 ? (
            <select
              className="select select-sm quick-control-input"
              value={draft}
              onChange={(e) => onDraftChange(reg.id, e.target.value)}
            >
              <option value="">-- 选择 --</option>
              {Object.entries(reg.enumMap).map(([k, label]) => (
                <option key={k} value={k}>
                  {k}: {label}
                </option>
              ))}
            </select>
          ) : (
            <input
              className="input input-sm mono quick-control-input"
              placeholder={
                reg.dataType === 'ipv4'
                  ? '192.168.1.100'
                  : reg.dataType === 'mac'
                    ? '02:11:22:33:44:55'
                    : reg.dataType === 'string'
                      ? `输入 ${reg.name}（最多 ${reg.length * 2}B，留空可清空）`
                      : `输入 ${reg.name}`
              }
              value={draft}
              onChange={(e) => onDraftChange(reg.id, e.target.value)}
            />
          )}

          <div className="quick-field-actions">
            {canRead && (
              <button
                className="btn btn-xs"
                disabled={!connected || busy}
                onClick={() => void onReadSingle(reg)}
                title={`读取 ${reg.name}`}
              >
                <RefreshCw size={12} />
                读
              </button>
            )}
            {canWrite && reg.dataType !== 'trigger' && (
              <button
                className={`btn btn-xs ${isDirty ? 'btn-warning' : 'btn-primary'}`}
                disabled={
                  !connected ||
                  busy ||
                  writeDisabled ||
                  (!allowEmptyWrite && effectiveWriteValue.trim() === '')
                }
                onClick={() => void onWriteSingle(reg, effectiveWriteValue)}
                title={
                  writeDisabled
                    ? writeDisabledReason ?? '请先完成设备认证'
                    : allowEmptyWrite && effectiveWriteValue === ''
                      ? `写入空值以清空 ${reg.name}`
                      : `写入 ${reg.name}`
                }
              >
                <CheckSquare size={12} />
                写
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderKpiTile = (reg: RegisterDef) => {
    const rt = values[reg.id];
    const fb = feedbacks[reg.id];
    const tone = getStatusTone(reg.id, rt);
    const swHint = formatSwVersionHint(reg.id, rt);

    return (
      <div
        key={reg.id}
        className={`kpi-tile kpi-tone-${tone} ${fb?.status === 'pending' ? 'quick-field-pending' : ''}`}
      >
        <div className="kpi-tile-top">
          <span className="kpi-label" title={reg.description}>
            {reg.name}
          </span>
          <button
            className="kpi-refresh-btn"
            disabled={!connected || busy}
            onClick={() => void onReadSingle(reg)}
            title={`读取 ${reg.name} (${reg.code ?? formatRegisterAddressSummary(reg)})`}
          >
            <RefreshCw size={11} />
          </button>
        </div>
        <div
          className={`kpi-value mono ${fb?.changed ? 'val-changed' : ''}`}
          title={rt?.error ?? rt?.displayValue}
        >
          {rt?.error ? <span className="val-err">失败</span> : rt ? rt.displayValue : '—'}
        </div>
        <div className="kpi-meta">
          <span className="val-hex">
            {reg.code} · {formatRegisterAddressSummary(reg)}
          </span>
          {swHint && <span className="kpi-hint">{swHint}</span>}
          {renderFeedbackPill(fb)}
        </div>
      </div>
    );
  };

  return (
    <div className="quick-view-shell">
      {/* 常用配置专属操作栏 */}
      <div className="toolbar quick-toolbar">
        <div className="toolbar-group">
          <div className="quick-view-switch" title="切换卡片或表格视图">
            <button
              className={`quick-switch-btn ${viewMode === 'cards' ? 'active' : ''}`}
              onClick={() => onViewModeChange('cards')}
            >
              <LayoutGrid size={13} />
              卡片视图
            </button>
            <button
              className={`quick-switch-btn ${viewMode === 'table' ? 'active' : ''}`}
              onClick={() => onViewModeChange('table')}
            >
              <Table2 size={13} />
              表格视图
            </button>
          </div>
          <span className="quick-summary-hint">
            <strong style={{ color: 'var(--text)' }}>{modeLabel}</strong> · 共 {allQuickRegs.length} 项常用寄存器
          </span>
        </div>

        <div className="toolbar-group">
          <button
            className="btn btn-primary"
            disabled={!connected || busy || readableQuickRegs.length === 0}
            onClick={() => void onBatchRead(readableQuickRegs)}
            title="批量读取全部常用寄存器"
          >
            <DownloadCloud size={14} />
            一键读取常用项 ({readableQuickRegs.length})
          </button>

          <button
            className="btn btn-warning"
            disabled={!connected || busy || writeDisabled || dirtyQuickRegs.length === 0}
            onClick={() => void onBatchWriteDirty(dirtyQuickRegs)}
            title={writeDisabled ? writeDisabledReason ?? '请先完成设备认证' : '批量写入已修改的常用配置'}
          >
            <UploadCloud size={14} />
            批量写入修改 ({dirtyQuickRegs.length})
          </button>

          {quickActions.length > 0 && <span className="quick-toolbar-divider" />}

          {quickActions.map((act) => {
            const isSave = act.id === 'p103_save_param';
            const isReset = act.id === 'p107_soft_reset';
            return (
              <button
                key={act.id}
                className={`btn ${
                  act.dangerous ? 'btn-danger' : isSave ? 'btn-success' : 'btn-warning'
                }`}
                disabled={!connected || busy || writeDisabled}
                onClick={() => triggerQuickAction(act)}
                title={writeDisabled ? writeDisabledReason ?? '请先完成设备认证' : act.description ?? act.name}
              >
                {isSave ? <Save size={13} /> : isReset ? <RotateCcw size={13} /> : <Zap size={13} />}
                {act.name} ({act.code})
              </button>
            );
          })}
        </div>
      </div>

      {/* 2×2 卡片网格 */}
      <div className="quick-scroll">
        <div className="quick-grid">
          {resolvedSections.map((sec) => {
            const secReadable = sec.registers.filter((r) => r.access !== 'wo');
            const secDirty = sec.registers.filter((r) => dirtyIds.has(r.id) && r.access !== 'ro');
            const kpiIdSet = new Set(sec.kpiRegisterIds ?? []);
            const kpiRegs =
              kpiIdSet.size > 0
                ? sec.registers.filter((r) => kpiIdSet.has(r.id))
                : [];
            const fieldRegs =
              kpiIdSet.size > 0
                ? sec.registers.filter((r) => !kpiIdSet.has(r.id))
                : sec.registers;

            return (
              <section key={sec.id} className="quick-section-card">
                <header className="quick-section-header">
                  <div className="quick-section-title-wrap">
                    <span className={`quick-section-icon quick-icon-${sec.icon ?? 'device'}`}>
                      {renderSectionIcon(sec.icon)}
                    </span>
                    <div>
                      <div className="quick-section-title">{sec.title}</div>
                      {sec.subtitle && <div className="quick-section-sub">{sec.subtitle}</div>}
                    </div>
                  </div>

                  <div className="quick-section-actions">
                    {secReadable.length > 0 && (
                      <button
                        className="btn btn-xs"
                        disabled={!connected || busy}
                        onClick={() => void onBatchRead(secReadable)}
                        title={`读取「${sec.title}」全部 ${secReadable.length} 项`}
                      >
                        <DownloadCloud size={12} />
                        读本组
                      </button>
                    )}
                    {secDirty.length > 0 && (
                      <button
                        className="btn btn-xs btn-warning"
                        disabled={!connected || busy || writeDisabled}
                        onClick={() => void onBatchWriteDirty(secDirty)}
                        title={
                          writeDisabled
                            ? writeDisabledReason ?? '请先完成设备认证'
                            : `写入「${sec.title}」已修改的 ${secDirty.length} 项`
                        }
                      >
                        <UploadCloud size={12} />
                        写本组 ({secDirty.length})
                      </button>
                    )}
                  </div>
                </header>

                <div className="quick-section-body">
                  {kpiRegs.length > 0 && (
                    <div className="kpi-grid">{kpiRegs.map((reg) => renderKpiTile(reg))}</div>
                  )}
                  {fieldRegs.length > 0 && (
                    <div className="quick-field-list">
                      {fieldRegs.map((reg) => renderFieldRow(reg))}
                    </div>
                  )}
                  {sectionExtras?.[sec.id]}
                </div>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
