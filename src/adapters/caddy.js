import { spawn } from 'node:child_process';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findExecutable } from '../platform.js';
import {
  fileExists,
  probeTcp,
  readTextSafe,
  runExecFile,
  writeFileAtomicWithBackup,
} from '../utils.js';

const DEFAULT_STATE_DIR = path.join(os.homedir(), '.dsh', 'net-hub');
const DEFAULT_CADDYFILE_PATH = path.join(DEFAULT_STATE_DIR, 'Caddyfile');

function sanitizeListenAddr(addr, isSiteBlock = false) {
  let raw = String(addr ?? '').trim();
  if (!raw) return ':8088';
  // Allow host:port, :port, or scheme://host:port; reject whitespace/braces/control chars
  if (/[\s{};\r\n]/.test(raw)) {
    throw new Error(`Invalid listenAddr: ${raw}`);
  }
  // In Caddy v2, bare IP/localhost site addresses like "127.0.0.1:8088" trigger internal Auto-HTTPS
  // unless prefixed with http://. Keep ":8088", explicit schemes, and domain names (e.g. *.ts.net) intact.
  if (isSiteBlock && !/^[a-z]+:\/\//i.test(raw) && !raw.startsWith(':')) {
    if (/^(?:\d{1,3}(?:\.\d{1,3}){3}|localhost)(?::\d+)?$/i.test(raw)) {
      raw = `http://${raw}`;
    }
  }
  return raw;
}

function sanitizePrefix(prefix) {
  let raw = String(prefix ?? '').trim();
  if (!raw.startsWith('/')) raw = `/${raw}`;
  if (/[\s{};\r\n]/.test(raw)) {
    throw new Error(`Invalid route prefix: ${raw}`);
  }
  if (!raw.endsWith('/*') && raw !== '/') {
    raw = raw.replace(/\/+$/, '') + '/*';
  }
  return raw;
}

function sanitizeUpstream(upstream) {
  const raw = String(upstream ?? '').trim();
  if (!raw || /[\s{};\r\n]/.test(raw)) {
    throw new Error(`Invalid upstream target: ${raw}`);
  }
  return raw;
}

export function generateCaddyfile({
  listenAddr = ':8088',
  adminAddr = '127.0.0.1:2019',
  routes = [
    { prefix: '/loom/*', upstream: '127.0.0.1:8787', stripPrefix: true, label: 'LoomGate' },
    { prefix: '/agy/*', upstream: '127.0.0.1:8045', stripPrefix: true, label: 'Antigravity Tools' },
  ],
  enableHealth = true,
} = {}) {
  const safeListen = sanitizeListenAddr(listenAddr, true);
  const safeAdmin = sanitizeListenAddr(adminAddr, false);
  const cleanRoutes = Array.isArray(routes) ? routes : [];

  const lines = [
    '# Managed by @local/dsh-net-hub',
    '{',
    `\tadmin ${safeAdmin}`,
    '}',
    '',
    `${safeListen} {`,
  ];

  for (const r of cleanRoutes) {
    const prefix = sanitizePrefix(r.prefix);
    const upstream = sanitizeUpstream(r.upstream);
    const strip = r.stripPrefix !== false;
    if (r.label) {
      lines.push(`\t# ${String(r.label).replace(/[\r\n]/g, ' ')}`);
    }
    const directive = strip && prefix !== '/' ? 'handle_path' : 'handle';
    lines.push(`\t${directive} ${prefix} {`);
    lines.push(`\t\treverse_proxy ${upstream} {`);
    lines.push('\t\t\tflush_interval -1');
    lines.push('\t\t}');
    lines.push('\t}');
    lines.push('');
  }

  if (enableHealth) {
    lines.push('\thandle /health {');
    lines.push('\t\trespond "dsh-net-hub caddy ok" 200');
    lines.push('\t}');
  }

  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

export function parseAdminHostPort(adminUrl) {
  try {
    const u = new URL(adminUrl.includes('://') ? adminUrl : `http://${adminUrl}`);
    return { host: u.hostname || '127.0.0.1', port: Number(u.port || 2019), origin: u.origin };
  } catch {
    return { host: '127.0.0.1', port: 2019, origin: 'http://127.0.0.1:2019' };
  }
}

export class CaddyManager {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.child = null;
    this.logs = [];
    this.stateDir = DEFAULT_STATE_DIR;
    this.caddyfilePath = DEFAULT_CADDYFILE_PATH;
    this.lastStartedAt = null;
    this.lastExit = null;
  }

  pushLog(stream, chunk) {
    const text = String(chunk ?? '');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      this.logs.push(`[${stream}] ${trimmed.slice(0, 300)}`);
      if (this.logs.length > 50) this.logs.shift();
    }
  }

  async resolveBinary() {
    const cfg = this.getConfig() || {};
    const extras = [];
    if (cfg.caddyBinary) extras.push(cfg.caddyBinary);
    if (process.platform === 'win32') {
      extras.push(
        'C:\\Program Files\\Caddy\\caddy.exe',
        'E:\\Softwares\\caddy_windows_amd64.exe',
        path.join(os.homedir(), 'Downloads', 'caddy_windows_amd64.exe')
      );
      return (
        (await findExecutable('caddy.exe', extras)) ||
        (await findExecutable('caddy_windows_amd64.exe', []))
      );
    }
    extras.push('/opt/homebrew/bin/caddy', '/usr/local/bin/caddy', '/usr/bin/caddy');
    return findExecutable('caddy', extras);
  }

  async getStatus() {
    const cfg = this.getConfig();
    const binary = await this.resolveBinary();
    const admin = parseAdminHostPort(cfg.caddyAdminUrl);
    const exists = Boolean(binary);

    let version = null;
    if (exists) {
      const verRes = await runExecFile(binary, ['version'], { timeout: 2500 });
      if (verRes.ok) version = verRes.stdout.trim().split(/\s+/)[0] || verRes.stdout.trim();
    }

    const adminProbe = await probeTcp(admin.host, admin.port, 1000);
    let adminConfigSummary = null;
    if (adminProbe.ok) {
      try {
        const res = await fetch(`${admin.origin}/config/`, {
          headers: { Origin: admin.origin },
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const json = await res.json();
          const servers = json?.apps?.http?.servers || {};
          adminConfigSummary = Object.entries(servers).map(([name, srv]) => ({
            name,
            listen: srv?.listen || [],
            routeCount: Array.isArray(srv?.routes) ? srv.routes.length : 0,
          }));
        }
      } catch {
        // Ignore admin fetch failure; TCP probe already recorded
      }
    }

    const savedCaddyfile = await readTextSafe(this.caddyfilePath);
    const defaultCaddyfile = generateCaddyfile({
      listenAddr: ':8088',
      adminAddr: `${admin.host}:${admin.port}`,
      routes: [
        { prefix: '/loom/*', upstream: `127.0.0.1:${cfg.loomgatePort}`, stripPrefix: true, label: 'LoomGate' },
        { prefix: '/agy/*', upstream: `127.0.0.1:${cfg.antigravityPort}`, stripPrefix: true, label: 'Antigravity Tools' },
      ],
    });

    return {
      installed: exists,
      binary,
      version,
      adminUrl: admin.origin,
      adminAlive: adminProbe.ok,
      managedPid: this.child && !this.child.killed ? this.child.pid : null,
      running: Boolean((this.child && !this.child.killed) || adminProbe.ok),
      lastStartedAt: this.lastStartedAt,
      lastExit: this.lastExit,
      caddyfilePath: this.caddyfilePath,
      caddyfile: savedCaddyfile ?? defaultCaddyfile,
      hasSavedCaddyfile: savedCaddyfile !== null,
      adminServers: adminConfigSummary,
      recentLogs: this.logs.slice(-20),
    };
  }

  async validateCaddyfile(caddyfileText) {
    const binary = await this.resolveBinary();
    if (!binary) {
      return { ok: false, error: 'Caddy binary not found (configure caddyBinary in Net Hub settings or add caddy to PATH)' };
    }
    await mkdir(this.stateDir, { recursive: true });
    const tmpFile = path.join(this.stateDir, `Caddyfile.validate-${process.pid}-${Date.now()}`);
    try {
      await writeFile(tmpFile, caddyfileText, 'utf8');
      const res = await runExecFile(
        binary,
        ['validate', '--config', tmpFile, '--adapter', 'caddyfile'],
        { timeout: 5000 }
      );
      return {
        ok: res.ok,
        stdout: res.stdout.trim(),
        stderr: res.stderr.trim(),
        caddyfile: caddyfileText,
      };
    } finally {
      await unlink(tmpFile).catch(() => {});
    }
  }

  async preview({ listenAddr, routes, enableHealth = true, rawCaddyfile } = {}) {
    const cfg = this.getConfig();
    const admin = parseAdminHostPort(cfg.caddyAdminUrl);
    const content =
      typeof rawCaddyfile === 'string' && rawCaddyfile.trim()
        ? rawCaddyfile
        : generateCaddyfile({
            listenAddr: listenAddr || ':8088',
            adminAddr: `${admin.host}:${admin.port}`,
            routes: routes || [
              { prefix: '/loom/*', upstream: `127.0.0.1:${cfg.loomgatePort}`, stripPrefix: true, label: 'LoomGate' },
              { prefix: '/agy/*', upstream: `127.0.0.1:${cfg.antigravityPort}`, stripPrefix: true, label: 'Antigravity Tools' },
            ],
            enableHealth,
          });
    const validation = await this.validateCaddyfile(content);
    return {
      ok: validation.ok,
      caddyfile: content,
      validation,
    };
  }

  async control({ action, caddyfile } = {}) {
    const cfg = this.getConfig();
    const binary = await this.resolveBinary();
    const admin = parseAdminHostPort(cfg.caddyAdminUrl);

    if (!binary) {
      return { ok: false, error: 'Caddy binary not found (configure caddyBinary in Net Hub settings or add caddy to PATH)' };
    }

    if (action === 'stop') {
      const stopRes = await runExecFile(binary, ['stop', '--address', `${admin.host}:${admin.port}`], {
        timeout: 4000,
      });
      if (this.child && !this.child.killed) {
        try {
          this.child.kill('SIGTERM');
        } catch {}
      }
      this.child = null;
      await new Promise((r) => setTimeout(r, 400));
      const stillAlive = (await probeTcp(admin.host, admin.port, 500)).ok;
      return {
        ok: !stillAlive,
        action: 'stop',
        adminAlive: stillAlive,
        output: (stopRes.stdout || stopRes.stderr || '').trim(),
      };
    }

    const nextText =
      typeof caddyfile === 'string' && caddyfile.trim()
        ? caddyfile
        : (await readTextSafe(this.caddyfilePath)) ||
          generateCaddyfile({
            listenAddr: ':8088',
            adminAddr: `${admin.host}:${admin.port}`,
            routes: [
              { prefix: '/loom/*', upstream: `127.0.0.1:${cfg.loomgatePort}`, stripPrefix: true, label: 'LoomGate' },
              { prefix: '/agy/*', upstream: `127.0.0.1:${cfg.antigravityPort}`, stripPrefix: true, label: 'Antigravity Tools' },
            ],
          });

    const validation = await this.validateCaddyfile(nextText);
    if (!validation.ok) {
      return {
        ok: false,
        action,
        error: 'Caddyfile validation failed',
        validation,
      };
    }

    const { backupPath } = await writeFileAtomicWithBackup(this.caddyfilePath, nextText);

    if (action === 'reload') {
      const adminUp = (await probeTcp(admin.host, admin.port, 1000)).ok;
      if (!adminUp) {
        return {
          ok: false,
          action: 'reload',
          error: `Caddy admin API (${admin.origin}) is not running; use action 'start' first.`,
          backupPath,
        };
      }
      const reloadRes = await runExecFile(
        binary,
        ['reload', '--config', this.caddyfilePath, '--adapter', 'caddyfile', '--address', `${admin.host}:${admin.port}`],
        { timeout: 6000 }
      );
      return {
        ok: reloadRes.ok,
        action: 'reload',
        backupPath,
        stdout: reloadRes.stdout.trim(),
        stderr: reloadRes.stderr.trim(),
      };
    }

    if (action === 'start') {
      const adminAlreadyUp = (await probeTcp(admin.host, admin.port, 800)).ok;
      if (adminAlreadyUp) {
        // Reload cleanly instead of colliding on admin port
        const reloadRes = await runExecFile(
          binary,
          ['reload', '--config', this.caddyfilePath, '--adapter', 'caddyfile', '--address', `${admin.host}:${admin.port}`],
          { timeout: 6000 }
        );
        return {
          ok: reloadRes.ok,
          action: 'start',
          reloadedExisting: true,
          backupPath,
          stdout: reloadRes.stdout.trim(),
          stderr: reloadRes.stderr.trim(),
        };
      }

      this.lastExit = null;
      const child = spawn(binary, ['run', '--config', this.caddyfilePath, '--adapter', 'caddyfile'], {
        cwd: this.stateDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.child = child;
      this.lastStartedAt = new Date().toISOString();
      child.stdout?.on('data', (d) => this.pushLog('out', d));
      child.stderr?.on('data', (d) => this.pushLog('err', d));
      child.once('exit', (code, signal) => {
        this.lastExit = { code, signal, at: new Date().toISOString() };
        if (this.child === child) this.child = null;
      });

      // Wait up to 3s for admin API & servers readiness or early exit
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (!this.child || this.child.exitCode !== null) break;
        const alive = (await probeTcp(admin.host, admin.port, 300)).ok;
        if (alive) {
          try {
            const cfgRes = await fetch(`${admin.origin}/config/`, {
              headers: { Origin: admin.origin },
              signal: AbortSignal.timeout(500),
            });
            if (cfgRes.ok) {
              return {
                ok: true,
                action: 'start',
                pid: child.pid,
                adminUrl: admin.origin,
                caddyfilePath: this.caddyfilePath,
                backupPath,
              };
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      const alive = (await probeTcp(admin.host, admin.port, 400)).ok;
      return {
        ok: alive,
        action: 'start',
        pid: this.child?.pid ?? null,
        adminAlive: alive,
        lastExit: this.lastExit,
        recentLogs: this.logs.slice(-10),
        error: alive ? null : 'Caddy exited or admin API did not become ready within 2.5s',
      };
    }

    return { ok: false, error: `Unsupported Caddy action: ${action}` };
  }

  async testRoute({ url } = {}) {
    const clean = String(url || '').trim();
    if (!clean) return { ok: false, error: 'url is required' };
    const started = Date.now();
    try {
      const resp = await fetch(clean, { method: 'GET', signal: AbortSignal.timeout(4500) });
      const text = await resp.text();
      return {
        ok: true,
        url: clean,
        status: resp.status,
        latencyMs: Date.now() - started,
        preview: text.slice(0, 220),
      };
    } catch (err) {
      return {
        ok: false,
        url: clean,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  dispose() {
    if (this.child && !this.child.killed) {
      try {
        this.child.kill('SIGTERM');
      } catch {}
    }
    this.child = null;
  }
}
