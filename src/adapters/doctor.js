import {
  getNetworkInterfacesFromOs,
  getPhysicalDnsServers,
  getSystemProxyInfo,
  listRawListeningSockets,
} from '../platform.js';
import {
  probeRawHttpHead,
  probeViaHttpProxy,
  runPowerShellJson,
} from '../utils.js';

export async function inspectHostNetworkFacts(ports = [8045, 8787, 7897, 10808]) {
  if (process.platform === 'win32') {
    const portList = ports.map((p) => Number(p)).filter((p) => Number.isFinite(p)).join(',');
    const ps = `
      $profiles = @{};
      Get-NetConnectionProfile | ForEach-Object { $profiles[$_.InterfaceAlias] = @{ name=$_.Name; category=$_.NetworkCategory.ToString() } };
      $ifaces = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*' } | ForEach-Object {
        $p = $profiles[$_.InterfaceAlias];
        @{ alias=$_.InterfaceAlias; ip=$_.IPAddress; prefix=$_.PrefixLength; profileName=$(if($p){$p.name}else{$null}); category=$(if($p){$p.category}else{$null}) }
      });
      $dns = @(Get-DnsClientServerAddress -AddressFamily IPv4 | Where-Object { $_.ServerAddresses.Count -gt 0 -and $_.InterfaceAlias -notmatch 'Mihomo|Meta|Tailscale|WSL|Loopback' } | ForEach-Object {
        @{ alias=$_.InterfaceAlias; servers=@($_.ServerAddresses) }
      });
      $listeners = @(Get-NetTCPConnection -State Listen | Where-Object { @(${portList}) -contains $_.LocalPort } | ForEach-Object {
        @{ address=$_.LocalAddress; port=$_.LocalPort; pid=$_.OwningProcess }
      });
      $inet = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
      $fw = @(Get-NetFirewallRule | Where-Object { $_.DisplayName -match 'Antigravity|8045|Caddy|LoomGate' } | Select-Object -First 15 | ForEach-Object {
        @{ name=$_.DisplayName; enabled=$_.Enabled.ToString(); direction=$_.Direction.ToString(); profile=$_.Profile.ToString(); action=$_.Action.ToString() }
      });
      @{
        interfaces = $ifaces;
        physicalDns = $dns;
        listeners = $listeners;
        systemProxy = @{ enabled=($inet.ProxyEnable -eq 1); server=$inet.ProxyServer };
        firewallRules = $fw;
      } | ConvertTo-Json -Depth 5 -Compress
    `;
    const res = await runPowerShellJson(ps, 7000);
    if (res.ok && res.data) {
      const d = res.data;
      return {
        ok: true,
        platform: 'windows',
        interfaces: Array.isArray(d.interfaces) ? d.interfaces : d.interfaces ? [d.interfaces] : [],
        physicalDns: Array.isArray(d.physicalDns) ? d.physicalDns : d.physicalDns ? [d.physicalDns] : [],
        listeners: Array.isArray(d.listeners) ? d.listeners : d.listeners ? [d.listeners] : [],
        systemProxy: d.systemProxy || { enabled: false, server: null },
        firewallRules: Array.isArray(d.firewallRules)
          ? d.firewallRules
          : d.firewallRules
            ? [d.firewallRules]
            : [],
      };
    }
  }

  // Cross-platform path (macOS / Linux / Windows fallback)
  const [physicalDns, rawSockets, sysProxy] = await Promise.all([
    getPhysicalDnsServers(),
    listRawListeningSockets(),
    getSystemProxyInfo(),
  ]);
  const portSet = new Set(ports.map(Number));
  const listeners = (rawSockets.rows || []).filter((r) => portSet.has(r.port));

  return {
    ok: true,
    platform: process.platform,
    interfaces: getNetworkInterfacesFromOs(),
    physicalDns,
    listeners,
    systemProxy: { enabled: Boolean(sysProxy.enabled), server: sysProxy.httpProxy || null },
    firewallRules: [],
  };
}

// Keep legacy export alias for compatibility
export const inspectWindowsNetworkFacts = inspectHostNetworkFacts;

export async function runNetworkDoctor({
  intranetHost = '',
  intranetPort = 443,
  clashPort = 7897,
  antigravityPort = 8045,
  loomgatePort = 8787,
  clashStatus = null,
} = {}) {
  const [hostFacts, intranetProbe, googleProbe, clashIntranetProbe] = await Promise.all([
    inspectHostNetworkFacts([antigravityPort, loomgatePort, clashPort, 10808]),
    intranetHost
      ? probeRawHttpHead(intranetHost, intranetPort, `${intranetHost}:${intranetPort}`, 4000)
      : Promise.resolve(null),
    probeRawHttpHead('www.google.com', 80, 'www.google.com', 4000),
    intranetHost
      ? probeViaHttpProxy('127.0.0.1', clashPort, intranetHost, intranetPort, 4000)
      : Promise.resolve(null),
  ]);

  const primaryPhysicalDns = hostFacts.physicalDns[0]?.servers?.[0] || null;
  const tunInterface = hostFacts.interfaces.find((i) => /mihomo|meta|utun/i.test(i.alias) || i.ip.startsWith('198.18.'));
  const tailscaleInterface = hostFacts.interfaces.find((i) => /tailscale/i.test(i.alias) || /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(i.ip));
  const lanInterface = hostFacts.interfaces.find(
    (i) => i !== tunInterface && i !== tailscaleInterface && !/wsl|loopback|docker|vethernet/i.test(i.alias)
  );
  const agListeners = hostFacts.listeners.filter((l) => l.port === antigravityPort);
  const agLanBound = agListeners.some((l) => l.address === '::' || l.address === '0.0.0.0');

  const checks = [];
  if (intranetHost && intranetProbe) {
    checks.push({
      id: 'intranet-web',
      label: `Intranet target (${intranetHost}:${intranetPort})`,
      status: intranetProbe.ok ? 'pass' : 'fail',
      detail: intranetProbe.ok
        ? `${intranetProbe.statusLine} (${intranetProbe.latencyMs}ms)`
        : `Unreachable: ${intranetProbe.error}`,
    });
    if (clashIntranetProbe) {
      checks.push({
        id: 'clash-intranet',
        label: `Intranet via local proxy (127.0.0.1:${clashPort})`,
        status: clashIntranetProbe.ok ? 'pass' : 'warn',
        detail: clashIntranetProbe.ok
          ? `${clashIntranetProbe.statusLine} (${clashIntranetProbe.latencyMs}ms)`
          : `Failed: ${clashIntranetProbe.error}`,
      });
    }
  }

  checks.push(
    {
      id: 'external-proxy',
      label: 'External reachability (www.google.com:80)',
      status: googleProbe.ok ? 'pass' : 'warn',
      detail: googleProbe.ok
        ? `${googleProbe.statusLine} (${googleProbe.latencyMs}ms)`
        : `Unreachable: ${googleProbe.error}`,
    },
    {
      id: 'tun-coexistence',
      label: 'TUN & Tailscale coexistence',
      status:
        tunInterface && tailscaleInterface
          ? clashStatus?.routeExcludeAddress?.includes('100.64.0.0/10')
            ? 'pass'
            : 'warn'
          : 'info',
      detail: tunInterface
        ? `TUN=${tunInterface.ip}, Tailscale=${tailscaleInterface?.ip || 'off'}, exclusions=${(clashStatus?.routeExcludeAddress || []).join(', ') || 'none'}`
        : `TUN inactive; Tailscale=${tailscaleInterface?.ip || 'off'}`,
    },
    {
      id: 'api-bind',
      label: `Local AI gateway port :${antigravityPort}`,
      status: agListeners.length === 0 ? 'info' : agLanBound ? 'pass' : 'info',
      detail:
        agListeners.length === 0
          ? 'Not listening'
          : `Listening on ${agListeners.map((l) => l.address).join(', ')} (${agLanBound ? 'LAN/Tailscale reachable' : 'loopback only'})`,
    }
  );

  const recommendations = [];
  if (intranetHost && intranetProbe && !intranetProbe.ok) {
    recommendations.push(
      `Add ${intranetHost} to direct rules with physical DNS ${primaryPhysicalDns || 'system'}.`
    );
  }
  if (clashStatus?.hasFakeIpFilterOverride) {
    recommendations.push(
      'Remove fake-ip-filter from Merge.yaml so Clash preserves built-in subscription bypass filters.'
    );
  }
  if (tunInterface && tailscaleInterface && !clashStatus?.routeExcludeAddress?.includes('100.64.0.0/10')) {
    recommendations.push('Add 10.0.0.0/8 and 100.64.0.0/10 to Clash TUN route-exclude-address.');
  }

  return {
    checkedAt: new Date().toISOString(),
    physicalDnsDetected: primaryPhysicalDns,
    endpoints: {
      tailscaleAntigravity: tailscaleInterface ? `http://${tailscaleInterface.ip}:${antigravityPort}/v1` : null,
      tailscaleLoomgate: tailscaleInterface ? `http://${tailscaleInterface.ip}:${loomgatePort}` : null,
      lanAntigravity: lanInterface ? `http://${lanInterface.ip}:${antigravityPort}/v1` : null,
    },
    host: hostFacts,
    checks,
    recommendations,
  };
}

export const runCampusDoctor = runNetworkDoctor;
