import { useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Code2,
  Download,
  Pencil,
  Plus,
  RotateCcw,
  Table2,
  Trash2,
  Upload,
} from 'lucide-react';
import { validateProtocolConfig } from '../config/schemaValidator';
import { formatAddressHex, formatRegisterAddressSummary } from '../core/modbusRtu';
import type {
  AccessMode,
  ByteOrder,
  GroupDef,
  ModbusFunctionCode,
  ModeTag,
  ProtocolConfig,
  RegisterDataType,
  RegisterDef,
} from '../types/protocol';

interface ConfigEditorViewProps {
  config: ProtocolConfig;
  onConfigChange: (next: ProtocolConfig) => void;
  onResetDefault: () => void;
  onNotify: (msg: string) => void;
}

const DATA_TYPES: RegisterDataType[] = [
  'uint16',
  'int16',
  'uint32',
  'int32',
  'uint64',
  'float32',
  'string',
  'ipv4',
  'mac',
  'bitmask',
  'datetime_packed',
  'trigger',
  'hex',
];

const FUNC_CODES: ModbusFunctionCode[] = [1, 2, 3, 4, 5, 6, 15, 16];

function createEmptyRegister(defaultGroup: string): RegisterDef {
  return {
    id: `reg_${Date.now().toString(36)}`,
    code: '',
    name: '新寄存器',
    group: defaultGroup,
    address: 0,
    length: 1,
    readFunc: 3,
    writeFunc: 6,
    access: 'rw',
    dataType: 'uint16',
    byteOrder: 'ABCD',
    modeTag: 'common',
    description: '',
  };
}

export function ConfigEditorView({
  config,
  onConfigChange,
  onResetDefault,
  onNotify,
}: ConfigEditorViewProps) {
  const [editorMode, setEditorMode] = useState<'visual' | 'json'>('visual');
  const [jsonText, setJsonText] = useState(() => JSON.stringify(config, null, 2));
  const [jsonErrors, setJsonErrors] = useState<string[]>([]);
  const [editingReg, setEditingReg] = useState<RegisterDef | null>(null);
  const [isNewReg, setIsNewReg] = useState(false);
  const [enumMapText, setEnumMapText] = useState('');
  const [bitMapText, setBitMapText] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupMode, setNewGroupMode] = useState<ModeTag>('common');
  const [groupsExpanded, setGroupsExpanded] = useState(true);
  const [search, setSearch] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const switchToJson = () => {
    setJsonText(JSON.stringify(config, null, 2));
    setJsonErrors([]);
    setEditorMode('json');
  };

  const applyJsonConfig = () => {
    try {
      const parsed: unknown = JSON.parse(jsonText);
      const res = validateProtocolConfig(parsed);
      if (!res.valid || !res.config) {
        setJsonErrors(res.errors);
        return;
      }
      setJsonErrors([]);
      onConfigChange(res.config);
      onNotify('JSON 协议配置已校验并生效，工作台已同步更新');
    } catch (err) {
      setJsonErrors([`JSON 语法错误: ${err instanceof Error ? err.message : String(err)}`]);
    }
  };

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${config.protocolName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.modbus.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      const res = validateProtocolConfig(parsed);
      if (!res.valid || !res.config) {
        setJsonText(text);
        setJsonErrors(res.errors);
        setEditorMode('json');
        onNotify('导入的配置校验失败，请查看错误详情');
        return;
      }
      onConfigChange(res.config);
      setJsonText(JSON.stringify(res.config, null, 2));
      setJsonErrors([]);
      onNotify(`已成功导入配置：${res.config.protocolName} (${res.config.registers.length} 项寄存器)`);
    } catch (err) {
      onNotify(`文件读取失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const openRegModal = (reg: RegisterDef, isNew: boolean) => {
    setEditingReg(structuredClone(reg));
    setIsNewReg(isNew);
    setEnumMapText(reg.enumMap ? JSON.stringify(reg.enumMap, null, 2) : '');
    setBitMapText(reg.bitMap ? JSON.stringify(reg.bitMap, null, 2) : '');
  };

  const saveRegModal = () => {
    if (!editingReg) return;
    const nextReg: RegisterDef = { ...editingReg };

    if (enumMapText.trim()) {
      try {
        nextReg.enumMap = JSON.parse(enumMapText) as Record<string, string>;
      } catch {
        window.alert('枚举映射 (enumMap) 必须是合法的 JSON 对象，例如 {"0":"关闭","1":"开启"}');
        return;
      }
    } else {
      delete nextReg.enumMap;
    }

    if (bitMapText.trim()) {
      try {
        nextReg.bitMap = JSON.parse(bitMapText) as Record<string, string>;
      } catch {
        window.alert('位图定义 (bitMap) 必须是合法的 JSON 对象，例如 {"0":"急停","1":"电表"}');
        return;
      }
    } else {
      delete nextReg.bitMap;
    }

    const nextRegs = isNewReg
      ? [...config.registers, nextReg]
      : config.registers.map((r) => (r.id === nextReg.id ? nextReg : r));

    const nextConfig: ProtocolConfig = { ...config, registers: nextRegs };
    const check = validateProtocolConfig(nextConfig);
    if (!check.valid) {
      window.alert(`配置校验失败：\n${check.errors.join('\n')}`);
      return;
    }

    onConfigChange(nextConfig);
    setEditingReg(null);
    onNotify(isNewReg ? `已新增寄存器：${nextReg.name}` : `已更新寄存器：${nextReg.name}`);
  };

  const deleteRegister = (id: string) => {
    if (!window.confirm('确认删除该寄存器配置？')) return;
    onConfigChange({
      ...config,
      registers: config.registers.filter((r) => r.id !== id),
    });
  };

  const addGroup = () => {
    const name = newGroupName.trim();
    if (!name) return;
    const id = `grp_${Date.now().toString(36)}`;
    onConfigChange({
      ...config,
      groups: [...config.groups, { id, name, modeTag: newGroupMode }],
    });
    setNewGroupName('');
    setGroupsExpanded(true);
    onNotify(`已新增分组：${name}`);
  };

  const updateGroup = (groupId: string, patch: Partial<GroupDef>) => {
    onConfigChange({
      ...config,
      groups: config.groups.map((g) => (g.id === groupId ? { ...g, ...patch } : g)),
    });
  };

  const moveGroup = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= config.groups.length) return;
    const next = [...config.groups];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    onConfigChange({ ...config, groups: next });
  };

  const deleteGroup = (groupId: string) => {
    const usedCount = config.registers.filter((r) => r.group === groupId).length;
    if (usedCount > 0) {
      window.alert(`该分组下仍有 ${usedCount} 个寄存器，请先将其移到其他分组或删除后再移除此分组。`);
      return;
    }
    if (config.groups.length <= 1) {
      window.alert('至少需要保留一个分组。');
      return;
    }
    onConfigChange({
      ...config,
      groups: config.groups.filter((g) => g.id !== groupId),
    });
    onNotify('已删除分组');
  };

  const filteredRegs = config.registers.filter((r) => {
    const kw = search.trim().toLowerCase();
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
      segMatch
    );
  });

  return (
    <div className="editor-shell">
      <div className="toolbar">
        <div className="toolbar-group">
          <button
            className={`btn ${editorMode === 'visual' ? 'btn-primary' : ''}`}
            onClick={() => setEditorMode('visual')}
          >
            <Table2 size={14} />
            可视化编辑
          </button>
          <button
            className={`btn ${editorMode === 'json' ? 'btn-primary' : ''}`}
            onClick={switchToJson}
          >
            <Code2 size={14} />
            JSON 源码编辑
          </button>
          <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>
            当前共 {config.groups.length} 个分组，{config.registers.length} 项寄存器（修改自动保存至浏览器本地并即时生效）
          </span>
        </div>

        <div className="toolbar-group">
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImportFile(f);
              e.target.value = '';
            }}
          />
          <button className="btn" onClick={() => fileInputRef.current?.click()}>
            <Upload size={13} />
            导入 JSON
          </button>
          <button className="btn" onClick={handleExportJson}>
            <Download size={13} />
            导出 JSON
          </button>
          <button
            className="btn btn-danger"
            onClick={() => {
              if (window.confirm('确认恢复为内置的 aevac_rtx5 默认协议配置？')) {
                onResetDefault();
              }
            }}
          >
            <RotateCcw size={13} />
            恢复默认配置
          </button>
        </div>
      </div>

      <div className="editor-body">
        {editorMode === 'json' ? (
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div className="card-title" style={{ marginBottom: 0 }}>
                协议配置文件 (JSON Schema v{config.schemaVersion})
              </div>
              <div className="toolbar-group">
                <button
                  className="btn btn-xs"
                  onClick={() => {
                    try {
                      setJsonText(JSON.stringify(JSON.parse(jsonText), null, 2));
                    } catch {
                      // ignore
                    }
                  }}
                >
                  格式化
                </button>
                <button className="btn btn-primary" onClick={applyJsonConfig}>
                  校验并应用到工作台
                </button>
              </div>
            </div>

            {jsonErrors.length > 0 && (
              <div className="error-box">
                <strong>配置校验未通过：</strong>
                <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                  {jsonErrors.map((e, idx) => (
                    <li key={idx}>{e}</li>
                  ))}
                </ul>
              </div>
            )}

            <textarea
              className="json-editor-area"
              spellCheck={false}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
            />
          </div>
        ) : (
          <>
            {/* 协议元信息与分组 */}
            <div className="card">
              <div className="card-title">基础协议信息与分组</div>
              <div className="form-grid" style={{ marginBottom: 10 }}>
                <div className="field">
                  <label>协议名称</label>
                  <input
                    className="input"
                    value={config.protocolName}
                    onChange={(e) => onConfigChange({ ...config, protocolName: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>默认从机地址</label>
                  <input
                    type="number"
                    min={0}
                    max={255}
                    className="input mono"
                    value={config.defaultSlaveAddress}
                    onChange={(e) =>
                      onConfigChange({
                        ...config,
                        defaultSlaveAddress: Number(e.target.value) || 1,
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>默认波特率</label>
                  <input
                    type="number"
                    className="input mono"
                    value={config.serialDefaults.baudRate}
                    onChange={(e) =>
                      onConfigChange({
                        ...config,
                        serialDefaults: {
                          ...config.serialDefaults,
                          baudRate: Number(e.target.value) || 115200,
                        },
                      })
                    }
                  />
                </div>
                <div className="field" style={{ gridColumn: 'span 2' }}>
                  <label>新增分组（名称 + 所属模式）</label>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder="分组名称..."
                      value={newGroupName}
                      onChange={(e) => setNewGroupName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') addGroup();
                      }}
                    />
                    <select
                      className="select"
                      value={newGroupMode}
                      onChange={(e) => setNewGroupMode(e.target.value as ModeTag)}
                    >
                      <option value="common">常规模式</option>
                      <option value="accu">ACCU 模式</option>
                      <option value="calibration">RN8209 校表</option>
                    </select>
                    <button className="btn btn-primary" onClick={addGroup} title="新增分组">
                      <Plus size={13} />
                      添加
                    </button>
                  </div>
                </div>
              </div>

              <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
                <button
                  className="btn btn-xs"
                  onClick={() => setGroupsExpanded((v) => !v)}
                  style={{ background: 'transparent', border: 'none', padding: '2px 0' }}
                >
                  {groupsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <span>分组管理 ({config.groups.length} 组 — 可直接编辑名称、模式、说明或调整顺序)</span>
                </button>

                {groupsExpanded && (
                  <div className="group-editor-list">
                    {config.groups.map((g, idx) => {
                      const regCount = config.registers.filter((r) => r.group === g.id).length;
                      return (
                        <div key={g.id} className="group-editor-row">
                          <span className="val-hex" title={`组 ID: ${g.id}`}>
                            {g.id} ({regCount})
                          </span>
                          <input
                            className="input input-sm"
                            value={g.name}
                            onChange={(e) => updateGroup(g.id, { name: e.target.value })}
                            placeholder="分组名称"
                          />
                          <select
                            className="select select-sm"
                            value={g.modeTag ?? 'common'}
                            onChange={(e) => updateGroup(g.id, { modeTag: e.target.value as ModeTag })}
                          >
                            <option value="common">常规 (common)</option>
                            <option value="standard">常规 (standard)</option>
                            <option value="accu">ACCU 模式</option>
                            <option value="calibration">RN8209 校表</option>
                          </select>
                          <input
                            className="input input-sm"
                            value={g.description ?? ''}
                            onChange={(e) =>
                              updateGroup(g.id, { description: e.target.value || undefined })
                            }
                            placeholder="分组说明（可选）"
                          />
                          <div style={{ display: 'flex', gap: 3 }}>
                            <button
                              className="btn btn-xs"
                              disabled={idx === 0}
                              onClick={() => moveGroup(idx, -1)}
                              title="上移"
                            >
                              <ArrowUp size={12} />
                            </button>
                            <button
                              className="btn btn-xs"
                              disabled={idx === config.groups.length - 1}
                              onClick={() => moveGroup(idx, 1)}
                              title="下移"
                            >
                              <ArrowDown size={12} />
                            </button>
                            <button
                              className="btn btn-xs btn-danger"
                              onClick={() => deleteGroup(g.id)}
                              title="删除空分组"
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* 寄存器列表 */}
            <div className="card" style={{ padding: 0, display: 'flex', flexDirection: 'column' }}>
              <div className="toolbar">
                <div className="toolbar-group">
                  <strong>寄存器定义表 ({filteredRegs.length})</strong>
                  <input
                    className="input input-sm"
                    style={{ width: 200 }}
                    placeholder="筛选寄存器..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
                <button
                  className="btn btn-primary"
                  onClick={() => openRegModal(createEmptyRegister(config.groups[0]?.id ?? 'default'), true)}
                >
                  <Plus size={14} />
                  新增寄存器
                </button>
              </div>

              <div style={{ overflowX: 'auto', maxHeight: 'calc(100vh - 280px)', overflowY: 'auto' }}>
                <table className="reg-table">
                  <thead>
                    <tr>
                      <th>名称 / 编号</th>
                      <th>分组</th>
                      <th>地址</th>
                      <th>长度</th>
                      <th>读/写指令</th>
                      <th>数据类型</th>
                      <th>读写状态</th>
                      <th>模式标签</th>
                      <th style={{ width: 110 }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRegs.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <span className="reg-name">{r.name}</span>{' '}
                          {r.code && <span className="val-hex">({r.code})</span>}
                        </td>
                        <td>{config.groups.find((g) => g.id === r.group)?.name ?? r.group}</td>
                        <td className="mono">
                          {r.segments && r.segments.length > 1
                            ? formatRegisterAddressSummary(r)
                            : `${formatAddressHex(r.address)} (${r.address})`}
                        </td>
                        <td className="mono">{r.length}</td>
                        <td className="mono">
                          {r.access !== 'wo' ? `R:${r.readFunc ?? 3}` : '-'} /{' '}
                          {r.access !== 'ro' ? `W:${r.writeFunc ?? (r.length > 1 ? 16 : 6)}` : '-'}
                        </td>
                        <td className="mono">{r.dataType}</td>
                        <td>
                          <span
                            className={`badge ${
                              r.access === 'ro'
                                ? 'badge-ro'
                                : r.access === 'wo'
                                  ? 'badge-wo'
                                  : 'badge-rw'
                            }`}
                          >
                            {r.access.toUpperCase()}
                          </span>
                        </td>
                        <td>
                          <span className="badge badge-mode">{r.modeTag ?? 'common'}</span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button className="btn btn-xs" onClick={() => openRegModal(r, false)}>
                              <Pencil size={12} />
                              编辑
                            </button>
                            <button className="btn btn-xs btn-danger" onClick={() => deleteRegister(r.id)}>
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </div>

      {/* 寄存器编辑弹窗 */}
      {editingReg && (
        <div className="modal-backdrop" onClick={() => setEditingReg(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="card-title" style={{ marginBottom: 0 }}>
              {isNewReg ? '新增寄存器' : `编辑寄存器：${editingReg.name}`}
            </div>

            <div className="form-grid">
              <div className="field">
                <label>寄存器 ID（唯一）</label>
                <input
                  className="input mono"
                  disabled={!isNewReg}
                  value={editingReg.id}
                  onChange={(e) => setEditingReg({ ...editingReg, id: e.target.value })}
                />
              </div>
              <div className="field">
                <label>逻辑编号（如 P001）</label>
                <input
                  className="input mono"
                  value={editingReg.code ?? ''}
                  onChange={(e) => setEditingReg({ ...editingReg, code: e.target.value })}
                />
              </div>
              <div className="field">
                <label>寄存器名称 *</label>
                <input
                  className="input"
                  value={editingReg.name}
                  onChange={(e) => setEditingReg({ ...editingReg, name: e.target.value })}
                />
              </div>
              <div className="field">
                <label>所属分组 *</label>
                <select
                  className="select"
                  value={editingReg.group}
                  onChange={(e) => setEditingReg({ ...editingReg, group: e.target.value })}
                >
                  {config.groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>地址 (支持 0x 十六进制或十进制)</label>
                <input
                  className="input mono"
                  disabled={Boolean(editingReg.segments && editingReg.segments.length > 1)}
                  title={
                    editingReg.segments && editingReg.segments.length > 1
                      ? '分段寄存器的地址与长度请在 JSON 源码模式中编辑 segments'
                      : undefined
                  }
                  value={String(editingReg.address)}
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    const parsed = raw.startsWith('0x') || raw.startsWith('0X')
                      ? parseInt(raw, 16)
                      : Number(raw);
                    if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 0xffff) {
                      setEditingReg({ ...editingReg, address: parsed });
                    }
                  }}
                />
              </div>
              <div className="field">
                <label>寄存器长度 (个)</label>
                <input
                  type="number"
                  min={1}
                  max={125}
                  className="input mono"
                  disabled={Boolean(editingReg.segments && editingReg.segments.length > 1)}
                  title={
                    editingReg.segments && editingReg.segments.length > 1
                      ? '分段寄存器的地址与长度请在 JSON 源码模式中编辑 segments'
                      : undefined
                  }
                  value={editingReg.length}
                  onChange={(e) =>
                    setEditingReg({ ...editingReg, length: Math.max(1, Number(e.target.value) || 1) })
                  }
                />
              </div>
              <div className="field">
                <label>读写状态</label>
                <select
                  className="select"
                  value={editingReg.access}
                  onChange={(e) =>
                    setEditingReg({ ...editingReg, access: e.target.value as AccessMode })
                  }
                >
                  <option value="rw">读写 (RW)</option>
                  <option value="ro">只读 (RO)</option>
                  <option value="wo">只写 (WO)</option>
                </select>
              </div>
              <div className="field">
                <label>数据类型</label>
                <select
                  className="select mono"
                  value={editingReg.dataType}
                  onChange={(e) =>
                    setEditingReg({ ...editingReg, dataType: e.target.value as RegisterDataType })
                  }
                >
                  {DATA_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>读指令功能码</label>
                <select
                  className="select mono"
                  value={editingReg.readFunc ?? 3}
                  onChange={(e) =>
                    setEditingReg({
                      ...editingReg,
                      readFunc: Number(e.target.value) as ModbusFunctionCode,
                    })
                  }
                >
                  {FUNC_CODES.map((fc) => (
                    <option key={fc} value={fc}>
                      0x{fc.toString(16).padStart(2, '0').toUpperCase()} ({fc})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>写指令功能码</label>
                <select
                  className="select mono"
                  value={editingReg.writeFunc ?? 6}
                  onChange={(e) =>
                    setEditingReg({
                      ...editingReg,
                      writeFunc: Number(e.target.value) as ModbusFunctionCode,
                    })
                  }
                >
                  {FUNC_CODES.map((fc) => (
                    <option key={fc} value={fc}>
                      0x{fc.toString(16).padStart(2, '0').toUpperCase()} ({fc})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>字序 (多寄存器)</label>
                <select
                  className="select mono"
                  value={editingReg.byteOrder ?? 'ABCD'}
                  onChange={(e) =>
                    setEditingReg({ ...editingReg, byteOrder: e.target.value as ByteOrder })
                  }
                >
                  <option value="ABCD">ABCD (大端高字在前)</option>
                  <option value="CDAB">CDAB (低字在前)</option>
                  <option value="BADC">BADC</option>
                  <option value="DCBA">DCBA</option>
                </select>
              </div>
              <div className="field">
                <label>模式标签</label>
                <select
                  className="select"
                  value={editingReg.modeTag ?? 'common'}
                  onChange={(e) =>
                    setEditingReg({ ...editingReg, modeTag: e.target.value as ModeTag })
                  }
                >
                  <option value="common">common (通用)</option>
                  <option value="standard">standard (常规模式)</option>
                  <option value="accu">accu (ACCU 模式)</option>
                  <option value="calibration">calibration (校表模式)</option>
                </select>
              </div>
              <div className="field">
                <label>缩放因子 scale (可选)</label>
                <input
                  type="number"
                  step="any"
                  className="input mono"
                  placeholder="如 0.1 / 0.01"
                  value={editingReg.scale ?? ''}
                  onChange={(e) =>
                    setEditingReg({
                      ...editingReg,
                      scale: e.target.value === '' ? undefined : Number(e.target.value),
                    })
                  }
                />
              </div>
              <div className="field">
                <label>单位 unit (可选)</label>
                <input
                  className="input"
                  placeholder="V / A / W / kWh"
                  value={editingReg.unit ?? ''}
                  onChange={(e) => setEditingReg({ ...editingReg, unit: e.target.value || undefined })}
                />
              </div>
              <div className="field">
                <label>Trigger 触发值 (可选)</label>
                <input
                  type="number"
                  className="input mono"
                  placeholder="如 65280 (0xFF00)"
                  value={editingReg.triggerValue ?? ''}
                  onChange={(e) =>
                    setEditingReg({
                      ...editingReg,
                      triggerValue: e.target.value === '' ? undefined : Number(e.target.value),
                    })
                  }
                />
              </div>
              <div className="field" style={{ justifyContent: 'flex-end' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={Boolean(editingReg.isolatedWrite)}
                    onChange={(e) =>
                      setEditingReg({ ...editingReg, isolatedWrite: e.target.checked || undefined })
                    }
                  />
                  禁止批量写合并 (isolatedWrite)
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={Boolean(editingReg.dangerous)}
                    onChange={(e) =>
                      setEditingReg({ ...editingReg, dangerous: e.target.checked || undefined })
                    }
                  />
                  高风险操作二次确认
                </label>
              </div>
            </div>

            <div className="field">
              <label>说明 description</label>
              <input
                className="input"
                value={editingReg.description ?? ''}
                onChange={(e) => setEditingReg({ ...editingReg, description: e.target.value || undefined })}
              />
            </div>

            <div className="form-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
              <div className="field">
                <label>枚举映射 JSON (enumMap，可选)</label>
                <textarea
                  className="textarea mono"
                  rows={4}
                  placeholder='{"0": "关闭", "1": "开启"}'
                  value={enumMapText}
                  onChange={(e) => setEnumMapText(e.target.value)}
                />
              </div>
              <div className="field">
                <label>位图定义 JSON (bitMap，可选)</label>
                <textarea
                  className="textarea mono"
                  rows={4}
                  placeholder='{"0": "急停", "1": "电表故障"}'
                  value={bitMapText}
                  onChange={(e) => setBitMapText(e.target.value)}
                />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="btn" onClick={() => setEditingReg(null)}>
                取消
              </button>
              <button className="btn btn-primary" onClick={saveRegModal}>
                保存寄存器
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
