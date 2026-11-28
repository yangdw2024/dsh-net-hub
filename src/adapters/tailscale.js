import { findExecutable } from '../platform.js';
import { runExecFile } from '../utils.js';

async function findTailscaleCli() {
  const extras =
    process.platform === 'win32'
      ? ['C:\\Program Files\\Tailscale\\tailscale.exe', 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe']
      : process.platform === 'darwin'
        ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
        : ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];
  return findExecutable(process.platform === 'win32' ? 'tailscale.exe' : 'tailscale', extras);
}

export async function getTailscaleStatus() {
  const cli = await findTailscaleCli();
  if (!cli) {
    return {
      installed: false,
      running: false,
      backendState: 'NotInstalled',
      self: null,
      peers: [],
      onlinePeersCount: 0,
      totalPeersCount: 0,
    };
  }
  const res = await runExecFile(cli, ['status', '--json'], { timeout: 3500 });
  if (!res.ok || !res.stdout.trim()) {
    return {
      installed: true,
      running: false,
      backendState: 'Unavailable',
      error: res.stderr?.trim() || 'tailscale status failed',
      self: null,
      peers: [],
      onlinePeersCount: 0,
      totalPeersCount: 0,
    };
  }

  let data;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    return {
      installed: true,
      running: false,
      backendState: 'ParseError',
      error: 'Invalid JSON from tailscale status',
      self: null,
      peers: [],
      onlinePeersCount: 0,
      totalPeersCount: 0,
    };
  }

  const selfRaw = data.Self || null;
  const selfIpv4 =
    (selfRaw?.TailscaleIPs || []).find((ip) => typeof ip === 'string' && !ip.includes(':')) || null;
  const selfDns = typeof selfRaw?.DNSName === 'string' ? selfRaw.DNSName.replace(/\.$/, '') : null;

  const peerValues = data.Peer && typeof data.Peer === 'object' ? Object.values(data.Peer) : [];
  const allPeers = peerValues
    .map((p) => ({
      hostName: String(p?.HostName || 'unknown'),
      dnsName: typeof p?.DNSName === 'string' ? p.DNSName.replace(/\.$/, '') : null,
      ipv4: (p?.TailscaleIPs || []).find((ip) => typeof ip === 'string' && !ip.includes(':')) || null,
      os: String(p?.OS || 'unknown'),
      online: Boolean(p?.Online),
      exitNodeOption: Boolean(p?.ExitNodeOption),
      active: Boolean(p?.Active),
      lastSeen: p?.LastSeen || null,
    }))
    .filter((p) => p.ipv4 !== null && p.hostName !== 'funnel-ingress-node');

  allPeers.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostName.localeCompare(b.hostName);
  });

  const onlinePeersCount = allPeers.filter((p) => p.online).length;

  return {
    installed: true,
    running: data.BackendState === 'Running',
    backendState: String(data.BackendState || 'Unknown'),
    magicDnsSuffix: data.MagicDNSSuffix || null,
    self: selfRaw
      ? {
          hostName: String(selfRaw.HostName || 'this-pc'),
          dnsName: selfDns,
          ipv4: selfIpv4,
          os: String(selfRaw.OS || process.platform),
          online: Boolean(selfRaw.Online),
        }
      : null,
    onlinePeersCount,
    totalPeersCount: allPeers.length,
    peers: allPeers.slice(0, 30),
    truncated: allPeers.length > 30,
  };
}
