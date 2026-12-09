import crypto from 'node:crypto';
import http from 'node:http';
import { redactDeep, redactString } from '../redact.js';

const MAX_CAPTURE_BYTES = 16 * 1024;
const MAX_RING_ENTRIES = 80;
const SENSITIVE_CONTROL_PORTS = new Set([2019, 9090, 9097]);

function timingSafeTokenEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function stripTokenQueryParam(rawUrl) {
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    if (parsed.searchParams.has('token')) {
      parsed.searchParams.delete('token');
    }
    return parsed.pathname + parsed.search;
  } catch {
    return rawUrl;
  }
}

function isTextLikeContentType(ct) {
  const s = String(ct || '').toLowerCase();
  if (!s) return true;
  return (
    s.includes('json') ||
    s.includes('text/') ||
    s.includes('event-stream') ||
    s.includes('xml') ||
    s.includes('javascript') ||
    s.includes('x-www-form-urlencoded')
  );
}

function sanitizeHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (/^(authorization|cookie|set-cookie|x-api-key|api-key|proxy-authorization)$/i.test(k)) {
      out[k] = '<REDACTED>';
    } else {
      out[k] = Array.isArray(v) ? v.map((x) => redactString(String(x))) : redactString(String(v));
    }
  }
  return out;
}

function captureBodyPreview(chunks, totalBytes, contentType) {
  if (!chunks.length) return '';
  if (!isTextLikeContentType(contentType)) {
    return `<binary ${totalBytes} bytes (${contentType || 'unknown'})>`;
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  let safe = redactString(raw);
  try {
    const parsed = JSON.parse(raw);
    safe = JSON.stringify(redactDeep(parsed), null, 2);
  } catch {
    // Keep redacted plain text / SSE text
  }
  return totalBytes > MAX_CAPTURE_BYTES ? `${safe}\n... [truncated, ${totalBytes} bytes total]` : safe;
}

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

  _serializeSummaryLog(entry) {
    return {
      reqId: entry.reqId,
      at: entry.at,
      clientIp: entry.clientIp,
      method: entry.method,
      path: entry.path,
      status: entry.status,
      ttftMs: entry.ttftMs,
      latencyMs: entry.latencyMs,
      reqBytes: entry.reqBytes,
      resBytes: entry.resBytes,
      contentType: entry.contentType,
      isStream: entry.isStream,
      error: entry.error || null,
    };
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
      tokenHint: s.token ? `${s.token.slice(0, 6)}...${s.token.slice(-4)}` : null,
      createdAt: s.createdAt,
      requestCount: s.requestCount,
      errorCount: s.errorCount,
      totalBytesIn: s.totalBytesIn,
      totalBytesOut: s.totalBytesOut,
      urls: {
        local: `http://127.0.0.1:${s.listenPort}`,
        lan: lanIp ? `http://${lanIp}:${s.listenPort}` : null,
        tailscale: tailscaleIp ? `http://${tailscaleIp}:${s.listenPort}` : null,
      },
      recentLogs: s.logs.slice(-40).map((e) => this._serializeSummaryLog(e)),
    };
  }

  getRequestDetail(shareId, reqId) {
    const rec = this.shares.get(shareId);
    if (!rec) return { ok: false, error: `Share not found: ${shareId}` };
    const entry = rec.logs.find((e) => e.reqId === reqId);
    if (!entry) return { ok: false, error: `Request not found: ${reqId}` };
    return {
      ok: true,
      shareId,
      detail: {
        ...this._serializeSummaryLog(entry),
        rawUrl: entry.rawUrl,
        reqHeaders: entry.reqHeaders,
        resHeaders: entry.resHeaders,
        reqBodyPreview: entry.reqBodyPreview,
        resBodyPreview: entry.resBodyPreview,
      },
    };
  }

  clearLogs(shareId) {
    const rec = this.shares.get(shareId);
    if (!rec) return { ok: false, error: `Share not found: ${shareId}` };
    rec.logs = [];
    return { ok: true, shareId };
  }

  async replayRequest(shareId, reqId) {
    const rec = this.shares.get(shareId);
    if (!rec) return { ok: false, error: `Share not found: ${shareId}` };
    const entry = rec.logs.find((e) => e.reqId === reqId);
    if (!entry) return { ok: false, error: `Request not found: ${reqId}` };

    const started = Date.now();
    const headers = {};
    for (const [k, v] of Object.entries(entry.replayHeaders || {})) {
      if (!/^(host|content-length|connection|transfer-encoding)$/i.test(k)) {
        headers[k] = v;
      }
    }
    if (rec.requireToken && rec.token) {
      headers.Authorization = `Bearer ${rec.token}`;
    }

    try {
      const init = {
        method: entry.method,
        headers,
        signal: AbortSignal.timeout(10000),
      };
      if (!['GET', 'HEAD'].includes(entry.method) && entry.replayBody && entry.replayBody.length > 0) {
        init.body = entry.replayBody;
      }
      const resp = await fetch(`http://127.0.0.1:${rec.listenPort}${entry.rawUrl}`, init);
      const text = await resp.text();
      return {
        ok: true,
        shareId,
        replayedReqId: reqId,
        status: resp.status,
        latencyMs: Date.now() - started,
        preview: redactString(text.slice(0, 300)),
      };
    } catch (err) {
      return {
        ok: false,
        shareId,
        replayedReqId: reqId,
        error: err instanceof Error ? err.message : String(err),
        latencyMs: Date.now() - started,
      };
    }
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
    const dshPort = Number(process.env.DSH_PORT || process.env.PORT || 0);
    if (SENSITIVE_CONTROL_PORTS.has(tPort) || (dshPort > 0 && tPort === dshPort)) {
      return { ok: false, error: `Refusing to proxy sensitive control-plane port ${tPort}` };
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
      totalBytesIn: 0,
      totalBytesOut: 0,
      logs: [],
      server: null,
    };

    const pushLog = (entry) => {
      record.logs.push(entry);
      if (record.logs.length > MAX_RING_ENTRIES) record.logs.shift();
    };

    const server = http.createServer((clientReq, clientRes) => {
      const started = Date.now();
      const reqId = `req-${crypto.randomBytes(4).toString('hex')}`;
      const clientIp = (clientReq.socket?.remoteAddress || '').replace(/^::ffff:/, '');
      const method = clientReq.method || 'GET';
      const rawUrl = clientReq.url || '/';
      const cleanPath = redactString(rawUrl.split('?')[0]);

      if (rawUrl === '/__net_hub_health') {
        clientRes.writeHead(200, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ ok: true, id: record.id }));
        return;
      }

      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
      } catch {
        clientRes.writeHead(400, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ ok: false, error: 'Malformed request URL' }));
        return;
      }

      if (record.requireToken && record.token) {
        const auth = String(clientReq.headers.authorization || '');
        const queryTok = parsedUrl.searchParams.get('token');
        const headerTok = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        if (!timingSafeTokenEqual(headerTok, record.token) && !timingSafeTokenEqual(queryTok, record.token)) {
          record.requestCount += 1;
          record.errorCount += 1;
          pushLog({
            reqId,
            at: new Date().toISOString(),
            clientIp,
            method,
            path: cleanPath,
            rawUrl: redactString(rawUrl),
            status: 401,
            ttftMs: Date.now() - started,
            latencyMs: Date.now() - started,
            reqBytes: 0,
            resBytes: 0,
            contentType: 'application/json',
            isStream: false,
            reqHeaders: sanitizeHeaders(clientReq.headers),
            resHeaders: { 'content-type': 'application/json' },
            reqBodyPreview: '',
            resBodyPreview: '{"ok":false,"error":"Unauthorized"}',
            error: 'unauthorized (token mismatch)',
          });
          clientRes.writeHead(401, { 'content-type': 'application/json' });
          clientRes.end(JSON.stringify({ ok: false, error: 'Unauthorized: invalid Net Hub share token' }));
          return;
        }
      }

      // Capture bounded request body chunks without delaying stream forwarding
      const reqChunks = [];
      let reqCaptured = 0;
      let reqBytes = 0;
      clientReq.on('data', (chunk) => {
        reqBytes += chunk.length;
        if (reqCaptured < MAX_CAPTURE_BYTES) {
          const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - reqCaptured);
          reqChunks.push(slice);
          reqCaptured += slice.length;
        }
      });

      const upstreamPath = stripTokenQueryParam(rawUrl);
      const fwdHeaders = { ...clientReq.headers };
      const origHost = String(clientReq.headers.host || '').trim();
      const prevXff = String(clientReq.headers['x-forwarded-for'] || '').trim();
      fwdHeaders['x-forwarded-for'] = prevXff ? `${prevXff}, ${clientIp || '127.0.0.1'}` : (clientIp || '127.0.0.1');
      if (origHost) {
        fwdHeaders['x-forwarded-host'] = origHost;
      }
      fwdHeaders.host = `${targetHost}:${tPort}`;
      if (record.requireToken && fwdHeaders.authorization === `Bearer ${record.token}`) {
        delete fwdHeaders.authorization;
      }

      const proxyReq = http.request(
        {
          hostname: targetHost,
          port: tPort,
          path: upstreamPath,
          method,
          headers: fwdHeaders,
        },
        (proxyRes) => {
          const status = proxyRes.statusCode || 502;
          const resCt = String(proxyRes.headers['content-type'] || '');
          const isStream = resCt.toLowerCase().includes('event-stream');
          let ttftMs = null;
          let resBytes = 0;
          const resChunks = [];
          let resCaptured = 0;

          clientRes.writeHead(status, proxyRes.headers);
          proxyRes.on('data', (chunk) => {
            if (ttftMs === null) ttftMs = Date.now() - started;
            resBytes += chunk.length;
            if (resCaptured < MAX_CAPTURE_BYTES) {
              const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - resCaptured);
              resChunks.push(slice);
              resCaptured += slice.length;
            }
          });
          proxyRes.pipe(clientRes);
          proxyRes.once('end', () => {
            const totalMs = Date.now() - started;
            record.requestCount += 1;
            record.totalBytesIn += reqBytes;
            record.totalBytesOut += resBytes;
            if (status >= 400) record.errorCount += 1;
            pushLog({
              reqId,
              at: new Date().toISOString(),
              clientIp,
              method,
              path: cleanPath,
              rawUrl: redactString(rawUrl),
              status,
              ttftMs: ttftMs ?? totalMs,
              latencyMs: totalMs,
              reqBytes,
              resBytes,
              contentType: resCt.split(';')[0] || '',
              isStream,
              reqHeaders: sanitizeHeaders(clientReq.headers),
              resHeaders: sanitizeHeaders(proxyRes.headers),
              reqBodyPreview: captureBodyPreview(reqChunks, reqBytes, clientReq.headers['content-type']),
              resBodyPreview: captureBodyPreview(resChunks, resBytes, resCt),
              // Keep bounded raw replay buffer in memory only (never serialized out)
              replayHeaders: { ...fwdHeaders },
              replayBody: reqBytes <= MAX_CAPTURE_BYTES ? Buffer.concat(reqChunks) : null,
              error: null,
            });
          });
        }
      );

      proxyReq.on('error', (err) => {
        const totalMs = Date.now() - started;
        record.requestCount += 1;
        record.errorCount += 1;
        pushLog({
          reqId,
          at: new Date().toISOString(),
          clientIp,
          method,
          path: cleanPath,
          rawUrl: redactString(rawUrl),
          status: 502,
          ttftMs: totalMs,
          latencyMs: totalMs,
          reqBytes,
          resBytes: 0,
          contentType: 'application/json',
          isStream: false,
          reqHeaders: sanitizeHeaders(clientReq.headers),
          resHeaders: {},
          reqBodyPreview: captureBodyPreview(reqChunks, reqBytes, clientReq.headers['content-type']),
          resBodyPreview: '',
          error: err.code || err.message,
        });
        if (!clientRes.headersSent) {
          clientRes.writeHead(502, { 'content-type': 'application/json' });
          clientRes.end(JSON.stringify({ ok: false, error: `Upstream error: ${err.message}` }));
        } else {
          clientRes.destroy();
        }
      });

      // Propagate client disconnect immediately (abort upstream to prevent wasted LLM tokens)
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
