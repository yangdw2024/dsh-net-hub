import path from 'node:path';
import { fileExists, probeTcp, readJsonSafe } from '../utils.js';

const SYS_PROXY_LABELS = {
  0: 'Clear (Off)',
  1: 'Force Set System Proxy',
  2: 'Unchanged',
  3: 'PAC Mode',
};

async function detectV2rayNDir(configuredDir) {
  const candidates = [];
  if (configuredDir) candidates.push(configuredDir);
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\v2rayN-windows-64',
      'D:\\v2rayN-windows-64',
      'E:\\v2rayN-windows-64'
    );
  }
  for (const dir of candidates) {
    if (await fileExists(path.join(dir, 'v2rayN.exe'))) return dir;
  }
  return configuredDir || null;
}

export async function getV2rayNStatus(configuredDir) {
  const v2raynDir = await detectV2rayNDir(configuredDir);
  if (!v2raynDir || !(await fileExists(v2raynDir))) {
    return { installed: false, dir: v2raynDir || '' };
  }

  const exePath = path.join(v2raynDir, 'v2rayN.exe');
  const guiConfigPath = path.join(v2raynDir, 'guiConfigs', 'guiNConfig.json');
  const compiledConfigPath = path.join(v2raynDir, 'guiConfigs', 'config.json');

  const corePaths = {
    xray: path.join(v2raynDir, 'bin', 'xray', 'xray.exe'),
    singBox: path.join(v2raynDir, 'bin', 'sing_box', 'sing-box.exe'),
    mihomo: path.join(v2raynDir, 'bin', 'mihomo', 'mihomo.exe'),
    wintun: path.join(v2raynDir, 'bin', 'xray', 'wintun.dll'),
    enableLoopback: path.join(v2raynDir, 'bin', 'EnableLoopback.exe'),
  };

  const [hasExe, guiCfg, hasCompiled, hasXray, hasSingBox, hasMihomo, hasWintun, hasLoopback] =
    await Promise.all([
      fileExists(exePath),
      readJsonSafe(guiConfigPath),
      fileExists(compiledConfigPath),
      fileExists(corePaths.xray),
      fileExists(corePaths.singBox),
      fileExists(corePaths.mihomo),
      fileExists(corePaths.wintun),
      fileExists(corePaths.enableLoopback),
    ]);

  if (!hasExe) return { installed: false, dir: v2raynDir };

  const inbounds = Array.isArray(guiCfg?.Inbound)
    ? guiCfg.Inbound.map((item) => ({
        localPort: Number(item?.LocalPort ?? 10808),
        protocol: String(item?.Protocol ?? 'socks'),
        udpEnabled: Boolean(item?.UdpEnabled),
        sniffingEnabled: Boolean(item?.SniffingEnabled),
        allowLan: Boolean(item?.AllowLANConn),
      }))
    : [];

  const primaryPort = inbounds[0]?.localPort || 10808;
  const portProbe = await probeTcp('127.0.0.1', primaryPort, 800);
  const sysProxyType = Number(guiCfg?.SystemProxyItem?.sysProxyType ?? 0);

  return {
    installed: true,
    dir: v2raynDir,
    running: portProbe.ok,
    primaryPort,
    inbounds,
    tun: {
      enabled: Boolean(guiCfg?.TunModeItem?.enableTun),
      stack: guiCfg?.TunModeItem?.stack ?? null,
      mtu: guiCfg?.TunModeItem?.mtu ?? null,
    },
    systemProxy: {
      type: sysProxyType,
      label: SYS_PROXY_LABELS[sysProxyType] || `Type ${sysProxyType}`,
    },
    cores: {
      xray: hasXray,
      singBox: hasSingBox,
      mihomo: hasMihomo,
      wintun: hasWintun,
      enableLoopback: hasLoopback,
    },
    configPaths: {
      guiConfig: guiConfigPath,
      compiledCoreConfig: hasCompiled ? compiledConfigPath : null,
    },
  };
}
