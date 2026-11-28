import { BuiltinShareProxyManager } from '../adapters/builtin-proxy.js';
import { CaddyManager } from '../adapters/caddy.js';
import { CloudflaredTunnelManager } from './cloudflared.js';
import { getSshLineStatus } from './ssh-tunnel.js';

export class LineRegistry {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.builtin = new BuiltinShareProxyManager();
    this.cloudflared = new CloudflaredTunnelManager(getConfig);
    this.caddy = new CaddyManager(getConfig);
  }

  async getAllStatus({ lanIp = null, tailscaleIp = null } = {}) {
    const [cloudflared, caddy, ssh] = await Promise.all([
      this.cloudflared.getStatus(),
      this.caddy.getStatus(),
      getSshLineStatus({ tailscaleIp }),
    ]);
    const shares = this.builtin.list({ lanIp, tailscaleIp });
    return {
      builtin: {
        id: 'builtin-proxy',
        installed: true,
        activeCount: shares.length,
        shares,
      },
      cloudflared,
      caddy: {
        id: 'caddy',
        ...caddy,
      },
      ssh,
    };
  }

  dispose() {
    this.cloudflared.dispose();
    this.builtin.dispose();
    this.caddy.dispose();
  }
}
