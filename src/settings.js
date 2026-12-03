import os from 'node:os';
import path from 'node:path';
import { getClashVergeConfigDir } from './platform.js';
import { readJsonSafe, writeFileAtomicWithBackup } from './utils.js';

export const DEFAULT_SETTINGS_DIR = path.join(os.homedir(), '.dsh', 'net-hub');
export const DEFAULT_SETTINGS_PATH = path.join(DEFAULT_SETTINGS_DIR, 'settings.json');

export function getUniversalDefaults() {
  return {
    clashConfigDir: getClashVergeConfigDir(),
    v2raynDir: '',
    caddyBinary: '',
    caddyAdminUrl: 'http://127.0.0.1:2019',
    cloudflaredBinary: '',
    loomgatePort: 8787,
    antigravityPort: 8045,
    intranetDomains: [],
    intranetProbeHost: '',
    intranetProbePort: 443,
  };
}

function sanitizeSettingsPatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  const strKeys = [
    'clashConfigDir',
    'v2raynDir',
    'caddyBinary',
    'caddyAdminUrl',
    'cloudflaredBinary',
    'intranetProbeHost',
  ];
  for (const k of strKeys) {
    if (typeof patch[k] === 'string') {
      const val = patch[k].trim();
      if (/[\r\n\0]/.test(val)) {
        throw new Error(`Invalid settings.${k}: control characters are not allowed`);
      }
      out[k] = val;
    }
  }
  const numKeys = ['loomgatePort', 'antigravityPort', 'intranetProbePort'];
  for (const k of numKeys) {
    if (patch[k] !== undefined && patch[k] !== null && patch[k] !== '') {
      const n = Number(patch[k]);
      if (Number.isInteger(n) && n >= 1 && n <= 65535) out[k] = n;
    }
  }
  if (Array.isArray(patch.intranetDomains)) {
    out.intranetDomains = [
      ...new Set(
        patch.intranetDomains
          .map((d) => String(d ?? '').trim().replace(/^\*\./, '').replace(/^\+\./, '').toLowerCase())
          .filter((d) => Boolean(d) && !/[\r\n\0]/.test(d))
      ),
    ];
  } else if (typeof patch.intranetDomains === 'string') {
    out.intranetDomains = [
      ...new Set(
        patch.intranetDomains
          .split(/[\s,;]+/)
          .map((d) => d.trim().replace(/^\*\./, '').replace(/^\+\./, '').toLowerCase())
          .filter((d) => Boolean(d) && !/[\r\n\0]/.test(d))
      ),
    ];
  }
  return out;
}

export class SettingsStore {
  constructor(filePath = DEFAULT_SETTINGS_PATH) {
    this.filePath = filePath;
    this._cache = null;
  }

  async load(overrides = {}) {
    const disk = (await readJsonSafe(this.filePath)) || {};
    const merged = {
      ...getUniversalDefaults(),
      ...sanitizeSettingsPatch(overrides),
      ...sanitizeSettingsPatch(disk),
    };
    this._cache = merged;
    return merged;
  }

  getCached(overrides = {}) {
    return {
      ...getUniversalDefaults(),
      ...sanitizeSettingsPatch(overrides),
      ...(this._cache || {}),
    };
  }

  async update(patch, overrides = {}) {
    const current = await this.load(overrides);
    const cleanPatch = sanitizeSettingsPatch(patch);
    const next = { ...current, ...cleanPatch };
    const { backupPath } = await writeFileAtomicWithBackup(
      this.filePath,
      `${JSON.stringify(next, null, 2)}\n`
    );
    this._cache = next;
    return { ok: true, settingsPath: this.filePath, backupPath, settings: next };
  }
}
