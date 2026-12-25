export type AccessMode = 'ro' | 'wo' | 'rw';

export type ModbusFunctionCode = 1 | 2 | 3 | 4 | 5 | 6 | 15 | 16;

export type RegisterDataType =
  | 'uint16'
  | 'int16'
  | 'uint32'
  | 'int32'
  | 'uint64'
  | 'float32'
  | 'string'
  | 'ipv4'
  | 'mac'
  | 'bitmask'
  | 'datetime_packed'
  | 'trigger'
  | 'hex';

export type ByteOrder = 'ABCD' | 'CDAB' | 'BADC' | 'DCBA';

export type ModeTag = 'common' | 'standard' | 'accu' | 'calibration';

export type TransportKind = 'serial' | 'ble';

export interface SerialDefaults {
  baudRate: number;
  dataBits: 7 | 8;
  stopBits: 1 | 2;
  parity: 'none' | 'even' | 'odd';
  timeoutMs: number;
  frameGapMs: number;
}

export interface GroupDef {
  id: string;
  name: string;
  modeTag?: ModeTag;
  /** 允许展示的传输通道；省略时默认仅串口 ['serial'] */
  transports?: TransportKind[];
  description?: string;
}

export interface RegisterSegment {
  /** 该分段的零基寄存器地址 */
  address: number;
  /** 该分段占用的 16 位寄存器个数 */
  length: number;
  /** 可选逻辑编号，如 P189-P220、P483-P514 */
  code?: string;
}

export interface RegisterDef {
  id: string;
  name: string;
  /** 逻辑编号，如 P001、CAL_CMD，便于查阅 */
  code?: string;
  group: string;
  /** 零基寄存器地址（分段寄存器时为首段起始地址；支持十进制整数，展示时可同时看 Hex/Dec） */
  address: number;
  /** 占用的 16 位寄存器总个数（分段寄存器时等于各段 length 之和） */
  length: number;
  /** 可选：非连续分段寄存器定义（按逻辑拼接顺序排列，自动拆分为多次 0x03/0x10 帧读写） */
  segments?: RegisterSegment[];
  /** 读指令功能码，如 3 (0x03) / 4 (0x04) */
  readFunc?: ModbusFunctionCode;
  /** 写指令功能码，如 6 (0x06) / 16 (0x10) */
  writeFunc?: ModbusFunctionCode;
  /** 读写权限 */
  access: AccessMode;
  /** 数据类型 */
  dataType: RegisterDataType;
  /** 多寄存器字/字节序，默认 ABCD（高字在前，高字节在前） */
  byteOrder?: ByteOrder;
  /** 物理值 = 原始值 * scale；写入时 原始值 = Math.round(物理值 / scale) */
  scale?: number;
  unit?: string;
  /** 枚举映射，key 为数值字符串 */
  enumMap?: Record<string, string>;
  /** 位图定义，key 为 bit 序号（"0".."15"） */
  bitMap?: Record<string, string>;
  /** trigger 类型的默认写入值，例如 0xFF00 (65280) */
  triggerValue?: number;
  /** trigger 类型是否需要二次确认（如恢复出厂、复位、清三元组） */
  dangerous?: boolean;
  /** 模式标签：common 通用 / standard 常规模式 / accu ACCU模式 / calibration 校表模式 */
  modeTag?: ModeTag;
  /** 允许展示的传输通道；省略时默认仅串口 ['serial'] */
  transports?: TransportKind[];
  /** 若为 true，批量写时不允许与相邻寄存器合并，必须独立写入（如 RN8209C 0x0302 命令寄存器） */
  isolatedWrite?: boolean;
  description?: string;
}

export type QuickViewMode = 'standard' | 'accu' | 'calibration';

export type QuickSectionIcon = 'device' | 'server' | 'ethernet' | 'wifi' | 'cellular' | 'gauge' | 'wrench' | 'card';

export interface QuickSectionDef {
  id: string;
  title: string;
  subtitle?: string;
  icon?: QuickSectionIcon;
  /** 适用的模式视图列表；省略时在所有模式下均显示 */
  modes?: QuickViewMode[];
  /** 允许展示的传输通道；省略时默认仅串口 ['serial'] */
  transports?: TransportKind[];
  /** 在卡片顶部以 KPI 芯片醒目展示的寄存器 ID（应包含在 registerIds 中） */
  kpiRegisterIds?: string[];
  /** 按展示顺序引用的寄存器 ID 列表 */
  registerIds: string[];
}

export interface ProtocolConfig {
  schemaVersion: string;
  protocolName: string;
  description?: string;
  defaultSlaveAddress: number;
  serialDefaults: SerialDefaults;
  groups: GroupDef[];
  /** 常用配置卡片分区（可选，按寄存器 id 引用，不复制定义） */
  quickSections?: QuickSectionDef[];
  /** 常用配置顶部快捷动作寄存器 ID（可选，如保存参数、软件复位） */
  quickActionIds?: string[];
  registers: RegisterDef[];
}

export interface RegisterRuntimeValue {
  rawRegs: number[];
  rawHex: string;
  displayValue: string;
  editValue: string;
  updatedAt: number;
  error?: string;
}

export interface RegisterFeedback {
  status: 'pending' | 'read_ok' | 'write_ok' | 'error';
  changed?: boolean;
  changedUntil?: number;
  seq: number;
}
