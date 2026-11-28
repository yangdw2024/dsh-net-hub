# 全栈个人网络与 AI 网关架构实战手册

> 结合你本机真实环境（**Clash Verge Rev + v2rayN + Caddy v2.11.9 + Tailscale + Antigravity Tools + CC Switch + LoomGate**），从网络底层到开源软件工程范式一次讲透。

---

## 一、建立一张全栈心智地图（6 层架构）

很多人一开始会混淆 Clash、v2rayN、Caddy、Tailscale、Antigravity Tools、CC Switch、LoomGate——看起来都在“做代理/转发”，其实它们分工在**完全不同的层次**：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 第 6 层：AI 编程客户端 / Agent 运行时                                    │
│   DSH / Claude Code / Codex CLI / Gemini CLI / Cursor                   │
│   └─ 管配置切换的软件：CC Switch（~/.cc-switch/cc-switch.db 原子写入）    │
├─────────────────────────────────────────────────────────────────────────┤
│ 第 5 层：AI 协议与路由网关层（懂 LLM 语义：Cache / Thinking / Stream）   │
│   • LoomGate (:8787, 你自研) — Canonical IR、前缀缓存粘滞、断流止损、轨迹 │
│   • Antigravity Tools (:8045) — 多账号 OAuth 号池与本地反代              │
├─────────────────────────────────────────────────────────────────────────┤
│ 第 4 层：L7 入口反向代理与 TLS 网关（把多个本地服务聚合为一个体面入口）   │
│   • Caddy v2 (caddy_windows_amd64.exe) — 单端口分流、自动 HTTPS、鉴权    │
├─────────────────────────────────────────────────────────────────────────┤
│ 第 3 层：跨网加密组网层（把实验室、寝室、家里变成同一张私密局域网）       │
│   • Tailscale (100.107.85.55 / Private) — WireGuard 端到端加密覆盖网     │
├─────────────────────────────────────────────────────────────────────────┤
│ 第 2 层：出站分流与科学上网层（决定哪些流量直连校园网、哪些走海外节点）   │
│   • Clash Verge Rev (Mihomo TUN)  或  v2rayN (Xray / sing-box / Mihomo) │
├─────────────────────────────────────────────────────────────────────────┤
│ 第 1 层：操作系统网络栈与安全边界                                        │
│   • 物理网卡 (以太网 2: 10.120.100.247) + 校内 DNS (202.198.192.39)     │
│   • 监听绑定 (127.0.0.1 vs 0.0.0.0/::) + Windows 防火墙 (Private/Public)│
└─────────────────────────────────────────────────────────────────────────┘
```

**一句话记住每个工具的核心角色：**
- **Clash Verge / v2rayN** = **出站门卫**（我访问别人时，走国内直连还是走海外代理？）。
- **Caddy** = **入站前台**（别人访问我时，统一从一个入口进来，帮我做 HTTPS 加密、密码校验、按路径分发给后端的 LoomGate / Antigravity / Web 服务）。
- **Tailscale** = **加密专网公路**（把你分散在实验室、寝室、家里的电脑连进同一张只有你能进的虚拟局域网）。
- **LoomGate / Antigravity / CC Switch** = **AI 业务引擎**（管理模型协议、Prompt Cache、号池、轨迹和 CLI 配置）。

---

## 二、彻底搞懂网络四件套（今天踩过的所有坑都在这里）

### 1. L3 网络层：TUN 虚拟网卡与路由排除
- **系统代理（HTTP/SOCKS 代理）**：只是在 Windows 注册表里写一句 `ProxyServer = 127.0.0.1:7897`。浏览器会乖乖遵守，但很多命令行工具、Python、Electron/Tauri 工具（比如 Antigravity）不一定会读系统代理。
- **TUN 虚拟网卡模式**：代理软件会在 Windows 里新建一张假网卡（你的电脑里叫 `Mihomo`，IP `198.18.0.1`），并往系统路由表里插一条最高优先级的默认路由，**把整台电脑的所有 IP 包在内核层直接接管**。
- **为什么必须配 `route-exclude-address`？**
  - 当电脑同时装了 **Tailscale（`100.64.0.0/10`）** 和 **校园网（`10.0.0.0/8`）** 时，如果不排除这两个网段，TUN 会把本该发往寝室电脑或校园服务器的包也吸进 Mihomo 虚拟网卡里绕一圈，轻则延迟变高，重则形成路由环路直接断联。
  - 排除后，操作系统路由表直接把 `10.0.0.0/8` 交给「以太网 2」，把 `100.64.0.0/10` 交给「Tailscale」，根本不经过 TUN。

### 2. L7 应用层：Split-Horizon 校内 DNS 与 Fake-IP 机制
今天打不开 `https://hpc.ybu.edu.cn:6081`（报 `ERR_CONNECTION_CLOSED`）的根本原因就是 **内外网分离 DNS（Split-Horizon DNS）**：
- 学校内网域名 `hpc.ybu.edu.cn` **只登记在校园网 DNS（`202.198.192.39`）里**，阿里云 `223.5.5.5` 等公网 DNS 查不到任何记录。
- Clash 开启 TUN 时，为了加速分流并避免 DNS 泄露，默认启用了 **Fake-IP（`198.18.0.1/16`）**：
  ```text
  1. 浏览器查 hpc.ybu.edu.cn
  2. Mihomo 立刻返回一个假 IP (例如 198.18.0.11)，同时在内存记下: 198.18.0.11 ↔ hpc.ybu.edu.cn
  3. 浏览器连接 198.18.0.11:6081，流量进入 Mihomo TUN
  4. Mihomo 查表还原出真实域名 "hpc.ybu.edu.cn"
  5. 匹配 prepend-rules: DOMAIN-SUFFIX,ybu.edu.cn,DIRECT  ──▶ 决定直连！
  6. 查 dns.nameserver-policy: "+.ybu.edu.cn" → 问校园网 DNS 202.198.192.39
  7. 拿到真实校内 IP 219.217.20.173，直连成功！
  ```
- **为什么之前 `"system"` 不如 `"202.198.192.39"` 稳？** 因为开 TUN 时 `dns-hijack: any:53` 会拦截系统 DNS 查询，写成具体校园网物理 DNS IP 可以彻底规避劫持回环。

### 3. L4 传输层：`127.0.0.1` vs `0.0.0.0` / `::` 与 Windows 防火墙
- **监听地址决定“谁敲门我才听得见”**：
  - `127.0.0.1:8045`：只听本机回环网卡，外面任何电脑连过来直接 `Connection Refused`。
  - `0.0.0.0:8045` 或 `:::8045`：监听所有网卡（包括以太网 2 和 Tailscale）。
- **Windows 防火墙的「专用（Private）」与「公用（Public）」**：
  - 它不是“内网 vs 互联网”，而是 **Windows 对每张网卡的信任等级**。
  - 在你这台电脑上：`Tailscale` 是 **Private（专用）**，校园网 `YBU` 是 **Public（公用）**。
  - 所以防火墙只勾选 **专用网络** = **只允许你自己的 Tailscale 设备访问 `8045`，自动把校园网陌生人挡在外面**，是最安全的默认策略。

---

## 三、Clash Verge Rev vs v2rayN 底层原理全拆解

### 1. Clash Verge Rev 的“配置编译流水线”
Clash Verge 的配置文件都在 `%APPDATA%\io.github.clash-verge-rev.clash-verge-rev\`：

```text
[订阅原文 profiles/Rxxx.yaml]
        │  + (YAML 深度合并)
[全局覆写 profiles/Merge.yaml]  ◀── prepend-rules + dns.nameserver-policy
        │  + (界面开关回写)
[应用设置 config.yaml]          ◀── tun.route-exclude-address / mixed-port
        ▼
[最终运行配置 clash-verge.yaml] ──▶ 交给 verge-mihomo 侧车进程加载
```

**三个最容易踩的坑（现在你全懂了）：**
1. **YAML 合并规则差异**：字典（如 `dns.nameserver-policy`）会**增量合并**；列表（如 `dns.fake-ip-filter`）会**整段覆盖**！所以 `Merge.yaml` 里**不要重写 `fake-ip-filter`**，否则会把订阅自带的 60 多条微信/QQ/Apple 豁免规则覆盖掉。
2. **校验事务锁**：每次点击保存，Clash Verge 会先调用 `mihomo -t` 校验最终 YAML，期间锁住状态；如果还在转圈时又点了一次保存/切换，就会触发 `Configuration validation is already running` 并把变更回滚。
3. **控制面通信**：Clash Verge 与底层 `verge-mihomo` 之间通过 Windows **Named Pipe**（`\\.\pipe\verge-mihomo-sidecar-...`）通信，控制重载、切节点、查实时连接。

### 2. v2rayN (`E:\v2rayN-windows-64`) 的底层原理
看看你电脑里 `E:\v2rayN-windows-64\` 的真实目录，一切一目了然：
- **壳（GUI）**：`v2rayN.exe`（C# / .NET WPF 桌面壳），界面和设置保存在 `guiConfigs\guiNConfig.json`，节点列表、订阅、路由规则全部存在 SQLite 数据库 `guiConfigs\guiNDB.db` 里。
- **多内核引擎（`bin\` 目录）**：v2rayN 自己**不转发任何流量**，它是“多内核调度器”，根据节点协议类型自动拉起不同内核：
  - `bin\xray\xray.exe`（+ `wintun.dll`）：负责 VMess / VLESS / Reality / Trojan 等协议。
  - `bin\sing_box\sing-box.exe`（+ `bin\srss\*.srs` 编译后的二进制规则集）：负责 Hysteria2、TUIC、以及 **TUN 模式**。
  - `bin\mihomo\mihomo.exe`：兼容 Clash 订阅。
- **运行机制**：当你选中某个节点并启动时，v2rayN 把 `guiNDB.db` 里的节点 + 路由模板 + `guiNConfig.json` 的端口（你当前配置为本地 SOCKS `10808`）**实时编译成 `guiConfigs\config.json`**，再用子进程命令行启动 `xray.exe -c config.json` 或 `sing-box.exe run -c config.json`。
- **`EnableLoopback.exe` 是干嘛的？** Windows UWP 应用（如微软商店应用）默认被系统沙盒禁止访问 `127.0.0.1`，这个小工具用来给 UWP 应用解除回环限制。
- **与 Clash Verge 共存原则**：
  - 默认端口不冲突（Clash `7897` vs v2rayN `10808`）。
  - **绝对不要同时开启两个软件的 TUN 模式**，否则两张虚拟网卡会互相抢默认路由导致断网。

---

## 四、Caddy v2 (`E:\Softwares\caddy_windows_amd64.exe`) 零基础实战指南

### 1. Caddy 到底是什么？
Caddy 是 Go 写的单文件 **现代 Web 服务器 + L7 反向代理网关**（Nginx 的现代替代品），最大特点是：
1. **配置极简**：Nginx 写 50 行的反向代理，Caddy 只要 5 行 `Caddyfile`。
2. **自动 HTTPS**：只要有域名，自动向 Let's Encrypt / ZeroSSL / Tailscale 申请并续期 TLS 证书，不需要手配 `ssl_certificate`。
3. **内置 Admin API（`127.0.0.1:2019`）**：修改配置后执行 `caddy reload`，**零停机热更新**，正在进行的流式 LLM 对话都不会断。

### 2. 3 个最适合你当前环境的实战模板

#### 场景 A：把 LoomGate (`:8787`) 和 Antigravity (`:8045`) 聚合成一个统一入口端口（推荐先练手）
新建一个 `Caddyfile`：

```caddyfile
{
    admin 127.0.0.1:2019
}

:8088 {
    # 1. /loom/* 转发给你的 LoomGate (自动去掉 /loom 前缀)
    handle_path /loom/* {
        reverse_proxy 127.0.0.1:8787 {
            flush_interval -1
        }
    }

    # 2. /agy/* 转发给 Antigravity Tools (自动去掉 /agy 前缀)
    handle_path /agy/* {
        reverse_proxy 127.0.0.1:8045 {
            flush_interval -1
        }
    }

    # 3. 健康检查端点
    handle /health {
        respond "dsh-net-hub caddy ok" 200
    }
}
```

> **核心细节：`flush_interval -1`** —— 这是反向代理 LLM 流式接口（SSE）的**必写参数**！它告诉 Caddy 收到后端每一个 token 字节立刻推给客户端，不要缓冲，避免流式输出卡顿。

#### 场景 B：命令行 4 条核心操作（永远记住这 4 条就够了）
```powershell
# 1. 校验语法（改完配置必跑，错在哪一行直接告诉你）
E:\Softwares\caddy_windows_amd64.exe validate --config Caddyfile --adapter caddyfile

# 2. 格式化 Caddyfile
E:\Softwares\caddy_windows_amd64.exe fmt --overwrite Caddyfile

# 3. 前台运行（测试用，Ctrl+C 退出）
E:\Softwares\caddy_windows_amd64.exe run --config Caddyfile --adapter caddyfile

# 4. 零停机热重载（另开一个终端执行，通过 127.0.0.1:2019 Admin API 生效）
E:\Softwares\caddy_windows_amd64.exe reload --config Caddyfile --adapter caddyfile
```

#### 场景 C：配合 Tailscale 给家庭/寝室电脑提供加密 HTTPS 域名访问
你的实验室电脑在 Tailscale 里自带固定域名 `win-jsdur14eso1.tailc7d98a.ts.net`：
1. 在 Tailscale 控制台开启 **HTTPS Certificates**。
2. `Caddyfile` 顶部把 `:8088` 换成 `win-jsdur14eso1.tailc7d98a.ts.net:8443`，Caddy 会自动向本机 Tailscale 守护进程申请受浏览器信任的 HTTPS 证书！
3. 以后你在寝室/家里就能用真正的 HTTPS 地址 `https://win-jsdur14eso1.tailc7d98a.ts.net:8443/loom/v1` 访问你的 LoomGate，既加密又不用记 IP。

---

## 五、你的 LoomGate 如何与整套设施打通协同？

结合你的 **LoomGate**（`E:\YDW\LoomGate`），整条最强的个人/实验室 AI 算力链路是这样的：

```text
[家里 / 寝室电脑] (Claude Code / Codex / DSH)
        │  (Tailscale 加密专网: 100.107.85.55)
        ▼
[Caddy 统一入口 :8088 / :8443]  ←── 鉴权、HTTPS、路由分发、flush_interval -1
        │
        ├── /loom/* ──▶ [LoomGate :8787] (前缀缓存粘滞、断流止损、轨迹 Fork/Diff)
        │                      │
        │                      ├── 上游渠道 A ──▶ [Antigravity Tools :8045] (号池)
        │                      ├── 上游渠道 B ──▶ 官方 API (走 Clash TUN 出站)
        │                      └── 离线兜底   ──▶ 本地 Ollama / vLLM
        │
        └── /agy/*  ──▶ [Antigravity Tools :8045] (直通调试)
```

这样各司其职：
- **Clash Verge** 只管“出站科学上网 + 校内直连（HPC/校园网）”，绝不碰内网和 Tailscale；
- **Tailscale** 只管“把实验室、寝室、家里安全连起来”；
- **Caddy** 只管“把多个本地网关打包成一个带 HTTPS/路径路由的稳定入口”；
- **LoomGate** 专注做你最擅长的“AI 协议内核、Prompt Cache 粘滞、轨迹审计”；
- **DSH Net Hub（本插件）** 把上面全部收口到一个可视化面板 + Agent 工具里，一处状态总览，一键体检与修复。

---

## 六、从脚本到明星开源工具的 4 条工程心法

为什么 Clash Verge、v2rayN、Caddy、LoomGate 看起来比普通脚本“高级得多”？核心就是这 4 条设计，本插件 `@local/dsh-net-hub` 也完整复现了它们：

1. **壳核分离**：UI 只负责展示和发指令，真正的探测、改配置、调 CLI/IPC 全在独立 Service/Adapter 层。
2. **声明式配置 + 校验锁 + 原子备份**：任何修改先支持 `dryRun` 预览、写入前强制生成 `.bak` 备份、启动前跑 `validate` 校验。
3. **单一业务核心，双端复用（One Operation, Two Callers）**：Host Service 写一遍，Web UI 通过 `/api/dsh-net-hub/*` 调它，AI Agent 通过 `net_hub` 工具调同一个方法，逻辑零分叉。
4. **默认脱敏与最小权限**：密钥永远不跨进程边界泄露，管理接口严格限制 Loopback，防火墙默认仅开放 Private（Tailscale）。
