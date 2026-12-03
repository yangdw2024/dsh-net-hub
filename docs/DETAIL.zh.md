![网络中枢与 AI 网关协同面板：聚合 Tailscale 多机专网、Caddy 反向代理、Clash/v2rayN 与 LoomGate/Antigravity 网关](preview.svg)

# 网络中枢 (`dsh-net-hub`)

面向 DeepSeek Harness (DSH) 的网络诊断与 AI 网关工作台：

- **内置零依赖能力**：本机活跃端口雷达（带系统进程保护的安全 Kill PID）、内置 L7 反向代理共享器（默认启用 Bearer Token 鉴权、支持 SSE 流式首字耗时 TTFT、脱敏请求抓包与重放）、URL X 光探测、AI 端点测速实验室以及 Git/npm/pnpm/pip 代理同步。
- **可选前置外部工具**：
  - `cloudflared`（自动探测 `~/.dsh/cloudflared` 或 `PATH`）：用于拉起 Cloudflare Quick Tunnel（`*.trycloudflare.com`）。
  - `caddy`（Caddy v2）：用于本地多路由反向代理管理。
  - `tailscale`（仅调用只读 `tailscale status --json` 展示状态与 IP）及 `ssh`（跳板命令模板）。
  - Clash Verge / Mihomo 本地控制接口（`127.0.0.1:9097` / `9090`）。

## 外网探测地址与安全风险说明

- **外网探测目标**：`xray`、`ai_probe`、`ai_benchmark` 与 `diagnose` 会向用户指定的目标 URL/主机发起探测连接以测量 DNS、TLS 握手与延迟。
- **全局代理修改与端口暴露风险**：`dev_proxy_sync` 会修改用户级 `git`、`npm`、`pnpm`、`pip` 代理配置（写入前生成 `.bak` 备份）；`share_create` / `tunnel_start` 可将本地端口共享到局域网或公网（默认前置 Bearer Token 鉴权）。所有通过 Agent 工具调用的修改配置、改代理与暴露端口操作均强制经过 `ctx.approval` 人工审批；修改 `caddyBinary`/`cloudflaredBinary`、传入原始 `caddyfile` 及关闭 Token 保护仅限在已鉴权的 DSH Web UI 中操作。
