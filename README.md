# Modbus RTU 工作台 (`modbus-workbench`)

面向 `aevac_rtx5` 交流充电桩固件的 Web 上位机（Vite + React + TypeScript），支持 GitHub Pages 静态部署与本地调试。

## 页面路由与通道分离

本项目采用 Vite 多入口（MPA）静态子目录构建，串口与蓝牙通道完全分离，页面内不提供互相切换按钮，如需跨设备切换请直接修改 URL：

| 路径 | 线上地址示例（GitHub Pages） | 用途 |
| --- | --- | --- |
| `/` | `https://spike-jojo.github.io/modbus-workbench/` | 自动分流入口：识别手机/平板/iOS Bluefy 自动重定向至 `./ble/`，PC 自动重定向至 `./serial/`，并保留查询参数（如 `?pages=1`）与 `#hash` |
| `/serial/` | `https://spike-jojo.github.io/modbus-workbench/serial/` | 串口工作台：Web Serial 通讯、波特率/校验位设置、YMODEM 升级、协议配置、串口日志与本地日志转发、串口模拟设备 |
| `/ble/` | `https://spike-jojo.github.io/modbus-workbench/ble/` | 无感蓝牙工作台：Web Bluetooth 透传连接、无感蓝牙专控卡片、设备 PIN / 恢复密钥加密认证、蓝牙报文监控、蓝牙模拟设备 |

> 访问无尾斜杠的 `/serial` 或 `/ble` 时，GitHub Pages 与本地 `dev`/`preview` 服务均会自动重定向到带尾斜杠的 `/serial/` 或 `/ble/`。

## 常用命令

```sh
npm run dev        # 启动本地开发服务（默认端口 5178，内置日志转发接口）
npm test           # 运行 Vitest 单元测试
npm run build      # TypeScript 校验并构建多入口静态产物至 dist/
npm run preview    # 本地预览 dist/ 构建产物
npm run log-relay  # 独立启动串口日志 TCP/HTTP 转发服务
```

## 线上部署

推送至 `main` 分支后，由 `.github/workflows/deploy-pages.yml` 自动执行 `npm run build` 并发布 `./dist` 到 GitHub Pages。
可通过 GitHub Actions Secret `VITE_CONFIG_ADMIN_HASH` 覆盖串口页线上模式的协议配置解锁口令哈希；本地预览线上权限模式可在 URL 后附加 `?pages=1`（如 `http://localhost:5178/serial/?pages=1`）。
