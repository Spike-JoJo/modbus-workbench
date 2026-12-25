import { describe, expect, it } from 'vitest';
import {
  buildChannelRedirectUrl,
  detectPreferredChannel,
  isMobileDevice,
} from './channelRouting';

describe('channelRouting device detection', () => {
  it('routes mobile phones, tablets, HarmonyOS, and iOS Bluefy to ble', () => {
    const mobileCases = [
      {
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
        maxTouchPoints: 5,
      },
      {
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
        userAgentDataMobile: true,
        maxTouchPoints: 5,
      },
      {
        userAgent:
          'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        userAgentDataMobile: false,
        maxTouchPoints: 5,
      },
      {
        userAgent:
          'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 ArkWeb/4.1.6.1 Mobile Safari/537.36',
        maxTouchPoints: 5,
      },
      {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Bluefy/2.1',
        maxTouchPoints: 5,
      },
      {
        // iPadOS 请求桌面版网站时的 UA 伪装（Mac UA + 多点触控）
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
        maxTouchPoints: 5,
      },
      {
        userAgent: 'CustomBrowser/1.0',
        userAgentDataMobile: true,
        maxTouchPoints: 0,
      },
    ];

    for (const env of mobileCases) {
      expect(isMobileDevice(env)).toBe(true);
      expect(detectPreferredChannel(env)).toBe('ble');
    }
  });

  it('routes desktop PCs (including Windows touchscreen laptops) to serial', () => {
    const desktopCases = [
      {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        userAgentDataMobile: false,
        maxTouchPoints: 0,
      },
      {
        // Windows 触屏笔记本不应被误判为手机
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        userAgentDataMobile: false,
        maxTouchPoints: 10,
      },
      {
        userAgent:
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        maxTouchPoints: 0,
      },
    ];

    for (const env of desktopCases) {
      expect(isMobileDevice(env)).toBe(false);
      expect(detectPreferredChannel(env)).toBe('serial');
    }
  });
});

describe('channelRouting redirect URL builder', () => {
  it('resolves GitHub Pages project subpath with or without trailing slash', () => {
    expect(
      buildChannelRedirectUrl('https://spike-jojo.github.io/modbus-workbench/', 'serial')
    ).toBe('https://spike-jojo.github.io/modbus-workbench/serial/');

    expect(
      buildChannelRedirectUrl('https://spike-jojo.github.io/modbus-workbench/', 'ble')
    ).toBe('https://spike-jojo.github.io/modbus-workbench/ble/');

    expect(
      buildChannelRedirectUrl('https://spike-jojo.github.io/modbus-workbench', 'ble')
    ).toBe('https://spike-jojo.github.io/modbus-workbench/ble/');

    expect(
      buildChannelRedirectUrl('https://spike-jojo.github.io/modbus-workbench/index.html', 'ble')
    ).toBe('https://spike-jojo.github.io/modbus-workbench/ble/');
  });

  it('preserves query parameters and hash fragments across redirect', () => {
    expect(buildChannelRedirectUrl('http://localhost:5178/?pages=1#debug', 'serial')).toBe(
      'http://localhost:5178/serial/?pages=1#debug'
    );

    expect(
      buildChannelRedirectUrl(
        'https://spike-jojo.github.io/modbus-workbench/index.html?pages=1&foo=bar#top',
        'ble'
      )
    ).toBe('https://spike-jojo.github.io/modbus-workbench/ble/?pages=1&foo=bar#top');
  });

  it('handles root domain deployment cleanly', () => {
    expect(buildChannelRedirectUrl('https://tool.example.com/', 'ble')).toBe(
      'https://tool.example.com/ble/'
    );
    expect(buildChannelRedirectUrl('https://tool.example.com/', 'serial')).toBe(
      'https://tool.example.com/serial/'
    );
  });
});
