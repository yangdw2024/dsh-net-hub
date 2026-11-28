# Multi-Line Sharing Architecture (`src/lines/`)

`dsh-net-hub` abstracts local port exposure into pluggable **Lines**, inspired by multi-line tunnel managers. Every line shares a consistent status & lifecycle shape managed by `LineRegistry` (`src/lines/index.js`).

## Shipped Lines

| Line | File | Dependencies | Security & Streaming Characteristics |
| :--- | :--- | :--- | :--- |
| **Built-in Share Proxy** | `src/adapters/builtin-proxy.js` | **Zero** (Node `node:http`) | Zero-buffer SSE streaming, immediate upstream abort on client disconnect, optional random Bearer token (`nh_...`), live request ring buffer, offline SVG QR modal. |
| **Cloudflare Quick Tunnel** | `src/lines/cloudflared.js` | Optional `cloudflared` binary | Automatically fronts local ports with the Built-in Share Proxy + Bearer token before exposing `https://*.trycloudflare.com`, preventing unauthenticated public exposure. |
| **Caddy v2 Studio** | `src/adapters/caddy.js` | Optional `caddy` binary | Generates multi-route `Caddyfile` with `flush_interval -1`, validates via `caddy validate` before applying, supports zero-downtime `caddy reload` over `127.0.0.1:2019` Admin API. |
| **SSH Reverse Tunnel** | `src/lines/ssh-tunnel.js` | Native `ssh` | Generates resilient `ssh -N -o ServerAliveInterval=30 -R ...` and `ProxyJump` snippets for users with their own VPS / jump host. |

## Adding a New Line (e.g., `frpc`, `ngrok`, `tailscale funnel`)

1. Create `src/lines/<your-line>.js` exporting a manager class with:
   - `async getStatus()` returning `{ id, installed, binary?, activeCount, ... }`
   - `async start(opts)` returning `{ ok, ... }`
   - `async stop(id)` returning `{ ok, stoppedId }`
   - `dispose()` killing any spawned child processes synchronously on plugin unload.
2. Register the manager inside `LineRegistry` (`src/lines/index.js`) and call its `dispose()` in `LineRegistry.dispose()`.
3. Expose HTTP endpoints in `index.js` (behind `isRequestAllowed` loopback fence) and matching `action` values in `net_hub` tool so both UI and Agent share the exact same service method.
4. Add a concise status card in `client.js` Tab 2 (`Ports & Multi-Line Share`) that hides advanced controls gracefully when `installed === false`.
