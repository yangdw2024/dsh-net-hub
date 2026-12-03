import os from 'node:os';
import path from 'node:path';
import {
  getNpmExecutable,
  getPnpmExecutable,
  getSystemProxyInfo,
} from '../platform.js';
import { readTextSafe, runExecFile, validateProxyUrl, writeFileAtomicWithBackup } from '../utils.js';
import { detectActiveLocalProxy } from './xray.js';

function getPipConfigPath() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'pip', 'pip.ini');
  }
  return path.join(os.homedir(), '.config', 'pip', 'pip.conf');
}

async function getGitProxy() {
  const [httpRes, httpsRes] = await Promise.all([
    runExecFile('git', ['config', '--global', '--get', 'http.proxy'], { timeout: 2500 }),
    runExecFile('git', ['config', '--global', '--get', 'https.proxy'], { timeout: 2500 }),
  ]);
  const installed = !(httpRes.stderr || '').includes('ENOENT');
  return {
    tool: 'git',
    installed,
    httpProxy: httpRes.ok ? httpRes.stdout.trim() || null : null,
    httpsProxy: httpsRes.ok ? httpsRes.stdout.trim() || null : null,
  };
}

async function getPkgMgrProxy(toolName, exe) {
  const [httpRes, httpsRes] = await Promise.all([
    runExecFile(exe, ['config', 'get', 'proxy'], { timeout: 3500 }),
    runExecFile(exe, ['config', 'get', 'https-proxy'], { timeout: 3500 }),
  ]);
  const clean = (s) => {
    const t = String(s || '').trim();
    return !t || t === 'null' || t === 'undefined' ? null : t;
  };
  return {
    tool: toolName,
    installed: httpRes.ok || httpsRes.ok,
    httpProxy: httpRes.ok ? clean(httpRes.stdout) : null,
    httpsProxy: httpsRes.ok ? clean(httpsRes.stdout) : null,
  };
}

async function getPipProxy() {
  const pipPath = getPipConfigPath();
  const content = await readTextSafe(pipPath);
  const proxyMatch = content?.match(/^\s*proxy\s*=\s*(\S+)/m)?.[1] || null;
  return {
    tool: 'pip',
    installed: true,
    configPath: pipPath,
    httpProxy: proxyMatch,
    httpsProxy: proxyMatch,
  };
}

async function updatePipProxy({ mode, proxyUrl }) {
  if (mode !== 'clear') {
    proxyUrl = validateProxyUrl(proxyUrl);
  }
  const pipPath = getPipConfigPath();
  const current = (await readTextSafe(pipPath)) || '';
  let next;
  if (mode === 'clear') {
    next = current
      .split(/\r?\n/)
      .filter((line) => !/^\s*proxy\s*=/i.test(line))
      .join('\n')
      .trimEnd();
    next = next ? `${next}\n` : '';
  } else if (/^\s*proxy\s*=/im.test(current)) {
    next = current.replace(/^\s*proxy\s*=\s*.*$/im, `proxy = ${proxyUrl}`);
  } else if (/^\s*\[global\]\s*$/im.test(current)) {
    next = current.replace(/^(\s*\[global\]\s*)$/im, `$1\nproxy = ${proxyUrl}`);
  } else {
    next = `[global]\nproxy = ${proxyUrl}\n${current ? `\n${current}` : ''}`;
  }
  const { backupPath } = await writeFileAtomicWithBackup(pipPath, next);
  return { tool: 'pip', command: `write ${pipPath}`, ok: true, backupPath, stderr: null };
}

async function getEnvProxy() {
  return {
    tool: 'env',
    installed: true,
    httpProxy: process.env.HTTP_PROXY || process.env.http_proxy || null,
    httpsProxy: process.env.HTTPS_PROXY || process.env.https_proxy || null,
    noProxy: process.env.NO_PROXY || process.env.no_proxy || null,
  };
}

export async function getDevProxyStatus() {
  const [detected, git, npm, pnpm, pip, env, sysProxy] = await Promise.all([
    detectActiveLocalProxy(),
    getGitProxy(),
    getPkgMgrProxy('npm', getNpmExecutable()),
    getPkgMgrProxy('pnpm', getPnpmExecutable()),
    getPipProxy(),
    getEnvProxy(),
    getSystemProxyInfo(),
  ]);

  const activeProxyUrl = detected.primary ? `http://${detected.primary.host}:${detected.primary.port}` : null;

  return {
    ok: true,
    platform: process.platform,
    detectedProxyUrl: activeProxyUrl,
    detectedPorts: detected.all,
    tools: { git, npm, pnpm, pip, env, system: sysProxy },
    shellSnippets: activeProxyUrl
      ? {
          powershell: `$env:HTTP_PROXY="${activeProxyUrl}"; $env:HTTPS_PROXY="${activeProxyUrl}"; $env:NO_PROXY="localhost,127.0.0.1,10.0.0.0/8,100.64.0.0/10"`,
          bash: `export HTTP_PROXY="${activeProxyUrl}" HTTPS_PROXY="${activeProxyUrl}" NO_PROXY="localhost,127.0.0.1,10.0.0.0/8,100.64.0.0/10"`,
          fish: `set -gx HTTP_PROXY "${activeProxyUrl}"; set -gx HTTPS_PROXY "${activeProxyUrl}"; set -gx NO_PROXY "localhost,127.0.0.1,10.0.0.0/8,100.64.0.0/10"`,
        }
      : null,
  };
}

export async function applyDevProxySync({
  mode = 'sync',
  proxyUrl = '',
  targets = ['git', 'npm'],
  dryRun = false,
} = {}) {
  const targetSet = new Set(Array.isArray(targets) && targets.length ? targets : ['git', 'npm']);
  let resolvedUrl = String(proxyUrl || '').trim();
  if (mode === 'sync') {
    if (!resolvedUrl) {
      const det = await detectActiveLocalProxy();
      if (!det.primary) {
        return { ok: false, error: 'No active local proxy detected; please specify proxyUrl explicitly.' };
      }
      resolvedUrl = `http://${det.primary.host}:${det.primary.port}`;
    } else {
      try {
        resolvedUrl = validateProxyUrl(resolvedUrl);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  const npmExe = getNpmExecutable();
  const pnpmExe = getPnpmExecutable();
  const actions = [];

  if (targetSet.has('git')) {
    if (mode === 'clear') {
      actions.push({ tool: 'git', cmd: 'git', args: ['config', '--global', '--unset-all', 'http.proxy'] });
      actions.push({ tool: 'git', cmd: 'git', args: ['config', '--global', '--unset-all', 'https.proxy'] });
    } else {
      actions.push({ tool: 'git', cmd: 'git', args: ['config', '--global', 'http.proxy', resolvedUrl] });
      actions.push({ tool: 'git', cmd: 'git', args: ['config', '--global', 'https.proxy', resolvedUrl] });
    }
  }
  if (targetSet.has('npm')) {
    if (mode === 'clear') {
      actions.push({ tool: 'npm', cmd: npmExe, args: ['config', 'delete', 'proxy'] });
      actions.push({ tool: 'npm', cmd: npmExe, args: ['config', 'delete', 'https-proxy'] });
    } else {
      actions.push({ tool: 'npm', cmd: npmExe, args: ['config', 'set', 'proxy', resolvedUrl] });
      actions.push({ tool: 'npm', cmd: npmExe, args: ['config', 'set', 'https-proxy', resolvedUrl] });
    }
  }
  if (targetSet.has('pnpm')) {
    if (mode === 'clear') {
      actions.push({ tool: 'pnpm', cmd: pnpmExe, args: ['config', 'delete', 'proxy'] });
      actions.push({ tool: 'pnpm', cmd: pnpmExe, args: ['config', 'delete', 'https-proxy'] });
    } else {
      actions.push({ tool: 'pnpm', cmd: pnpmExe, args: ['config', 'set', 'proxy', resolvedUrl] });
      actions.push({ tool: 'pnpm', cmd: pnpmExe, args: ['config', 'set', 'https-proxy', resolvedUrl] });
    }
  }

  if (dryRun) {
    const planned = actions.map((a) => `${a.cmd} ${a.args.join(' ')}`);
    if (targetSet.has('pip')) planned.push(`${mode} proxy in ${getPipConfigPath()}`);
    return { ok: true, dryRun: true, mode, proxyUrl: resolvedUrl || null, planned };
  }

  const results = [];
  for (const act of actions) {
    const r = await runExecFile(act.cmd, act.args, { timeout: 5000 });
    const ok = r.ok || (mode === 'clear' && act.tool === 'git' && r.code === 5);
    results.push({
      tool: act.tool,
      command: `${act.cmd} ${act.args.join(' ')}`,
      ok,
      stderr: ok ? null : r.stderr.trim(),
    });
  }
  if (targetSet.has('pip')) {
    results.push(await updatePipProxy({ mode, proxyUrl: resolvedUrl }));
  }

  return {
    ok: results.every((r) => r.ok),
    dryRun: false,
    mode,
    proxyUrl: resolvedUrl || null,
    results,
  };
}
