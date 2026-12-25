export type TransportChannel = 'serial' | 'ble';

export interface DeviceEnvSnapshot {
  userAgent: string;
  userAgentDataMobile?: boolean;
  maxTouchPoints?: number;
}

const MOBILE_UA_PATTERN =
  /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Windows Phone|HarmonyOS|OpenHarmony|Mobile|Bluefy/i;

const MAC_UA_PATTERN = /Macintosh|Mac OS X/i;

export function readCurrentDeviceEnv(): DeviceEnvSnapshot {
  if (typeof navigator === 'undefined') {
    return { userAgent: '' };
  }
  const navWithUaData = navigator as Navigator & {
    userAgentData?: { mobile?: boolean };
  };
  return {
    userAgent: navigator.userAgent || '',
    userAgentDataMobile:
      typeof navWithUaData.userAgentData?.mobile === 'boolean'
        ? navWithUaData.userAgentData.mobile
        : undefined,
    maxTouchPoints: typeof navigator.maxTouchPoints === 'number' ? navigator.maxTouchPoints : 0,
  };
}

/**
 * 判断当前是否属于移动设备（手机 / 平板 / iOS Bluefy）：
 * - 优先采信 User-Agent Client Hints 的 `mobile` 标志；
 * - 匹配 Android / iOS / HarmonyOS / Mobile / Bluefy 等 UA；
 * - 兼容 iPadOS 桌面版 UA 伪装（Macintosh + 多点触控），但不误判 Windows 触屏笔记本。
 */
export function isMobileDevice(env: DeviceEnvSnapshot = readCurrentDeviceEnv()): boolean {
  if (env.userAgentDataMobile === true) {
    return true;
  }
  const ua = env.userAgent || '';
  if (MOBILE_UA_PATTERN.test(ua)) {
    return true;
  }
  if (MAC_UA_PATTERN.test(ua) && (env.maxTouchPoints ?? 0) > 1) {
    return true;
  }
  return false;
}

/**
 * 根路径自动分流规则：移动设备进入蓝牙通道，PC 进入串口通道。
 */
export function detectPreferredChannel(
  env: DeviceEnvSnapshot = readCurrentDeviceEnv()
): TransportChannel {
  return isMobileDevice(env) ? 'ble' : 'serial';
}

/**
 * 基于当前根入口 URL 生成目标通道子目录地址，并保留原有查询参数与 hash。
 * 例如：
 * - https://spike-jojo.github.io/modbus-workbench/?pages=1 -> .../modbus-workbench/serial/?pages=1
 * - https://spike-jojo.github.io/modbus-workbench          -> .../modbus-workbench/ble/
 * - http://localhost:5178/index.html?pages=1#top           -> http://localhost:5178/serial/?pages=1#top
 */
export function buildChannelRedirectUrl(
  currentHref: string,
  channel: TransportChannel
): string {
  const current = new URL(currentHref);
  if (!current.pathname.endsWith('/') && !/\.html?$/i.test(current.pathname)) {
    current.pathname = `${current.pathname}/`;
  }
  const target = new URL(`./${channel}/`, current);
  target.search = current.search;
  target.hash = current.hash;
  return target.toString();
}
