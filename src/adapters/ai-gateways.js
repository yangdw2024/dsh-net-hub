import os from 'node:os';
import path from 'node:path';
import { probeTcp, readJsonSafe, writeFileAtomicWithBackup } from '../utils.js';

export async function getAiGatewaysStatus({ loomgatePort = 8787, antigravityPort = 8045 } = {}) {
  const home = os.homedir();
  const agConfigPath = path.join(home, '.antigravity_tools', 'gui_config.json');
  const ccSettingsPath = path.join(home, '.cc-switch', 'settings.json');

  const [agJson, ccJson, loomProbe, agProbe] = await Promise.all([
    readJsonSafe(agConfigPath),
    readJsonSafe(ccSettingsPath),
    probeTcp('127.0.0.1', loomgatePort, 900),
    probeTcp('127.0.0.1', antigravityPort, 900),
  ]);

  let loomHealth = null;
  if (loomProbe.ok) {
    try {
      const resp = await fetch(`http://127.0.0.1:${loomgatePort}/health`, {
        signal: AbortSignal.timeout(1200),
      });
      loomHealth = { status: resp.status, ok: resp.ok };
    } catch {
      loomHealth = { status: null, ok: false };
    }
  }

  // Strictly allowlisted non-secret fields from Antigravity gui_config.json
  const agProxy = agJson?.proxy ?? null;
  const antigravity = {
    installed: agJson !== null,
    configPath: agJson ? agConfigPath : null,
    running: agProbe.ok,
    port: Number(agProxy?.port ?? antigravityPort),
    allowLanAccess: Boolean(agProxy?.allow_lan_access),
    autoStart: Boolean(agProxy?.auto_start),
    requestTimeout: agProxy?.request_timeout ?? null,
    enableLogging: Boolean(agProxy?.enable_logging),
  };

  // Strictly allowlisted non-secret fields from CC Switch settings.json
  const ccSwitch = {
    installed: ccJson !== null,
    configPath: ccJson ? ccSettingsPath : null,
    enableLocalProxy: Boolean(ccJson?.enableLocalProxy),
    enableFailoverToggle: Boolean(ccJson?.enableFailoverToggle),
    currentProviderCodex: ccJson?.currentProviderCodex ?? null,
    language: ccJson?.language ?? null,
  };

  const loomgate = {
    installed: loomProbe.ok,
    running: loomProbe.ok,
    port: loomgatePort,
    health: loomHealth,
    baseUrlLocal: `http://127.0.0.1:${loomgatePort}`,
  };

  return {
    loomgate,
    antigravity,
    ccSwitch,
  };
}

export async function setAntigravityLanAccess({ allowLan, dryRun = false } = {}) {
  const agConfigPath = path.join(os.homedir(), '.antigravity_tools', 'gui_config.json');
  const agJson = await readJsonSafe(agConfigPath);
  if (!agJson || typeof agJson !== 'object') {
    return { ok: false, error: `Antigravity config not found or unreadable: ${agConfigPath}` };
  }
  if (!agJson.proxy || typeof agJson.proxy !== 'object') {
    return { ok: false, error: 'gui_config.json has no proxy object' };
  }

  const prev = Boolean(agJson.proxy.allow_lan_access);
  const next = Boolean(allowLan);
  const port = Number(agJson.proxy.port ?? 8045);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      configPath: agConfigPath,
      port,
      previousAllowLan: prev,
      nextAllowLan: next,
      changed: prev !== next,
      note: 'Dry-run preview only; gui_config.json untouched.',
    };
  }

  if (prev === next) {
    return {
      ok: true,
      dryRun: false,
      configPath: agConfigPath,
      port,
      previousAllowLan: prev,
      nextAllowLan: next,
      changed: false,
      note: `allow_lan_access is already ${next}.`,
    };
  }

  agJson.proxy.allow_lan_access = next;
  const serialized = `${JSON.stringify(agJson, null, 2)}\n`;
  const { backupPath } = await writeFileAtomicWithBackup(agConfigPath, serialized);

  return {
    ok: true,
    dryRun: false,
    configPath: agConfigPath,
    port,
    previousAllowLan: prev,
    nextAllowLan: next,
    changed: true,
    backupPath,
    note: 'Updated gui_config.json safely (backup created; secrets untouched). Restart Antigravity Tools or toggle its proxy switch to rebind the listening socket.',
  };
}
