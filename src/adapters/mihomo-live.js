import http from 'node:http';
import path from 'node:path';
import { fileExists, readTextSafe, runPowerShellJson } from '../utils.js';

export class MihomoLiveClient {
  constructor() {
    this._cachedEndpoint = null;
    this._cachedAt = 0;
    this._lastTraffic = null;
  }

  async _discover(clashDir) {
    const now = Date.now();
    if (this._cachedEndpoint && now - this._cachedAt < 15000) {
      return this._cachedEndpoint;
    }

    let secret = '';
    let httpController = null;
    if (clashDir) {
      const cfgText = await readTextSafe(path.join(clashDir, 'config.yaml'));
      if (cfgText) {
        secret = cfgText.match(/^secret:\s*(\S+)/m)?.[1] || '';
        const ec = cfgText.match(/^external-controller:\s*(\S+)/m)?.[1];
        if (ec && ec !== "''" && ec !== '""') httpController = ec;
      }
    }

    // 1. Prefer live Windows Named Pipe (verge-mihomo-*), works even when external-controller TCP is off
    if (process.platform === 'win32') {
      const r = await runPowerShellJson(
        "[System.IO.Directory]::GetFiles('\\\\.\\pipe\\') | Where-Object { $_ -match 'verge-mihomo|mihomo|clash-mihomo' } | ConvertTo-Json -Compress",
        2500
      );
      const pipes = Array.isArray(r.data) ? r.data : typeof r.data === 'string' && r.data ? [r.data] : [];
      // Prefer production (service/TUN mode) first, then sidecar
      pipes.sort((a, b) => {
        const score = (s) => (/production/i.test(s) ? 0 : /sidecar/i.test(s) ? 1 : 2);
        return score(a) - score(b);
      });
      for (const pipe of pipes) {
        const test = await this._request({ socketPath: pipe, secret }, 'GET', '/version', null, 1200);
        if (test.ok) {
          this._cachedEndpoint = { socketPath: pipe, secret, transport: 'named-pipe' };
          this._cachedAt = now;
          return this._cachedEndpoint;
        }
      }
    } else {
      // macOS / Linux Unix Domain Sockets used by Clash Verge Rev / Mihomo
      const unixSockets = [
        '/tmp/verge/verge-mihomo.sock',
        '/var/tmp/verge-mihomo.sock',
        '/tmp/mihomo.sock',
      ];
      for (const sock of unixSockets) {
        if (!(await fileExists(sock))) continue;
        const test = await this._request({ socketPath: sock, secret }, 'GET', '/version', null, 1200);
        if (test.ok) {
          this._cachedEndpoint = { socketPath: sock, secret, transport: 'unix-socket' };
          this._cachedAt = now;
          return this._cachedEndpoint;
        }
      }
    }

    // 2. Fallback to HTTP external-controller
    const candidates = [httpController, '127.0.0.1:9097', '127.0.0.1:9090'].filter(Boolean);
    for (const ep of candidates) {
      const [host, portStr] = ep.replace(/^https?:\/\//, '').split(':');
      const port = Number(portStr || 9090);
      const test = await this._request({ host, port, secret }, 'GET', '/version', null, 1000);
      if (test.ok) {
        this._cachedEndpoint = { host, port, secret, transport: 'http' };
        this._cachedAt = now;
        return this._cachedEndpoint;
      }
    }

    this._cachedEndpoint = null;
    this._cachedAt = now;
    return null;
  }

  _request(ep, method, urlPath, bodyObj = null, timeoutMs = 3500) {
    return new Promise((resolve) => {
      const headers = {};
      if (ep.secret) headers.Authorization = `Bearer ${ep.secret}`;
      let bodyStr = null;
      if (bodyObj !== null && bodyObj !== undefined) {
        bodyStr = JSON.stringify(bodyObj);
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(bodyStr);
      }

      const opts = {
        method,
        path: urlPath,
        headers,
        timeout: timeoutMs,
        ...(ep.socketPath ? { socketPath: ep.socketPath } : { host: ep.host, port: ep.port }),
      };

      const req = http.request(opts, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            json,
            text,
          });
        });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, status: 0, error: 'timeout' });
      });
      req.on('error', (err) => {
        resolve({ ok: false, status: 0, error: err.code || err.message });
      });
      if (bodyStr !== null) req.write(bodyStr);
      req.end();
    });
  }

  async getLiveState(clashDir, { connectionFilter = '', maxConnections = 40 } = {}) {
    const ep = await this._discover(clashDir);
    if (!ep) {
      return { available: false, reason: 'Mihomo live controller not detected' };
    }

    const [verRes, cfgRes, connRes, proxyRes] = await Promise.all([
      this._request(ep, 'GET', '/version'),
      this._request(ep, 'GET', '/configs'),
      this._request(ep, 'GET', '/connections'),
      this._request(ep, 'GET', '/proxies'),
    ]);

    if (!cfgRes.ok) {
      this._cachedEndpoint = null;
      return { available: false, reason: cfgRes.error || `HTTP ${cfgRes.status}` };
    }

    const cfg = cfgRes.json || {};
    const connData = connRes.json || {};
    const now = Date.now();
    const downTotal = Number(connData.downloadTotal || 0);
    const upTotal = Number(connData.uploadTotal || 0);

    let downBps = 0;
    let upBps = 0;
    if (this._lastTraffic && now > this._lastTraffic.at) {
      const dt = (now - this._lastTraffic.at) / 1000;
      if (dt > 0.1 && dt < 60 && downTotal >= this._lastTraffic.down && upTotal >= this._lastTraffic.up) {
        downBps = Math.round((downTotal - this._lastTraffic.down) / dt);
        upBps = Math.round((upTotal - this._lastTraffic.up) / dt);
      }
    }
    this._lastTraffic = { at: now, down: downTotal, up: upTotal };

    // Extract Selector / URLTest proxy groups
    const proxiesMap = proxyRes.json?.proxies || {};
    const groups = [];
    for (const [gName, info] of Object.entries(proxiesMap)) {
      if (!info || !['Selector', 'URLTest', 'Fallback'].includes(info.type)) continue;
      if (gName === 'GLOBAL') continue;
      const nodes = (info.all || []).slice(0, 60).map((n) => {
        const nodeObj = proxiesMap[n];
        const hist = nodeObj?.history || [];
        const latestDelay = hist.length > 0 ? hist[hist.length - 1]?.delay ?? null : null;
        return {
          name: n,
          type: nodeObj?.type || 'Proxy',
          delay: latestDelay,
        };
      });
      groups.push({
        name: gName,
        type: info.type,
        now: info.now || '',
        nodeCount: (info.all || []).length,
        nodes,
      });
    }

    // Active connections
    const filterLower = String(connectionFilter || '').trim().toLowerCase();
    const rawConns = Array.isArray(connData.connections) ? connData.connections : [];
    const mappedConns = rawConns
      .map((c) => {
        const m = c.metadata || {};
        const host = m.host || m.destinationIP || '';
        const processName = m.process || '';
        const rule = c.rule ? `${c.rule}${c.rulePayload ? ` (${c.rulePayload})` : ''}` : '';
        const chain = Array.isArray(c.chains) ? c.chains.slice().reverse().join(' → ') : '';
        return {
          id: c.id,
          host,
          port: m.destinationPort || '',
          network: m.network || 'tcp',
          process: processName,
          rule,
          chain,
          upload: Number(c.upload || 0),
          download: Number(c.download || 0),
          start: c.start || null,
        };
      })
      .filter((c) => {
        if (!filterLower) return true;
        return (
          c.host.toLowerCase().includes(filterLower) ||
          c.process.toLowerCase().includes(filterLower) ||
          c.chain.toLowerCase().includes(filterLower) ||
          c.rule.toLowerCase().includes(filterLower)
        );
      })
      .sort((a, b) => b.download + b.upload - (a.download + a.upload));

    return {
      available: true,
      transport: ep.transport,
      version: verRes.json?.version || null,
      mode: cfg.mode || 'rule',
      mixedPort: cfg['mixed-port'] || 7897,
      allowLan: Boolean(cfg['allow-lan']),
      tunEnabled: Boolean(cfg.tun?.enable),
      tunDevice: cfg.tun?.device || null,
      traffic: {
        downloadTotal: downTotal,
        uploadTotal: upTotal,
        downloadBps: downBps,
        uploadBps: upBps,
        activeConnections: rawConns.length,
      },
      groups,
      connections: mappedConns.slice(0, maxConnections),
      filteredConnectionCount: mappedConns.length,
    };
  }

  async setMode(clashDir, mode) {
    const clean = String(mode || '').toLowerCase();
    if (!['rule', 'global', 'direct'].includes(clean)) {
      return { ok: false, error: 'mode must be rule, global, or direct' };
    }
    const ep = await this._discover(clashDir);
    if (!ep) return { ok: false, error: 'Mihomo live controller not available' };
    const r = await this._request(ep, 'PATCH', '/configs', { mode: clean });
    return { ok: r.ok, mode: clean, status: r.status, error: r.ok ? null : r.text || r.error };
  }

  async selectProxy(clashDir, group, node) {
    if (!group || !node) return { ok: false, error: 'group and node are required' };
    const ep = await this._discover(clashDir);
    if (!ep) return { ok: false, error: 'Mihomo live controller not available' };
    const r = await this._request(ep, 'PUT', `/proxies/${encodeURIComponent(group)}`, { name: node });
    return { ok: r.ok, group, node, status: r.status, error: r.ok ? null : r.text || r.error };
  }

  async testProxyDelay(clashDir, proxyName, testUrl = 'https://www.gstatic.com/generate_204', timeout = 3500) {
    if (!proxyName) return { ok: false, error: 'proxyName is required' };
    const ep = await this._discover(clashDir);
    if (!ep) return { ok: false, error: 'Mihomo live controller not available' };
    const qs = `?url=${encodeURIComponent(testUrl)}&timeout=${Number(timeout)}`;
    const r = await this._request(ep, 'GET', `/proxies/${encodeURIComponent(proxyName)}/delay${qs}`, null, timeout + 1500);
    return {
      ok: r.ok,
      proxyName,
      delay: r.json?.delay ?? null,
      error: r.ok ? null : r.json?.message || r.text || r.error,
    };
  }

  async closeConnection(clashDir, connId) {
    const ep = await this._discover(clashDir);
    if (!ep) return { ok: false, error: 'Mihomo live controller not available' };
    const targetPath = connId === 'all' ? '/connections' : `/connections/${encodeURIComponent(connId)}`;
    const r = await this._request(ep, 'DELETE', targetPath);
    return { ok: r.ok, closed: connId, status: r.status, error: r.ok ? null : r.text || r.error };
  }

  async batchTestGroup(
    clashDir,
    group,
    { autoSelectFastest = false, testUrl = 'https://www.gstatic.com/generate_204', timeout = 3000 } = {}
  ) {
    if (!group) return { ok: false, error: 'group is required' };
    const ep = await this._discover(clashDir);
    if (!ep) return { ok: false, error: 'Mihomo live controller not available' };

    const proxyRes = await this._request(ep, 'GET', '/proxies');
    if (!proxyRes.ok) return { ok: false, error: proxyRes.error || 'Failed to read proxies' };
    const groupObj = proxyRes.json?.proxies?.[group];
    if (!groupObj || !Array.isArray(groupObj.all)) {
      return { ok: false, error: `Proxy group not found: ${group}` };
    }

    const candidates = groupObj.all.filter((n) => n !== 'DIRECT' && n !== 'REJECT').slice(0, 60);
    const delays = {};
    const concurrency = 8;
    for (let i = 0; i < candidates.length; i += concurrency) {
      const batch = candidates.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async (nodeName) => {
          const qs = `?url=${encodeURIComponent(testUrl)}&timeout=${Number(timeout)}`;
          const r = await this._request(ep, 'GET', `/proxies/${encodeURIComponent(nodeName)}/delay${qs}`, null, timeout + 1200);
          return { nodeName, delay: r.ok && typeof r.json?.delay === 'number' ? r.json.delay : null };
        })
      );
      for (const item of results) delays[item.nodeName] = item.delay;
    }

    const reachable = Object.entries(delays)
      .filter(([, d]) => typeof d === 'number' && d > 0)
      .sort((a, b) => a[1] - b[1]);

    const fastest = reachable.length > 0 ? { node: reachable[0][0], delay: reachable[0][1] } : null;
    let switched = false;
    if (autoSelectFastest && fastest) {
      const sel = await this.selectProxy(clashDir, group, fastest.node);
      switched = Boolean(sel.ok);
    }

    return {
      ok: true,
      group,
      testedCount: candidates.length,
      reachableCount: reachable.length,
      delays,
      fastest,
      switched,
    };
  }
}
