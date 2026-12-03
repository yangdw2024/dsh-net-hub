![Network and AI gateway hub connecting Tailscale peers, Caddy reverse proxy, Clash/v2rayN, LoomGate, and Antigravity Tools](preview.svg)

# Net Hub (`dsh-net-hub`)

Full-stack network & AI gateway workbench for DeepSeek Harness (DSH):

- **Core features (zero external dependencies)**: Local Port Radar (with safe PID termination), Built-in L7 Reverse Proxy Sharer (Bearer token protected by default, SSE TTFT, live redacted capture & replay), URL/API X-Ray probe, AI endpoint TTFT benchmark, and Git/npm/pnpm/pip dev-tool proxy sync.
- **Optional external CLI binaries**:
  - `cloudflared` (auto-discovered from `~/.dsh/cloudflared` or `PATH`) for Cloudflare Quick Tunnels (`*.trycloudflare.com`).
  - `caddy` (Caddy v2) for local multi-route reverse proxy management.
  - `tailscale` (read-only `tailscale status --json` inspection only) and `ssh` (jump-host snippets).
  - Clash Verge / Mihomo local controller API (`127.0.0.1:9097` / `9090`).

## Outbound Network & Security Considerations

- **Outbound probe destinations**: `xray`, `ai_probe`, `ai_benchmark`, and `diagnose` connect directly to the target URLs/hosts you specify (plus public DNS/connectivity endpoints when diagnosing routes).
- **Global proxy & port exposure risks**: `dev_proxy_sync` modifies user-level `git`, `npm`, `pnpm`, and `pip` proxy configurations (creating `.bak` backups); `share_create` / `tunnel_start` can expose local ports to LAN or `*.trycloudflare.com` (fronted by Bearer token auth by default). All mutating/exposing `net_hub` agent actions require explicit `ctx.approval` user confirmation, and setting arbitrary `caddyBinary`/`cloudflaredBinary`, passing raw `caddyfile`, or disabling token auth is restricted to the authenticated DSH Web UI.
