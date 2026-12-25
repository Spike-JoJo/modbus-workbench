import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  CheckSquare,
  DownloadCloud,
  LayoutGrid,
  Play,
  RefreshCw,
  Square,
  Star,
  Table2,
  UploadCloud,
  Zap,
} from 'lucide-react';
import { formatAddressHex, getRegisterSegments } from '../core/modbusRtu';
import { QuickConfigView } from './QuickConfigView';
import type {
  AccessMode,
  ModeTag,
  ProtocolConfig,
  QuickViewMode,
  RegisterDef,
  RegisterFeedback,
  RegisterRuntimeValue,
} from '../types/protocol';

const QUICK_GROUP_ID = '__QUICK__';

interface WorkbenchViewProps {
  config: ProtocolConfig;
  connected: boolean;
  isBleMode?: boolean;
  writeDisabled?: boolean;
  writeDisabledReason?: string;
  authBanner?: ReactNode;
  sectionExtras?: Record<string, ReactNode>;
  values: Record<string, RegisterRuntimeValue>;
  feedbacks: Record<string, RegisterFeedback>;
  draftInputs: Record<string, string>;
  dirtyIds: Set<string>;
  selectedIds: Set<string>;
  polling: boolean;
  pollIntervalMs: number;
  busy: boolean;
  onDraftChange: (regId: string, val: string) => void;
  onToggleSelect: (regId: string) => void;
  onSelectMany: (regIds: string[], select: boolean) => void;
  onReadSingle: (reg: RegisterDef) => Promise<void>;
  onWriteSingle: (reg: RegisterDef, overrideValue?: string) => Promise<void>;
  onBatchRead: (regs: RegisterDef[]) => Promise<void>;
  onBatchWriteDirty: (regs: RegisterDef[]) => Promise<void>;
  onTogglePolling: (targetRegs: RegisterDef[]) => void;
  onPollIntervalChange: (ms: number) => void;
  onQuickModeWrite: (address: number, value: number, label: string) => Promise<void>;
}

const MODE_LABELS: Record<QuickViewMode, string> = {
  standard: '常规模式',
  accu: 'ACCU 模式',
  calibration: 'RN8209 校表',
};

export function WorkbenchView({
  config,
  connected,
  isBleMode = false,
  writeDisabled = false,
  writeDisabledReason,
  authBanner,
  sectionExtras,
  values,
  feedbacks,
  draftInputs,
  dirtyIds,
  selectedIds,
  polling,
  pollIntervalMs,
  busy,
  onDraftChange,
  onToggleSelect,
  onSelectMany,
  onReadSingle,
  onWriteSingle,
  onBatchRead,
  onBatchWriteDirty,
  onTogglePolling,
  onPollIntervalChange,
  onQuickModeWrite,
}: WorkbenchViewProps) {
  const allQuickSections = config.quickSections ?? [];

  const [modeFilter, setModeFilter] = useState<QuickViewMode>('standard');
  const [selectedGroup, setSelectedGroup] = useState<string>(() =>
    (isBleMode
      ? allQuickSections.some((s) => s.transports?.includes('ble'))
      : allQuickSections.length > 0)
      ? QUICK_GROUP_ID
      : 'ALL'
  );
  const [quickViewMode, setQuickViewMode] = useState<'cards' | 'table'>('cards');
  const [listViewMode, setListViewMode] = useState<'table' | 'cards'>(() => {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 768px)').matches ? 'cards' : 'table';
    }
    return 'table';
  });
  const listViewManualRef = useRef(false);
  const [accessFilter, setAccessFilter] = useState<'all' | AccessMode>('all');
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = (e: MediaQueryListEvent) => {
      if (!listViewManualRef.current) {
        setListViewMode(e.matches ? 'cards' : 'table');
      }
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const handleListViewModeChange = (mode: 'table' | 'cards') => {
    listViewManualRef.current = true;
    setListViewMode(mode);
  };

  useEffect(() => {
    if (isBleMode) {
      setModeFilter('standard');
      setSelectedGroup(allQuickSections.some((s) => s.transports?.includes('ble')) ? QUICK_GROUP_ID : 'ALL');
      setQuickViewMode('cards');
    }
  }, [isBleMode, allQuickSections]);

  const matchesTransport = (transports?: ('serial' | 'ble')[]): boolean => {
    if (!isBleMode) return true;
    return Boolean(transports?.includes('ble'));
  };

  const transportRegisters = useMemo(
    () => config.registers.filter((r) => matchesTransport(r.transports)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config.registers, isBleMode]
  );

  const activeQuickSections = useMemo(
    () =>
      allQuickSections.filter(
        (sec) =>
          matchesTransport(sec.transports) && (!sec.modes || sec.modes.includes(modeFilter))
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allQuickSections, modeFilter, isBleMode]
  );

  const hasQuickConfig = activeQuickSections.length > 0;

  const registerMap = useMemo(() => {
    const map = new Map<string, RegisterDef>();
    for (const r of transportRegisters) {
      map.set(r.id, r);
    }
    return map;
  }, [transportRegisters]);

  const quickRegisterIdList = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const sec of activeQuickSections) {
      for (const id of sec.registerIds) {
        if (!seen.has(id) && registerMap.has(id)) {
          seen.add(id);
          list.push(id);
        }
      }
    }
    return list;
  }, [activeQuickSections, registerMap]);

  const quickRegisterIdSet = useMemo(() => new Set(quickRegisterIdList), [quickRegisterIdList]);

  const quickActions = useMemo(
    () =>
      isBleMode
        ? []
        : (config.quickActionIds ?? [])
            .map((id) => registerMap.get(id))
            .filter((r): r is RegisterDef => Boolean(r)),
    [config.quickActionIds, registerMap, isBleMode]
  );

  const isQuickSelected = hasQuickConfig && selectedGroup === QUICK_GROUP_ID;

  const matchesModeFilter = (tag: ModeTag | undefined): boolean => {
    const resolved = tag ?? 'common';
    if (modeFilter === 'accu') return resolved === 'accu';
    if (modeFilter === 'calibration') return resolved === 'calibration';
    return resolved !== 'accu' && resolved !== 'calibration';
  };

  const visibleGroups = useMemo(() => {
    return config.groups.filter((g) => {
      if (!matchesTransport(g.transports)) return false;
      if (matchesModeFilter(g.modeTag)) return true;
      return transportRegisters.some((r) => r.group === g.id && matchesModeFilter(r.modeTag));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.groups, transportRegisters, modeFilter, isBleMode]);

  const visibleRegisters = useMemo(() => {
    const kw = search.trim().toLowerCase();
    const baseList = isQuickSelected
      ? quickRegisterIdList
          .map((id) => registerMap.get(id))
          .filter((r): r is RegisterDef => Boolean(r))
      : transportRegisters;

    return baseList.filter((r) => {
      if (!isQuickSelected && !matchesModeFilter(r.modeTag)) return false;
      if (!isQuickSelected && selectedGroup !== 'ALL' && r.group !== selectedGroup) return false;
      if (isQuickSelected && !quickRegisterIdSet.has(r.id)) return false;
      if (accessFilter !== 'all' && r.access !== accessFilter) return false;
      if (!kw) return true;
      const segMatch = (r.segments ?? []).some(
        (seg) =>
          formatAddressHex(seg.address).toLowerCase().includes(kw) ||
          String(seg.address).includes(kw) ||
          (seg.code ?? '').toLowerCase().includes(kw)
      );
      return (
        r.name.toLowerCase().includes(kw) ||
        (r.code ?? '').toLowerCase().includes(kw) ||
        formatAddressHex(r.address).toLowerCase().includes(kw) ||
        String(r.address).includes(kw) ||
        segMatch ||
        (r.description ?? '').toLowerCase().includes(kw)
      );
    });
  }, [
    transportRegisters,
    isQuickSelected,
    quickRegisterIdList,
    quickRegisterIdSet,
    registerMap,
    modeFilter,
    selectedGroup,
    accessFilter,
    search,
  ]);

  const selectedVisibleRegs = useMemo(
    () => visibleRegisters.filter((r) => selectedIds.has(r.id)),
    [visibleRegisters, selectedIds]
  );

  const dirtyVisibleRegs = useMemo(
    () => visibleRegisters.filter((r) => dirtyIds.has(r.id) && r.access !== 'ro'),
    [visibleRegisters, dirtyIds]
  );

  const allVisibleSelected =
    visibleRegisters.length > 0 && visibleRegisters.every((r) => selectedIds.has(r.id));

  const batchReadTargets = selectedVisibleRegs.length > 0 ? selectedVisibleRegs : visibleRegisters;
  const pollTargets =
    selectedVisibleRegs.length > 0
      ? selectedVisibleRegs.filter((r) => r.access !== 'wo')
      : visibleRegisters.filter((r) => r.access !== 'wo');

  const renderReadValue = (rt: RegisterRuntimeValue | undefined, fb: RegisterFeedback | undefined) => {
    if (rt?.error) {
      return <div className="val-err">{rt.error}</div>;
    }
    if (rt) {
      return (
        <>
          <div className={`val-display ${fb?.changed ? 'val-changed' : ''}`}>
            {rt.displayValue}
            {fb?.status === 'pending' && <span className="fb-pill fb-pill-pending">读写中</span>}
            {fb?.status === 'read_ok' &&
              (fb.changed ? (
                <span className="fb-pill fb-pill-changed">✓ 已更新</span>
              ) : (
                <span className="fb-pill fb-pill-read">✓ 已读</span>
              ))}
            {fb?.status === 'write_ok' && <span className="fb-pill fb-pill-write">✓ 已写</span>}
          </div>
          <div className="val-hex">{rt.rawHex}</div>
        </>
      );
    }
    return (
      <span style={{ color: 'var(--text-dim)' }}>
        —
        {fb?.status === 'pending' && <span className="fb-pill fb-pill-pending">读写中</span>}
        {fb?.status === 'write_ok' && <span className="fb-pill fb-pill-write">✓ 已写</span>}
      </span>
    );
  };

  const renderWriteControl = (reg: RegisterDef, draft: string, fullWidth: boolean) => {
    const canWrite = reg.access !== 'ro';
    if (!canWrite) {
      return <span style={{ color: 'var(--text-dim)', fontSize: 11.5 }}>只读</span>;
    }
    if (reg.dataType === 'trigger') {
      return (
        <button
          className={`btn btn-xs ${reg.dangerous ? 'btn-danger' : 'btn-warning'}`}
          disabled={!connected || busy || writeDisabled}
          title={writeDisabled ? writeDisabledReason ?? '请先完成设备认证' : reg.description}
          onClick={() => {
            if (
              reg.dangerous &&
              !window.confirm(
                `确认执行高风险指令“${reg.name}” (写入 0x${(reg.triggerValue ?? 0xff00)
                  .toString(16)
                  .toUpperCase()})？`
              )
            ) {
              return;
            }
            void onWriteSingle(reg, String(reg.triggerValue ?? 0xff00));
          }}
        >
          <Zap size={12} />
          触发 (0x{(reg.triggerValue ?? 0xff00).toString(16).toUpperCase()})
        </button>
      );
    }
    if (reg.enumMap && Object.keys(reg.enumMap).length > 0) {
      return (
        <select
          className={fullWidth ? 'select select-sm reg-card-input' : 'select select-sm'}
          style={fullWidth ? undefined : { width: '100%', maxWidth: 210 }}
          value={draft}
          onChange={(e) => onDraftChange(reg.id, e.target.value)}
        >
          <option value="">-- 选择枚举值 --</option>
          {Object.entries(reg.enumMap).map(([k, label]) => (
            <option key={k} value={k}>
              {k}: {label}
            </option>
          ))}
        </select>
      );
    }
    return (
      <input
        className={fullWidth ? 'input input-sm mono reg-card-input' : 'input input-sm mono'}
        style={fullWidth ? undefined : { width: '100%', maxWidth: 210 }}
        placeholder={
          reg.dataType === 'ipv4'
            ? '192.168.1.100'
            : reg.dataType === 'mac'
              ? '02:11:22:33:44:55'
              : reg.dataType === 'datetime_packed'
                ? '2026-12-03 15:30:00'
                : reg.dataType === 'string'
                  ? '输入 string（留空可清空）'
                  : `输入 ${reg.dataType}`
        }
        value={draft}
        onChange={(e) => onDraftChange(reg.id, e.target.value)}
      />
    );
  };

  const renderActionButtons = (reg: RegisterDef, draft: string, isDirty: boolean) => {
    const canRead = reg.access !== 'wo';
    const canWrite = reg.access !== 'ro';
    const allowEmptyWrite = reg.dataType === 'string';
    return (
      <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
        {canRead && (
          <button
            className="btn btn-xs"
            disabled={!connected || busy}
            onClick={() => void onReadSingle(reg)}
            title="读取该寄存器"
          >
            <RefreshCw size={12} />
            读
          </button>
        )}
        {canWrite && reg.dataType !== 'trigger' && (
          <button
            className={`btn btn-xs ${isDirty ? 'btn-warning' : 'btn-primary'}`}
            disabled={!connected || busy || writeDisabled || (!allowEmptyWrite && draft.trim() === '')}
            onClick={() => {
              if (reg.dangerous && !window.confirm(`确认向“${reg.name}”写入值 "${draft}"？`)) {
                return;
              }
              void onWriteSingle(reg, draft);
            }}
            title={
              writeDisabled
                ? writeDisabledReason ?? '请先完成设备认证'
                : allowEmptyWrite && draft === ''
                  ? `写入空值以清空 ${reg.name}`
                  : '写入该寄存器'
            }
          >
            <CheckSquare size={12} />
            写
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="main-content">
      {/* 左侧边栏：模式筛选 + 分组 + 快捷切换 */}
      <aside className="sidebar">
        {!isBleMode && (
          <div>
            <div className="sidebar-section-title">模式视图</div>
            <div className="mode-pills">
              {(['standard', 'accu', 'calibration'] as const).map((m) => (
                <button
                  key={m}
                  className={`mode-pill ${modeFilter === m ? 'active' : ''}`}
                  onClick={() => {
                    setModeFilter(m);
                    if (selectedGroup !== QUICK_GROUP_ID) {
                      setSelectedGroup('ALL');
                    }
                  }}
                >
                  {MODE_LABELS[m]}
                </button>
              ))}
            </div>
          </div>
        )}

        <div>
          <div className="sidebar-section-title">
            {isBleMode ? '蓝牙开放功能' : '寄存器分组'}
          </div>
          <div className="group-list">
            {hasQuickConfig && (
              <button
                className={`group-item group-item-quick ${isQuickSelected ? 'active' : ''}`}
                onClick={() => setSelectedGroup(QUICK_GROUP_ID)}
                title={
                  isBleMode
                    ? '蓝牙开放功能控制卡片（无感蓝牙与白名单卡）'
                    : `当前模式（${MODE_LABELS[modeFilter]}）的专属常用配置`
                }
              >
                <span className="group-quick-label">
                  <Star size={13} />
                  {isBleMode
                    ? '蓝牙功能卡片'
                    : `常用配置 (${MODE_LABELS[modeFilter].replace('模式', '')})`}
                </span>
                <span className="val-hex">{quickRegisterIdList.length}</span>
              </button>
            )}
            <button
              className={`group-item ${selectedGroup === 'ALL' ? 'active' : ''}`}
              onClick={() => setSelectedGroup('ALL')}
            >
              <span>{isBleMode ? '蓝牙开放寄存器' : '全部可见寄存器'}</span>
              <span className="val-hex">
                {transportRegisters.filter((r) => matchesModeFilter(r.modeTag)).length}
              </span>
            </button>
            {visibleGroups.map((g) => {
              const count = transportRegisters.filter(
                (r) => r.group === g.id && matchesModeFilter(r.modeTag)
              ).length;
              return (
                <button
                  key={g.id}
                  className={`group-item ${selectedGroup === g.id ? 'active' : ''}`}
                  onClick={() => setSelectedGroup(g.id)}
                  title={g.description}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {g.name}
                  </span>
                  <span className="val-hex">{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        {!isBleMode && (
          <div className="quick-card">
            <div className="sidebar-section-title" style={{ marginBottom: 0 }}>
              模式与校表快捷指令
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>ACCU 映射切换 (P108 / 0x006B)</div>
            <div className="quick-btn-row">
              <button
                className="btn btn-xs"
                disabled={!connected || busy}
                onClick={() => {
                  setModeFilter('standard');
                  setSelectedGroup('ALL');
                  void onQuickModeWrite(107, 0, '切换常规模式 (P108=0)');
                }}
              >
                常规模式 (0)
              </button>
              <button
                className="btn btn-xs"
                disabled={!connected || busy}
                onClick={() => {
                  setModeFilter('accu');
                  setSelectedGroup('ALL');
                  void onQuickModeWrite(107, 1, '切换 ACCU 模式 (P108=1)');
                }}
              >
                ACCU (1)
              </button>
            </div>

            <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 4 }}>
              RN8209C 校表 (0x0302，需常规模式)
            </div>
            <div className="quick-btn-row">
              <button
                className="btn btn-xs btn-success"
                disabled={!connected || busy}
                onClick={() => {
                  setModeFilter('calibration');
                  setSelectedGroup('rn8209_cal');
                  void onQuickModeWrite(0x0302, 6, '开始校表 (CMD_PREPARE=6)');
                }}
              >
                开始校表 (6)
              </button>
              <button
                className="btn btn-xs btn-warning"
                disabled={!connected || busy}
                onClick={() => void onQuickModeWrite(0x0302, 7, '结束校表 (CMD_FINISH=7)')}
              >
                结束校表 (7)
              </button>
            </div>
          </div>
        )}
      </aside>

      {/* 右侧主区域 */}
      <div className="work-area">
        {authBanner}
        {isQuickSelected && quickViewMode === 'cards' ? (
          <QuickConfigView
            modeLabel={isBleMode ? '蓝牙管理（无感蓝牙 + 白名单卡）' : MODE_LABELS[modeFilter]}
            sections={activeQuickSections}
            sectionExtras={sectionExtras}
            registerMap={registerMap}
            quickActions={quickActions}
            connected={connected}
            busy={busy}
            writeDisabled={writeDisabled}
            writeDisabledReason={writeDisabledReason}
            values={values}
            feedbacks={feedbacks}
            draftInputs={draftInputs}
            dirtyIds={dirtyIds}
            viewMode={quickViewMode}
            onViewModeChange={setQuickViewMode}
            onDraftChange={onDraftChange}
            onReadSingle={onReadSingle}
            onWriteSingle={onWriteSingle}
            onBatchRead={onBatchRead}
            onBatchWriteDirty={onBatchWriteDirty}
          />
        ) : (
          <>
        <div className="toolbar">
          <div className="toolbar-group toolbar-filter-group">
            {isQuickSelected && (
              <button
                className="btn btn-primary btn-xs"
                onClick={() => setQuickViewMode('cards')}
                title="切回常用配置分组卡片视图"
              >
                <Star size={13} />
                常用卡片
              </button>
            )}
            <div className="quick-view-switch" role="group" aria-label="寄存器列表视图模式">
              <button
                className={`quick-switch-btn ${listViewMode === 'cards' ? 'active' : ''}`}
                onClick={() => handleListViewModeChange('cards')}
                title="卡片视图（适合手机与窄屏，桌面端多列自适应，无需横向滚动）"
              >
                <LayoutGrid size={13} />
                卡片
              </button>
              <button
                className={`quick-switch-btn ${listViewMode === 'table' ? 'active' : ''}`}
                onClick={() => handleListViewModeChange('table')}
                title="表格视图（完整 9 列参数对照）"
              >
                <Table2 size={13} />
                表格
              </button>
            </div>
            <input
              className="input input-sm toolbar-search-input"
              placeholder="搜索名称 / 编号 / 地址 (如 0x0300)..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              className="select select-sm"
              value={accessFilter}
              onChange={(e) => setAccessFilter(e.target.value as 'all' | AccessMode)}
            >
              <option value="all">全部权限</option>
              <option value="rw">读写 (RW)</option>
              <option value="ro">只读 (RO)</option>
              <option value="wo">只写 (WO)</option>
            </select>
            {listViewMode === 'cards' && visibleRegisters.length > 0 && (
              <label
                className="reg-select-all-pill"
                title="全选/取消全选当前列表（用于指定批量读取或轮询对象）"
              >
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={(e) =>
                    onSelectMany(
                      visibleRegisters.map((r) => r.id),
                      e.target.checked
                    )
                  }
                />
                <span>
                  全选 ({selectedVisibleRegs.length}/{visibleRegisters.length})
                </span>
              </label>
            )}
          </div>

          <div className="toolbar-group">
            <button
              className="btn btn-primary"
              disabled={!connected || busy || batchReadTargets.length === 0}
              onClick={() => void onBatchRead(batchReadTargets)}
              title="按相邻地址自动合并 0x03 批量读取"
            >
              <DownloadCloud size={14} />
              批量读取 ({selectedVisibleRegs.length > 0 ? `已选 ${selectedVisibleRegs.length}` : '当前全部'})
            </button>

            <button
              className="btn btn-warning"
              disabled={!connected || busy || writeDisabled || dirtyVisibleRegs.length === 0}
              onClick={() => void onBatchWriteDirty(dirtyVisibleRegs)}
              title={
                writeDisabled
                  ? writeDisabledReason ?? '请先完成设备认证'
                  : '将已修改的寄存器合并为 0x10 / 0x06 批量写入'
              }
            >
              <UploadCloud size={14} />
              批量写入 ({dirtyVisibleRegs.length})
            </button>

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="number"
                min={200}
                max={60000}
                step={200}
                className="input input-sm mono"
                style={{ width: 70 }}
                value={pollIntervalMs}
                disabled={polling}
                onChange={(e) => onPollIntervalChange(Math.max(200, Number(e.target.value) || 1000))}
                title="轮询周期 (ms)"
              />
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>ms</span>
              <button
                className={`btn ${polling ? 'btn-danger' : 'btn-success'}`}
                disabled={!connected || (!polling && pollTargets.length === 0)}
                onClick={() => onTogglePolling(pollTargets)}
              >
                {polling ? <Square size={13} /> : <Play size={13} />}
                {polling ? '停止轮询' : '定时轮询'}
              </button>
            </div>
          </div>
        </div>

        {listViewMode === 'cards' ? (
          <div className="reg-card-scroll">
            {visibleRegisters.length === 0 ? (
              <div className="reg-card-empty">当前筛选条件下无匹配寄存器。</div>
            ) : (
              <div className="reg-card-grid">
                {visibleRegisters.map((reg) => {
                  const rt = values[reg.id];
                  const fb = feedbacks[reg.id];
                  const isDirty = dirtyIds.has(reg.id);
                  const draft = draftInputs[reg.id] ?? rt?.editValue ?? '';
                  const canRead = reg.access !== 'wo';
                  const canWrite = reg.access !== 'ro';
                  const readFc = reg.readFunc ?? 3;
                  const writeFc = reg.writeFunc ?? (reg.length > 1 ? 16 : 6);

                  const cardClasses = [
                    'reg-card',
                    isDirty ? 'dirty-row' : '',
                    fb?.status === 'pending' ? 'row-pending' : '',
                    fb?.status === 'read_ok' ? 'row-read-ok' : '',
                    fb?.status === 'write_ok' ? 'row-write-ok' : '',
                    fb?.status === 'error' ? 'row-error' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');

                  const addrText =
                    reg.segments && reg.segments.length > 1
                      ? `${getRegisterSegments(reg)
                          .map((seg) => `${formatAddressHex(seg.address)}(${seg.length})`)
                          .join(' + ')} · 共${reg.length}reg`
                      : `${formatAddressHex(reg.address)} (Dec ${reg.address}) · ${reg.length}reg`;

                  const fcText = [
                    canRead ? `R:0x${readFc.toString(16).padStart(2, '0').toUpperCase()}` : '',
                    canWrite ? `W:0x${writeFc.toString(16).padStart(2, '0').toUpperCase()}` : '',
                  ]
                    .filter(Boolean)
                    .join(' ');

                  const typeText = `${reg.dataType}${reg.scale ? ` ×${reg.scale}` : ''}${
                    reg.unit ? ` ${reg.unit}` : ''
                  }`;

                  return (
                    <article key={reg.id} className={cardClasses}>
                      <div className="reg-card-head">
                        <label className="reg-card-title-wrap">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(reg.id)}
                            onChange={() => onToggleSelect(reg.id)}
                          />
                          {reg.code && <span className="val-hex">{reg.code}</span>}
                          <span className="reg-name">{reg.name}</span>
                          {reg.modeTag && reg.modeTag !== 'common' && (
                            <span className="badge badge-mode">{reg.modeTag}</span>
                          )}
                        </label>
                        <span
                          className={`badge ${
                            reg.access === 'ro'
                              ? 'badge-ro'
                              : reg.access === 'wo'
                                ? 'badge-wo'
                                : 'badge-rw'
                          }`}
                        >
                          {reg.access.toUpperCase()}
                        </span>
                      </div>

                      <div className="reg-card-meta mono">
                        <span className="reg-meta-chip">{addrText}</span>
                        <span className="reg-meta-chip">{fcText}</span>
                        <span className="reg-meta-chip">{typeText}</span>
                      </div>

                      {reg.description && <div className="reg-desc">{reg.description}</div>}

                      {(canRead || rt || fb) && (
                        <div className="reg-card-val-box">
                          <span className="reg-card-val-label">当前值</span>
                          <div className="reg-card-val-content">{renderReadValue(rt, fb)}</div>
                        </div>
                      )}

                      <div className="reg-card-controls">
                        <div className="reg-card-input-wrap">{renderWriteControl(reg, draft, true)}</div>
                        {renderActionButtons(reg, draft, isDirty)}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
        <div className="table-scroll">
          <table className="reg-table">
            <thead>
              <tr>
                <th style={{ width: 32 }}>
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={(e) =>
                      onSelectMany(
                        visibleRegisters.map((r) => r.id),
                        e.target.checked
                      )
                    }
                    title="全选/取消全选当前列表（用于指定批量读取或轮询对象）"
                  />
                </th>
                <th style={{ minWidth: 190 }}>寄存器名称</th>
                <th style={{ width: 112 }}>地址 / 长度</th>
                <th style={{ width: 80 }}>指令</th>
                <th style={{ width: 98 }}>数据类型</th>
                <th style={{ width: 58 }}>权限</th>
                <th style={{ minWidth: 185 }}>当前读取值</th>
                <th style={{ minWidth: 210 }}>写入值 / 触发</th>
                <th style={{ width: 108 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {visibleRegisters.map((reg) => {
                const rt = values[reg.id];
                const fb = feedbacks[reg.id];
                const isDirty = dirtyIds.has(reg.id);
                const draft = draftInputs[reg.id] ?? rt?.editValue ?? '';
                const canRead = reg.access !== 'wo';
                const canWrite = reg.access !== 'ro';
                const readFc = reg.readFunc ?? 3;
                const writeFc = reg.writeFunc ?? (reg.length > 1 ? 16 : 6);

                const rowClasses = [
                  isDirty ? 'dirty-row' : '',
                  fb?.status === 'pending' ? 'row-pending' : '',
                  fb?.status === 'read_ok' ? 'row-read-ok' : '',
                  fb?.status === 'write_ok' ? 'row-write-ok' : '',
                  fb?.status === 'error' ? 'row-error' : '',
                ]
                  .filter(Boolean)
                  .join(' ');

                return (
                  <tr key={reg.id} className={rowClasses || undefined}>
                    <td>
                      <input
                        type="checkbox"
                        checked={selectedIds.has(reg.id)}
                        onChange={() => onToggleSelect(reg.id)}
                      />
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        {reg.code && <span className="val-hex">{reg.code}</span>}
                        <span className="reg-name">{reg.name}</span>
                        {reg.modeTag && reg.modeTag !== 'common' && (
                          <span className="badge badge-mode">{reg.modeTag}</span>
                        )}
                      </div>
                      {reg.description && <div className="reg-desc">{reg.description}</div>}
                    </td>
                    <td className="mono">
                      {reg.segments && reg.segments.length > 1 ? (
                        <>
                          {getRegisterSegments(reg).map((seg, segIdx) => (
                            <div key={`${seg.address}-${segIdx}`}>
                              {segIdx > 0 ? '+ ' : ''}
                              {formatAddressHex(seg.address)} ({seg.length})
                            </div>
                          ))}
                          <div className="val-hex">
                            共 {reg.length} reg · {reg.length * 2}B
                          </div>
                        </>
                      ) : (
                        <>
                          <div>{formatAddressHex(reg.address)}</div>
                          <div className="val-hex">
                            Dec {reg.address} · {reg.length} reg
                          </div>
                        </>
                      )}
                    </td>
                    <td className="mono" style={{ fontSize: 11.5 }}>
                      {canRead && <div>R: 0x{readFc.toString(16).padStart(2, '0').toUpperCase()}</div>}
                      {canWrite && <div>W: 0x{writeFc.toString(16).padStart(2, '0').toUpperCase()}</div>}
                    </td>
                    <td className="mono" style={{ fontSize: 11.5 }}>
                      <div>{reg.dataType}</div>
                      {(reg.scale || reg.unit) && (
                        <div className="val-hex">
                          {reg.scale ? `×${reg.scale}` : ''} {reg.unit ?? ''}
                        </div>
                      )}
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          reg.access === 'ro'
                            ? 'badge-ro'
                            : reg.access === 'wo'
                              ? 'badge-wo'
                              : 'badge-rw'
                        }`}
                      >
                        {reg.access.toUpperCase()}
                      </span>
                    </td>
                    <td>{renderReadValue(rt, fb)}</td>
                    <td>{renderWriteControl(reg, draft, false)}</td>
                    <td>{renderActionButtons(reg, draft, isDirty)}</td>
                  </tr>
                );
              })}
              {visibleRegisters.length === 0 && (
                <tr>
                  <td colSpan={9} style={{ textAlign: 'center', padding: 28, color: 'var(--text-dim)' }}>
                    当前筛选条件下无匹配寄存器。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        )}
          </>
        )}
      </div>
    </div>
  );
}
