import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findExecutable, getPlatformKind } from '../platform.js';
import { fileExists, runExecFile } from '../utils.js';

export const QUICK_TUNNEL_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i;

export function extractQuickTunnelUrl(text) {
  const m = String(text ?? '').match(QUICK_TUNNEL_URL_RE);
  return m ? m[0] : null;
}

export function getCloudflaredInstallHint() {
  const plat = getPlatformKind();
  if (plat === 'windows') return 'winget install --id Cloudflare.cloudflared';
  if (plat === 'macos') return 'brew install cloudflared';
  return 'curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared';
}

export class CloudflaredTunnelManager {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.tunnels = new Map();
  }

  async _scanDshCloudflaredDir() {
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const baseDir = path.join(os.homedir(), '.dsh', 'cloudflared');
    if (!(await fileExists(baseDir))) return [];
    const found = [];
    try {
      const entries = await readdir(baseDir, { withFileTypes: true });
      // Sort descending so newest version (e.g. 2026.11.0) is picked first
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
      for (const ver of dirs) {
        const verDir = path.join(baseDir, ver);
        const direct = path.join(verDir, exeName);
        if (await fileExists(direct)) found.push(direct);
        const subEntries = await readdir(verDir, { withFileTypes: true }).catch(() => []);
        for (const sub of subEntries) {
          if (!sub.isDirectory()) continue;
          const nested = path.join(verDir, sub.name, exeName);
          if (await fileExists(nested)) found.push(nested);
        }
      }
      const rootDirect = path.join(baseDir, exeName);
      if (await fileExists(rootDirect)) found.push(rootDirect);
    } catch {
      // Ignore scan errors
    }
    return found;
  }

  async resolveBinary() {
    const cfg = this.getConfig() || {};
    const extras = [];
    if (cfg.cloudflaredBinary) extras.push(cfg.cloudflaredBinary);
    const dshFound = await this._scanDshCloudflaredDir();
    extras.push(...dshFound);

    if (process.platform === 'win32') {
      extras.push(
        'C:\\Program Files\\cloudflared\\cloudflared.exe',
        'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
        path.join(os.homedir(), '.local', 'bin', 'cloudflared.exe')
      );
      if (process.env.DSH_PROFILE_DIR) {
        extras.push(path.join(process.env.DSH_PROFILE_DIR, 'node_modules', 'cloudflared', 'bin', 'cloudflared.exe'));
      }
    } else if (process.platform === 'darwin') {
      extras.push('/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared');
    } else {
      extras.push('/usr/local/bin/cloudflared', '/usr/bin/cloudflared', path.join(os.homedir(), '.local', 'bin', 'cloudflared'));
    }
    return findExecutable(process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared', extras);
  }

  async getStatus() {
    const binary = await this.resolveBinary();
    let version = null;
    if (binary) {
      const r = await runExecFile(binary, ['--version'], { timeout: 2500 });
      if (r.ok || r.stdout) {
        const m = `${r.stdout} ${r.stderr}`.match(/cloudflared version\s+([^\s]+)/i);
        version = m ? m[1] : r.stdout.trim().slice(0, 40) || null;
      }
    }
    return {
      id: 'cloudflared',
      installed: Boolean(binary),
      binary,
      version,
      installHint: getCloudflaredInstallHint(),
      activeCount: this.tunnels.size,
      tunnels: [...this.tunnels.values()].map((t) => this._serialize(t)),
    };
  }

  _serialize(t) {
    return {
      id: t.id,
      label: t.label,
      localUrl: t.localUrl,
      publicUrl: t.publicUrl,
      linkedShareId: t.linkedShareId || null,
      pid: t.child && !t.child.killed ? t.child.pid : null,
      status: t.status,
      startedAt: t.startedAt,
      recentLogs: t.logs.slice(-15),
    };
  }

  async start({ targetPort, targetHost = '127.0.0.1', label = '', linkedShareId = null, timeoutMs = 15000 } = {}) {
    const port = Number(targetPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: 'Valid targetPort (1-65535) is required' };
    }
    const binary = await this.resolveBinary();
    if (!binary) {
      return {
        ok: false,
        code: 'missing_binary',
        error: 'cloudflared binary not found on this machine.',
        installHint: getCloudflaredInstallHint(),
      };
    }

    const id = `cf-${crypto.randomBytes(3).toString('hex')}`;
    const localUrl = `http://${targetHost}:${port}`;
    const record = {
      id,
      label: label || `Tunnel :${port}`,
      localUrl,
      publicUrl: null,
      linkedShareId,
      status: 'starting',
      startedAt: new Date().toISOString(),
      logs: [],
      child: null,
    };

    const child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', localUrl], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    record.child = child;
    this.tunnels.set(id, record);

    const pushLog = (chunk) => {
      for (const line of String(chunk ?? '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        record.logs.push(trimmed.slice(0, 260));
        if (record.logs.length > 40) record.logs.shift();
      }
    };

    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const onData = (chunk) => {
        const text = String(chunk ?? '');
        pushLog(text);
        if (!record.publicUrl) {
          const url = extractQuickTunnelUrl(text);
          if (url) {
            record.publicUrl = url;
            record.status = 'running';
            done({ ok: true, tunnel: this._serialize(record) });
          }
        }
      };

      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('exit', (code, signal) => {
        record.status = 'exited';
        if (this.tunnels.get(id) === record) this.tunnels.delete(id);
        done({
          ok: false,
          error: `cloudflared exited before publishing URL (code=${code}, signal=${signal})`,
          recentLogs: record.logs.slice(-10),
        });
      });
      child.once('error', (err) => {
        record.status = 'error';
        this.tunnels.delete(id);
        done({ ok: false, error: err.message });
      });

      const timer = setTimeout(() => {
        record.status = 'timeout';
        try {
          child.kill('SIGTERM');
        } catch {}
        this.tunnels.delete(id);
        done({
          ok: false,
          error: `Timed out waiting for trycloudflare.com URL after ${timeoutMs}ms`,
          recentLogs: record.logs.slice(-10),
        });
      }, timeoutMs);
    });
  }

  async stop(id) {
    const rec = this.tunnels.get(id);
    if (!rec) return { ok: false, error: `Tunnel not found: ${id}` };
    this.tunnels.delete(id);
    try {
      rec.child?.kill('SIGTERM');
    } catch {}
    return { ok: true, stoppedId: id };
  }

  dispose() {
    for (const rec of this.tunnels.values()) {
      try {
        rec.child?.kill('SIGTERM');
      } catch {}
    }
    this.tunnels.clear();
  }
}
