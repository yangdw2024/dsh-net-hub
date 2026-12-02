import crypto from 'node:crypto';
import http from 'node:http';
import { redactString } from '../redact.js';

export class BuiltinShareProxyManager {
  constructor() {
    this.shares = new Map();
  }

  list({ lanIp = null, tailscaleIp = null } = {}) {
    const items = [];
    for (const s of this.shares.values()) {
      items.push(this._serialize(s, { lanIp, tailscaleIp }));
    }
    return items;
  }

  _serialize(s, { lanIp = null, tailscaleIp = null } = {}) {
    return {
      id: s.id,
      label: s.label,
      listenHost: s.listenHost,
      listenPort: s.listenPort,
      targetHost: s.targetHost,
      targetPort: s.targetPort,
      requireToken: s.requireToken,
      // Only return a masked token hint in overview; full token returned once on create
      tokenHint: s.token ? `${s.token.slice(0, 6)}...${s.token.slice(-4)}` : null,
      createdAt: s.createdAt,
      requestCount: s.requestCount,
      errorCount: s.errorCount,
      urls: {
        local: `http://127.0.0.1:${s.listenPort}`,
        lan: lanIp ? `http://${lanIp}:${s.listenPort}` : null,
        tailscale: tailscaleIp ? `http://${tailscaleIp}:${s.listenPort}` : null,
      },
      recentLogs: s.logs.slice(-25),
    };
  }

  async create({
    targetPort,
    targetHost = '127.0.0.1',
    listenPort = 0,
    listenHost = '127.0.0.1',
    label = '',
    requireToken = true,
    lanIp = null,
    tailscaleIp = null,
  } = {}) {
    const tPort = Number(targetPort);
    if (!Number.isInteger(tPort) || tPort < 1 || tPort > 65535) {
      return { ok: false, error: 'Valid targetPort (1-65535) is required' };
    }
    const lPort = Number(listenPort || 0);
    if (!Number.isInteger(lPort) || lPort < 0 || lPort > 65535) {
      return { ok: false, error: 'Invalid listenPort' };
    }

    const id = `share-${crypto.randomBytes(3).toString('hex')}`;
    const token = requireToken ? `nh_${crypto.randomBytes(12).toString('hex')}` : null;

    const record = {
      id,
      label: label || `Local :${tPort}`,
      listenHost,
      listenPort: lPort,
      targetHost,
      targetPort: tPort,
      requireToken: Boolean(requireToken),
      token,
      createdAt: new Date().toISOString(),
      requestCount: 0,
      errorCount: 0,
      logs: [],
      server: null,
    };

    const pushLog = (entry) => {
      record.logs.push(entry);
      if (record.logs.length > 50) record.logs.shift();
    };

    const server = http.createServer((clientReq, clientRes) => {
      const started = Date.now();
      const clientIp = (clientReq.socket?.remoteAddress || '').replace(/^::ffff:/, '');
      const method = clientReq.method || 'GET';
      const rawUrl = clientReq.url || '/';

      // Built-in health endpoint on share proxy
      if (rawUrl === '/__net_hub_health') {
        clientRes.writeHead(200, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ ok: true, id: record.id, target: `${targetHost}:${tPort}` }));
        return;
      }

      // Optional access token verification
      if (record.requireToken && record.token) {
        const auth = String(clientReq.headers.authorization || '');
        const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
        const queryTok = parsedUrl.searchParams.get('token');
        const headerTok = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        if (headerTok !== record.token && queryTok !== record.token) {
          record.requestCount += 1;
          record.errorCount += 1;
          pushLog({
            at: new Date().toISOString(),
            clientIp,
            method,
            path: redactString(parsedUrl.pathname),
            status: 401,
            latencyMs: Date.now() - started,
            error: 'unauthorized (token mismatch)',
          });
          clientRes.writeHead(401, { 'content-type': 'application/json' });
          clientRes.end(JSON.stringify({ ok: false, error: 'Unauthorized: invalid Net Hub share token' }));
          return;
        }
      }

      const fwdHeaders = { ...clientReq.headers };
      fwdHeaders.host = `${targetHost}:${tPort}`;
      // Strip share-proxy token only if user didn't pass an upstream API key
      if (record.requireToken && fwdHeaders.authorization === `Bearer ${record.token}`) {
        delete fwdHeaders.authorization;
      }

      const proxyReq = http.request(
        {
          hostname: targetHost,
          port: tPort,
          path: rawUrl,
          method,
          headers: fwdHeaders,
        },
        (proxyRes) => {
          const status = proxyRes.statusCode || 502;
          let bytes = 0;
          clientRes.writeHead(status, proxyRes.headers);
          proxyRes.on('data', (chunk) => {
            bytes += chunk.length;
          });
          proxyRes.pipe(clientRes);
          proxyRes.once('end', () => {
            record.requestCount += 1;
            if (status >= 400) record.errorCount += 1;
            pushLog({
              at: new Date().toISOString(),
              clientIp,
              method,
              path: redactString(rawUrl.split('?')[0]),
              status,
              latencyMs: Date.now() - started,
              bytes,
            });
          });
        }
      );

      proxyReq.on('error', (err) => {
        record.requestCount += 1;
        record.errorCount += 1;
        pushLog({
          at: new Date().toISOString(),
          clientIp,
          method,
          path: redactString(rawUrl.split('?')[0]),
          status: 502,
          latencyMs: Date.now() - started,
          error: err.code || err.message,
        });
        if (!clientRes.headersSent) {
          clientRes.writeHead(502, { 'content-type': 'application/json' });
          clientRes.end(JSON.stringify({ ok: false, error: `Upstream error: ${err.message}` }));
        } else {
          clientRes.destroy();
        }
      });

      // Propagate client disconnect immediately (abort upstream to avoid wasted LLM tokens!)
      clientRes.on('close', () => {
        if (!clientRes.writableEnded) {
          proxyReq.destroy();
        }
      });

      clientReq.pipe(proxyReq);
    });

    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(lPort, listenHost, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      return { ok: false, error: `Failed to bind ${listenHost}:${lPort}: ${err.message}` };
    }

    const addr = server.address();
    record.listenPort = typeof addr === 'object' && addr ? addr.port : lPort;
    record.server = server;
    this.shares.set(id, record);

    return {
      ok: true,
      share: this._serialize(record, { lanIp, tailscaleIp }),
      // Returned once at creation time so the user can copy it if requireToken=true
      accessToken: token,
    };
  }

  async stop(id) {
    const rec = this.shares.get(id);
    if (!rec) return { ok: false, error: `Share not found: ${id}` };
    this.shares.delete(id);
    await new Promise((resolve) => {
      try {
        rec.server?.closeAllConnections?.();
        rec.server?.close(() => resolve());
      } catch {
        resolve();
      }
    });
    return { ok: true, stoppedId: id };
  }

  async testShare(id, testPath = '/') {
    const rec = this.shares.get(id);
    if (!rec) return { ok: false, error: `Share not found: ${id}` };
    const cleanPath = String(testPath || '/').startsWith('/') ? testPath : `/${testPath}`;
    const started = Date.now();
    const headers = {};
    if (rec.requireToken && rec.token) {
      headers.Authorization = `Bearer ${rec.token}`;
    }
    try {
      const resp = await fetch(`http://127.0.0.1:${rec.listenPort}${cleanPath}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(4500),
      });
      const text = await resp.text();
      return {
        ok: true,
        shareId: id,
        url: `http://127.0.0.1:${rec.listenPort}${cleanPath}`,
        status: resp.status,
        latencyMs: Date.now() - started,
        preview: redactString(text.slice(0, 260)),
      };
    } catch (err) {
      return {
        ok: false,
        shareId: id,
        error: err instanceof Error ? err.message : String(err),
        latencyMs: Date.now() - started,
      };
    }
  }

  dispose() {
    for (const rec of this.shares.values()) {
      try {
        rec.server?.closeAllConnections?.();
        rec.server?.close();
      } catch {}
    }
    this.shares.clear();
  }
}
