import { listRawListeningSockets } from '../platform.js';

const KNOWN_SERVICES = {
  11434: { tag: 'Ollama', category: 'ai' },
  1234: { tag: 'LM Studio', category: 'ai' },
  8000: { tag: 'vLLM / Python API', category: 'ai' },
  8045: { tag: 'Antigravity Tools', category: 'ai' },
  8787: { tag: 'LoomGate', category: 'ai' },
  7890: { tag: 'Clash Proxy', category: 'proxy' },
  7897: { tag: 'Clash Verge', category: 'proxy' },
  10808: { tag: 'v2rayN SOCKS', category: 'proxy' },
  10809: { tag: 'v2rayN HTTP', category: 'proxy' },
  2019: { tag: 'Caddy Admin', category: 'gateway' },
  8088: { tag: 'Caddy Gateway', category: 'gateway' },
  3000: { tag: 'Dev Server (3000)', category: 'dev' },
  5173: { tag: 'Vite Dev', category: 'dev' },
  8888: { tag: 'Jupyter', category: 'dev' },
  5432: { tag: 'PostgreSQL', category: 'db' },
  6379: { tag: 'Redis', category: 'db' },
  3306: { tag: 'MySQL', category: 'db' },
  9222: { tag: 'Chrome/Edge CDP', category: 'dev' },
};

const SYSTEM_PROCESS_IGNORE = new Set([
  'System',
  'svchost',
  'lsass',
  'wininit',
  'services',
  'spoolsv',
  'SearchHost',
  'Idle',
  'systemd',
  'systemd-resolved',
  'mDNSResponder',
  'launchd',
  'ControlCenter',
  'rapportd',
]);

function classifyListener(port, procName) {
  if (KNOWN_SERVICES[port]) return KNOWN_SERVICES[port];
  const lower = String(procName || '').toLowerCase();
  if (/ollama|lmstudio|vllm|loom|gateway-daemon|antigravity/.test(lower)) {
    return { tag: procName, category: 'ai' };
  }
  if (/mihomo|clash|v2ray|xray|sing-box|caddy|cloudflared/.test(lower)) {
    return { tag: procName, category: 'proxy' };
  }
  if (/node|python|uvicorn|gunicorn|vite|next|java|go|cargo|dotnet|ruby|php|code|deepseek/.test(lower)) {
    return { tag: procName, category: 'dev' };
  }
  return { tag: procName || 'Process', category: 'other' };
}

export async function scanListeningPorts({ includeSystem = false } = {}) {
  const res = await listRawListeningSockets();
  if (!res.ok) {
    return { ok: false, error: res.error || 'Port scan failed', ports: [] };
  }

  const byKey = new Map();
  for (const row of res.rows || []) {
    if (!includeSystem) {
      if (SYSTEM_PROCESS_IGNORE.has(row.process)) continue;
      if (
        row.port >= 49152 &&
        !/node|python|deepseek|electron|caddy|mihomo|ollama|antigravity|gateway|cloudflared/i.test(row.process)
      ) {
        continue;
      }
    }
    const key = `${row.port}:${row.pid}`;
    const existing = byKey.get(key);
    const isLan = row.address === '0.0.0.0' || row.address === '::' || row.address === '*';
    if (existing) {
      if (!existing.addresses.includes(row.address)) existing.addresses.push(row.address);
      if (isLan) existing.scope = 'lan';
    } else {
      const info = classifyListener(row.port, row.process);
      byKey.set(key, {
        port: row.port,
        pid: row.pid,
        process: row.process,
        tag: info.tag,
        category: info.category,
        addresses: [row.address],
        scope: isLan ? 'lan' : 'loopback',
      });
    }
  }

  const order = { ai: 0, gateway: 1, proxy: 2, dev: 3, db: 4, other: 5 };
  const ports = [...byKey.values()].sort((a, b) => {
    const ca = order[a.category] ?? 9;
    const cb = order[b.category] ?? 9;
    if (ca !== cb) return ca - cb;
    return a.port - b.port;
  });

  return {
    ok: true,
    platform: process.platform,
    scannedAt: new Date().toISOString(),
    total: ports.length,
    ports: ports.slice(0, 60),
  };
}
