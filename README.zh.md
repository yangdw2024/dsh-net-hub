<div align="center">

# dsh-net-hub · 网络中枢

**面向 DeepSeek Harness（DSH）的跨平台零依赖网络 X 光机、多线路本地端口共享器、AI 端点 TTFT 测速台与实时代理驾驶舱。**

[![npm](https://img.shields.io/npm/v/dsh-net-hub?color=2563eb)](https://www.npmjs.com/package/dsh-net-hub)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-64748b.svg)](#跨平台支持)

[English](README.md) | **简体中文**

</div>

---

## 为什么做 `dsh-net-hub`？

每个 DSH 用户日常都会遇到宿主机网络与本地服务的 4 大高频痛点：
1. **“开了 TUN / 代理后，为什么学校内网 / 公司网站 / GitHub 突然 `ERR_CONNECTION_CLOSED`？”**
2. **“浏览器明明能上网，为什么终端里 `git clone`、`npm install`、`pip install` 全都超时？”**
3. **“本机跑了 Ollama / Antigravity / LoomGate / Vite，怎么安全共享给手机、寝室或家里电脑，又不想裸奔暴露？”**
4. **“手头好几个 OpenAI / Anthropic 端点，到底哪个模型全、TTFT 最低、tok/s 最快？”**

**`dsh-net-hub` 坚持「零前置依赖、零个人路径硬编码」**：任何人从插件市场安装后第 1 分钟即可 100% 使用 4 大通用核心引擎；如果本机刚好装了 Clash Verge / Mihomo、Tailscale、Caddy v2、`cloudflared`、v2rayN、LoomGate、Antigravity Tools 或 CC Switch，则自动发现并解锁实时驾驶舱，未安装的组件自动隐藏不占版面。

---

## 核心功能

### 1. 通用核心引擎（Windows / macOS / Linux 开箱即用，零外部依赖）
- **任意网址 / API X 光透视**：一键并发对比多路 DNS（自动揪出校园网/内网 Split-Horizon DNS 与 Fake-IP `198.18.x`）、直连 vs 本地代理双路竞速（真实 HTTPS `CONNECT + TLSv1.3` 握手）、TLS 证书检查与一键排障建议。
- **终端与包管理器代理一键对齐**：自动扫描活跃代理端口，勾选一键同步或清空 **Git、npm、pnpm、pip（`pip.ini`/`pip.conf`）** 全局代理，并生成 PowerShell / Bash / Zsh / Fish 环境变量命令。
- **跨平台端口雷达 + 多线路共享引擎**：
  - 自动扫描本机活跃监听端口、进程名、PID 与绑定范围（Windows PowerShell / macOS `lsof` / Linux `ss`）。
  - **线路 1 · 内置零依赖 L7 反向代理**：秒级把任意 `127.0.0.1` 服务共享到局域网 / Tailscale，支持 **LLM 流式 SSE 零缓冲透传、客户端断流立即中止上游防空跑扣费、可选随机 Bearer Token (`nh_...`) 保护、实时请求流水日志与纯离线 SVG 二维码弹窗**。
  - **线路 2 · Cloudflare Quick Tunnel**：检测到 `cloudflared` 时一键生成公网 `https://*.trycloudflare.com`，**默认自动串联内置反代 + Bearer Token 保护**，避免公网裸奔。
  - **线路 3 · Caddy v2 工作台**：可视化生成多路由 `Caddyfile`（内置 `flush_interval -1`）、`caddy validate` 语法校验与 `:2019` Admin API 零停机热重载。
  - **线路 4 · SSH 反向隧道**：一键生成带保活参数的 `ssh -N -R` 与 `ProxyJump` 跳板配置。
- **AI 端点测速实验室**：自动发现本机 Ollama（`:11434`）、LM Studio（`:1234`）、vLLM（`:8000`）、LoomGate（`:8787`）、Antigravity（`:8045`）；支持任意端点拉取 `/v1/models`、显式触发轻量流式基准测试（`max_tokens=32`，精准测量 **TTFT 首字延迟与 tok/s 吞吐**）以及 5 大工具接入配置一键复制。

### 2. 自动发现的生态驾驶舱（未安装自动隐藏）
- **Mihomo / Clash Verge 实时驾驶舱**：Windows 直连 Named Pipe、macOS/Linux 直连 Unix Socket、兜底 HTTP 控制面，提供实时上下行网速、一键切换 `规则/全局/直连`、节点测速切换、活跃连接追踪（搜索域名/进程 + **一键加直连 / 一键断开**）。
- **Tailscale Mesh & 本地网关联动**：实时展示本机与节点坐标、SSH 跳板配置、Antigravity 局域网安全开关、v2rayN 多内核清单与 CC Switch 概览。

### 3. UI 与 Agent 双端复用
左侧边栏 **「网络中枢」** 面板中的所有能力都通过同一个 **`net_hub`** 工具暴露给 DSH Agent，AI 遇到联网报错或需要临时暴露本地端口时可直接调用。

---

## 安装方式

在 DeepSeek Harness **设置 → 插件** 中搜索 `dsh-net-hub` 安装，或在终端执行：

```bash
dsh plugin add dsh-net-hub
```

---

## 安全与隐私边界

- **全链路脱敏（`src/redact.js`）**：配置读取严格采用字段白名单 + 递归脱敏，绝不泄露 `api_key`、`token`、`password`、订阅链接；AI 实验室输入的临时 Key 仅在内存透传，绝不落盘。
- **Loopback 围栏**：所有 `/api/dsh-net-hub/*` 路由强制校验回环连接并拒绝 `X-Forwarded-For` / `CF-Connecting-IP`（返回 `403`）。
- **修改必备份**：所有文件写入均先生成带时间戳 `.bak` 备份再原子替换。
- **干净回收**：停用或卸载插件时自动关闭所有托管的反代服务器、Cloudflare 隧道与 Caddy 子进程。

---

## 仓库地图（写给人类与 AI 开发者）

读代码或二次开发请直接按表定位：

| 路径 | 职责 |
| :--- | :--- |
| `index.js` | Host 入口、`mountOnce` 防重入、Loopback 鉴权路由与 `net_hub` Agent 工具注册。 |
| `client.js` | 零构建 Web GUI（`sidebar.panellist` + `main` 面板）、5 大页签、设置弹窗与离线 SVG 二维码编码器。 |
| `src/service.js` | `NetHubService` 业务总装（UI 与 Agent 工具共享同一套方法）。 |
| `src/platform.js` | 跨平台系统抽象层（Win/Mac/Linux 网卡、物理 DNS、监听端口解析与可执行文件发现）。 |
| `src/settings.js` | `~/.dsh/net-hub/settings.json` 持久化设置（零个人硬编码默认值）。 |
| `src/lines/` | 多线路共享层：`index.js`（`LineRegistry`）、`cloudflared.js`、`ssh-tunnel.js`。新增线路见 [`docs/LINE_INTEGRATION.md`](docs/LINE_INTEGRATION.md)。 |
| `src/adapters/` | 独立领域适配器：`xray.js`、`port-radar.js`、`builtin-proxy.js`、`ai-lab.js`、`dev-proxy-sync.js`、`mihomo-live.js`、`clash-verge.js`、`caddy.js`、`tailscale.js`、`v2rayn.js`、`ai-gateways.js`、`doctor.js`。 |
| `docs/ARCHITECTURE_GUIDE.md` | 完整网络原理与 Clash / v2rayN / Caddy / Tailscale / LoomGate 实战架构手册。 |
| `tests/net-hub.test.js` | `node --test` 单元与集成测试套件。 |

### 排障速查
- **Mihomo 驾驶舱没出现**：查看 `src/adapters/mihomo-live.js` 的 `_discover()`（检查 Named Pipe / Unix Socket / `:9097` 控制面）。
- **端口雷达在 macOS/Linux 上没显示进程名**：查看 `src/platform.js` 的 `parseLsofListenOutput` / `parseSsListenOutput`（部分系统端口需要权限才能读 PID）。
- **Caddy 校验或启动报错**：查看 `src/adapters/caddy.js`（裸 IP 监听需 `http://` 前缀，`:2019` Admin 请求必须带 `Origin` 头）。

## 开源协议

MIT © [yangdw2024](https://github.com/yangdw2024)
