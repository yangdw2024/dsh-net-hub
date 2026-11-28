import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export function formatTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

export async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readTextSafe(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

export async function readJsonSafe(filePath) {
  const text = await readTextSafe(filePath);
  if (text === null) return null;
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export async function writeFileAtomicWithBackup(filePath, content) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  let backupPath = null;
  if (await fileExists(filePath)) {
    backupPath = `${filePath}.${formatTimestamp()}.bak`;
    await copyFile(filePath, backupPath);
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, content, { encoding: 'utf8' });
  await rename(tmpPath, filePath);
  return { backupPath };
}

export async function runExecFile(cmd, args, options = {}) {
  const timeout = options.timeout ?? 5000;
  try {
    const res = await execFileP(cmd, args, {
      timeout,
      windowsHide: true,
      maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
      env: options.env ?? process.env,
    });
    return {
      ok: true,
      code: 0,
      stdout: String(res.stdout ?? ''),
      stderr: String(res.stderr ?? ''),
    };
  } catch (err) {
    return {
      ok: false,
      code: typeof err?.code === 'number' ? err.code : 1,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? err?.message ?? String(err)),
    };
  }
}

export async function runPowerShellJson(script, timeout = 7000) {
  const wrapped = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ErrorActionPreference = 'SilentlyContinue'; ${script}`;
  const candidates = ['pwsh', 'powershell'];
  for (const exe of candidates) {
    const res = await runExecFile(
      exe,
      ['-NoProfile', '-NonInteractive', '-Command', wrapped],
      { timeout }
    );
    if (res.stdout && res.stdout.trim()) {
      try {
        return { ok: true, data: JSON.parse(res.stdout.trim()) };
      } catch {
        return { ok: false, error: 'Failed to parse PowerShell JSON output', raw: res.stdout.slice(0, 500) };
      }
    }
    if (res.ok) return { ok: true, data: null };
  }
  return { ok: false, error: 'PowerShell unavailable' };
}

export function probeTcp(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok, error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, latencyMs: Date.now() - started, error: error ?? null });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, null));
    socket.once('timeout', () => finish(false, 'timeout'));
    socket.once('error', (err) => finish(false, err?.code || err?.message || 'error'));
  });
}

export function probeRawHttpHead(host, port, hostHeader, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;
    let buf = '';
    const finish = (ok, statusLine, error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        ok,
        latencyMs: Date.now() - started,
        statusLine: statusLine ?? null,
        error: error ?? null,
      });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      const hdr = hostHeader || (port === 80 ? host : `${host}:${port}`);
      socket.write(`HEAD / HTTP/1.1\r\nHost: ${hdr}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\r\n');
      if (idx > 0) {
        finish(true, buf.slice(0, idx), null);
      }
    });
    socket.once('end', () => {
      if (buf.length > 0) finish(true, buf.split('\r\n')[0], null);
      else finish(false, null, 'connection closed (0 bytes)');
    });
    socket.once('timeout', () => finish(false, null, 'timeout'));
    socket.once('error', (err) => finish(false, null, err?.code || err?.message || 'error'));
  });
}

export function probeViaHttpProxy(proxyHost, proxyPort, targetHost, targetPort, timeoutMs = 4500) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host: proxyHost, port: proxyPort });
    let settled = false;
    let stage = 'connect';
    let buf = '';
    const finish = (ok, statusLine, error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        ok,
        latencyMs: Date.now() - started,
        statusLine: statusLine ?? null,
        error: error ?? null,
      });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`
      );
    });
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (stage === 'connect') {
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const firstLine = buf.slice(0, buf.indexOf('\r\n'));
        if (!firstLine.includes('200')) {
          finish(false, firstLine, `proxy rejected CONNECT: ${firstLine}`);
          return;
        }
        stage = 'target';
        buf = buf.slice(headerEnd + 4);
        socket.write(
          `HEAD / HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nConnection: close\r\n\r\n`
        );
      }
      if (stage === 'target') {
        const idx = buf.indexOf('\r\n');
        if (idx > 0) {
          finish(true, buf.slice(0, idx), null);
        }
      }
    });
    socket.once('end', () => {
      if (stage === 'target' && buf.length > 0) finish(true, buf.split('\r\n')[0], null);
      else finish(false, null, 'proxy tunnel closed before backend response');
    });
    socket.once('timeout', () => finish(false, null, 'timeout'));
    socket.once('error', (err) => finish(false, null, err?.code || err?.message || 'error'));
  });
}

export function isLoopbackAddress(addr) {
  if (typeof addr !== 'string' || !addr) return false;
  const cleaned = addr.replace(/^::ffff:/i, '').toLowerCase();
  return cleaned === '127.0.0.1' || cleaned === '::1' || cleaned.startsWith('127.');
}

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string' || !hostname) return false;
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return clean === 'localhost' || clean === '::1' || clean === '127.0.0.1' || clean.startsWith('127.');
}

export function isLoopbackRequest(req) {
  const remoteAddress = req?.socket?.remoteAddress;
  if (!isLoopbackAddress(remoteAddress)) return false;
  const headers = req?.headers ?? {};
  if (headers['x-forwarded-for'] !== undefined || headers['cf-connecting-ip'] !== undefined) {
    return false;
  }
  const host = headers.host;
  if (typeof host !== 'string') return false;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (!isLoopbackHostname(hostUrl.hostname)) return false;
  if (headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

export async function readRequestJsonBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body exceeds limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function writeJsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}
