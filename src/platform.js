import os from 'node:os';
import path from 'node:path';
import { fileExists, readTextSafe, runExecFile, runPowerShellJson } from './utils.js';

export function getPlatformKind() {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return 'linux';
}

export function getClashVergeConfigDir() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'io.github.clash-verge-rev.clash-verge-rev');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'io.github.clash-verge-rev.clash-verge-rev');
  }
  return path.join(home, '.config', 'io.github.clash-verge-rev.clash-verge-rev');
}

export async function findExecutable(name, extraCandidates = []) {
  const isWin = process.platform === 'win32';
  for (const cand of extraCandidates) {
    if (!cand) continue;
    if (await fileExists(cand)) return cand;
  }

  // PATH lookup
  const locator = isWin ? 'where.exe' : 'which';
  const res = await runExecFile(locator, [name], { timeout: 2500 });
  if (res.ok && res.stdout.trim()) {
    const first = res.stdout.trim().split(/\r?\n/)[0]?.trim();
    if (first && (await fileExists(first))) return first;
  }
  return null;
}

export function getNetworkInterfacesFromOs() {
  const map = os.networkInterfaces();
  const list = [];
  for (const [alias, entries] of Object.entries(map || {})) {
    for (const item of entries || []) {
      if (!item || item.family !== 'IPv4' || item.internal) continue;
      if (item.address.startsWith('169.254.')) continue;
      const prefix = item.cidr ? Number(item.cidr.split('/')[1]) : 24;
      list.push({
        alias,
        ip: item.address,
        prefix: Number.isFinite(prefix) ? prefix : 24,
        profileName: null,
        category: null,
      });
    }
  }
  return list;
}

export function parseMacScutilDns(stdout) {
  if (!stdout) return [];
  const servers = [];
  const seen = new Set();
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = line.match(/nameserver\[\d+\]\s*:\s*(\d{1,3}(?:\.\d{1,3}){3})/);
    if (m && !m[1].startsWith('127.') && !m[1].startsWith('198.18.') && !seen.has(m[1])) {
      seen.add(m[1]);
      servers.push(m[1]);
    }
  }
  return servers.length > 0 ? [{ alias: 'macOS', servers }] : [];
}

export function parseLinuxResolvConf(content) {
  if (!content) return [];
  const servers = [];
  const seen = new Set();
  for (const line of String(content).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^nameserver\s+(\d{1,3}(?:\.\d{1,3}){3})/);
    if (m && !m[1].startsWith('127.') && !m[1].startsWith('198.18.') && !seen.has(m[1])) {
      seen.add(m[1]);
      servers.push(m[1]);
    }
  }
  return servers.length > 0 ? [{ alias: 'resolv.conf', servers }] : [];
}

export async function getPhysicalDnsServers() {
  if (process.platform === 'win32') {
    const ps = `
      @(Get-DnsClientServerAddress -AddressFamily IPv4 |
        Where-Object { $_.ServerAddresses.Count -gt 0 -and $_.InterfaceAlias -notmatch 'Mihomo|Meta|Tailscale|WSL|Loopback' } |
        ForEach-Object { @{ alias=$_.InterfaceAlias; servers=@($_.ServerAddresses) } }
      ) | ConvertTo-Json -Depth 3 -Compress
    `;
    const r = await runPowerShellJson(ps, 3500);
    if (!r.ok || !r.data) return [];
    return Array.isArray(r.data) ? r.data : [r.data];
  }
  if (process.platform === 'darwin') {
    const r = await runExecFile('scutil', ['--dns'], { timeout: 3000 });
    return r.ok ? parseMacScutilDns(r.stdout) : [];
  }
  const resolv = await readTextSafe('/etc/resolv.conf');
  return parseLinuxResolvConf(resolv || '');
}

export function parseLsofListenOutput(stdout) {
  const rows = [];
  if (!stdout) return rows;
  const lines = String(stdout).split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || !line.includes('LISTEN')) continue;
    // Example: node 12345 user 22u IPv4 0x123 0t0 TCP 127.0.0.1:8045 (LISTEN)
    const m = line.match(/^(\S+)\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+TCP\s+([^\s]+):(\d+)\s+\(LISTEN\)/);
    if (!m) continue;
    let addr = m[3].replace(/^\[|\]$/g, '');
    if (addr === '*') addr = '0.0.0.0';
    rows.push({
      process: m[1],
      pid: Number(m[2]),
      address: addr,
      port: Number(m[4]),
    });
  }
  return rows;
}

export function parseSsListenOutput(stdout) {
  const rows = [];
  if (!stdout) return rows;
  const lines = String(stdout).split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('State') || line.startsWith('Netid')) continue;
    const parts = line.split(/\s+/);
    // ss -tlnp format: LISTEN 0 128 127.0.0.1:8045 0.0.0.0:* users:(("node",pid=1234,fd=20))
    const localCol = parts.find((p) => /:\d+$/.test(p) && !p.endsWith(':*'));
    if (!localCol) continue;
    const lastColon = localCol.lastIndexOf(':');
    let addr = localCol.slice(0, lastColon).replace(/^\[|\]$/g, '');
    if (addr === '*' || addr === '') addr = '0.0.0.0';
    const port = Number(localCol.slice(lastColon + 1));
    if (!Number.isFinite(port)) continue;
    const procMatch = line.match(/users:\(\("([^"]+)",pid=(\d+)/);
    rows.push({
      process: procMatch ? procMatch[1] : 'unknown',
      pid: procMatch ? Number(procMatch[2]) : 0,
      address: addr,
      port,
    });
  }
  return rows;
}

export async function listRawListeningSockets() {
  if (process.platform === 'win32') {
    const ps = `
      $procs = @{};
      Get-Process | ForEach-Object { $procs[[int]$_.Id] = $_.ProcessName };
      $conns = Get-NetTCPConnection -State Listen | Select-Object LocalAddress, LocalPort, OwningProcess;
      @($conns | ForEach-Object {
        $pidInt = [int]$_.OwningProcess;
        $pn = $procs[$pidInt];
        @{
          address = $_.LocalAddress;
          port = [int]$_.LocalPort;
          pid = $pidInt;
          process = $(if ($pn) { $pn } else { 'unknown' })
        }
      }) | ConvertTo-Json -Depth 3 -Compress
    `;
    const r = await runPowerShellJson(ps, 6000);
    if (!r.ok) return { ok: false, error: r.error || 'PowerShell port scan failed', rows: [] };
    const rows = Array.isArray(r.data) ? r.data : r.data ? [r.data] : [];
    return { ok: true, rows };
  }

  if (process.platform === 'darwin') {
    const r = await runExecFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 5000 });
    if (!r.ok && !r.stdout) return { ok: false, error: r.stderr || 'lsof failed', rows: [] };
    return { ok: true, rows: parseLsofListenOutput(r.stdout) };
  }

  const r = await runExecFile('ss', ['-tlnp'], { timeout: 5000 });
  if (r.ok && r.stdout) return { ok: true, rows: parseSsListenOutput(r.stdout) };
  const fallback = await runExecFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 5000 });
  if (fallback.ok && fallback.stdout) return { ok: true, rows: parseLsofListenOutput(fallback.stdout) };
  return { ok: false, error: r.stderr || 'ss/lsof unavailable', rows: [] };
}

export function getNpmExecutable() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

export function getPnpmExecutable() {
  return process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
}

export async function getSystemProxyInfo() {
  if (process.platform === 'win32') {
    const r = await runPowerShellJson(
      "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' | Select-Object ProxyEnable,ProxyServer | ConvertTo-Json -Compress",
      2500
    );
    return {
      tool: 'system',
      platform: 'windows',
      installed: true,
      enabled: Boolean(r.data?.ProxyEnable === 1),
      httpProxy: r.data?.ProxyServer ? `http://${r.data.ProxyServer}` : null,
    };
  }
  if (process.platform === 'darwin') {
    const r = await runExecFile('scutil', ['--proxy'], { timeout: 2500 });
    if (!r.ok) return { tool: 'system', platform: 'macos', installed: true, enabled: false, httpProxy: null };
    const enabled = /HTTPEnable\s*:\s*1/.test(r.stdout);
    const host = r.stdout.match(/HTTPProxy\s*:\s*(\S+)/)?.[1];
    const port = r.stdout.match(/HTTPPort\s*:\s*(\d+)/)?.[1];
    return {
      tool: 'system',
      platform: 'macos',
      installed: true,
      enabled,
      httpProxy: enabled && host && port ? `http://${host}:${port}` : null,
    };
  }
  return {
    tool: 'system',
    platform: 'linux',
    installed: true,
    enabled: Boolean(process.env.HTTP_PROXY || process.env.http_proxy),
    httpProxy: process.env.HTTP_PROXY || process.env.http_proxy || null,
  };
}
