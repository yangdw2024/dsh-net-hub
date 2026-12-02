import { getAiGatewaysStatus, setAntigravityLanAccess } from './adapters/ai-gateways.js';
import {
  benchmarkAiEndpoint,
  discoverLocalAiEndpoints,
  probeAiEndpoint,
} from './adapters/ai-lab.js';
import {
  addDirectRuleToClash,
  fixCampusClashConfig,
  getClashVergeStatus,
} from './adapters/clash-verge.js';
import { applyDevProxySync, getDevProxyStatus } from './adapters/dev-proxy-sync.js';
import { inspectHostNetworkFacts, runNetworkDoctor } from './adapters/doctor.js';
import { MihomoLiveClient } from './adapters/mihomo-live.js';
import { killListeningProcess, scanListeningPorts } from './adapters/port-radar.js';
import { getTailscaleStatus } from './adapters/tailscale.js';
import { getV2rayNStatus } from './adapters/v2rayn.js';
import { runXRayProbe } from './adapters/xray.js';
import { LineRegistry } from './lines/index.js';
import { redactDeep } from './redact.js';
import { SettingsStore, getUniversalDefaults } from './settings.js';

export function defaultNetHubConfig() {
  return getUniversalDefaults();
}

export class NetHubService {
  constructor(getConfigFn, settingsPath) {
    this._getHostOverrides = getConfigFn || (() => ({}));
    this._writeQueue = Promise.resolve();
    this.settings = new SettingsStore(settingsPath);
    this.lines = new LineRegistry(() => this.getConfig());
    this.caddy = this.lines.caddy;
    this.shares = this.lines.builtin;
    this.mihomo = new MihomoLiveClient();
  }

  getConfig() {
    return this.settings.getCached(this._getHostOverrides() || {});
  }

  async loadConfig() {
    return this.settings.load(this._getHostOverrides() || {});
  }

  _serializeWrite(fn) {
    const run = this._writeQueue.then(fn, fn);
    this._writeQueue = run.catch(() => {});
    return run;
  }

  async _getLocalAddresses() {
    const [tailscale, hostFacts] = await Promise.all([
      getTailscaleStatus(),
      inspectHostNetworkFacts([8045, 8787, 7897, 10808]),
    ]);
    const tailscaleIp = tailscale?.self?.ipv4 || null;
    const lanIface = hostFacts.interfaces.find(
      (i) =>
        !/mihomo|meta|tailscale|wsl|loopback|docker|vethernet|utun/i.test(i.alias) &&
        !i.ip.startsWith('198.18.') &&
        !/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(i.ip)
    );
    return {
      tailscale,
      hostFacts,
      tailscaleIp,
      lanIp: lanIface?.ip || null,
    };
  }

  async getSettings() {
    const settings = await this.loadConfig();
    return redactDeep({ ok: true, settingsPath: this.settings.filePath, settings });
  }

  async updateSettings(patch = {}) {
    return this._serializeWrite(async () => {
      const res = await this.settings.update(patch, this._getHostOverrides() || {});
      return redactDeep(res);
    });
  }

  async getLinesStatus() {
    await this.loadConfig();
    const addrs = await this._getLocalAddresses();
    const status = await this.lines.getAllStatus({
      lanIp: addrs.lanIp,
      tailscaleIp: addrs.tailscaleIp,
    });
    return redactDeep({
      ok: true,
      lanIp: addrs.lanIp,
      tailscaleIp: addrs.tailscaleIp,
      lines: status,
    });
  }

  async getOverview() {
    const cfg = await this.loadConfig();
    const [clash, v2rayn, tailscale, gateways, hostFacts, aiLocal, devProxy, mihomoLive] =
      await Promise.all([
        getClashVergeStatus(cfg.clashConfigDir),
        getV2rayNStatus(cfg.v2raynDir),
        getTailscaleStatus(),
        getAiGatewaysStatus({
          loomgatePort: cfg.loomgatePort,
          antigravityPort: cfg.antigravityPort,
        }),
        inspectHostNetworkFacts([cfg.antigravityPort, cfg.loomgatePort, 7897, 10808]),
        discoverLocalAiEndpoints(),
        getDevProxyStatus(),
        this.mihomo.getLiveState(cfg.clashConfigDir, { maxConnections: 15 }),
      ]);

    const tailscaleIp = tailscale?.self?.ipv4 || null;
    const lanIface = hostFacts.interfaces.find(
      (i) =>
        !/mihomo|meta|tailscale|wsl|loopback|docker|vethernet|utun/i.test(i.alias) &&
        !i.ip.startsWith('198.18.') &&
        !/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(i.ip)
    );
    const lanIp = lanIface?.ip || null;
    const physicalDns = hostFacts.physicalDns[0]?.servers?.[0] || null;

    const linesStatus = await this.lines.getAllStatus({ lanIp, tailscaleIp });
    const activeShares = linesStatus.builtin.shares;
    const caddy = linesStatus.caddy;

    const ecosystemAvailable = {
      mihomoLive: Boolean(mihomoLive?.available),
      clashVerge: Boolean(clash?.installed),
      v2rayn: Boolean(v2rayn?.installed),
      tailscale: Boolean(tailscale?.installed),
      caddy: Boolean(caddy?.installed),
      cloudflared: Boolean(linesStatus.cloudflared?.installed),
      loomgate: Boolean(gateways?.loomgate?.installed || gateways?.loomgate?.running),
      antigravity: Boolean(gateways?.antigravity?.installed || gateways?.antigravity?.running),
      ccSwitch: Boolean(gateways?.ccSwitch?.installed),
    };

    return redactDeep({
      ok: true,
      platform: process.platform,
      generatedAt: new Date().toISOString(),
      settings: cfg,
      ecosystemAvailable,
      summary: {
        tailscaleIp,
        tailscaleDns: tailscale?.self?.dnsName || null,
        lanIp,
        physicalDns,
        detectedProxyUrl: devProxy.detectedProxyUrl,
        activeShareCount: activeShares.length,
        activeTunnelCount: linesStatus.cloudflared.activeCount,
        runningLocalAiCount: aiLocal.runningCount,
        recommendedAntigravityUrl: tailscaleIp
          ? `http://${tailscaleIp}:${cfg.antigravityPort}/v1`
          : lanIp
            ? `http://${lanIp}:${cfg.antigravityPort}/v1`
            : `http://127.0.0.1:${cfg.antigravityPort}/v1`,
        recommendedLoomgateUrl: tailscaleIp
          ? `http://${tailscaleIp}:${cfg.loomgatePort}`
          : `http://127.0.0.1:${cfg.loomgatePort}`,
        sshJumpSnippet: linesStatus.ssh.templates.proxyJump,
      },
      devProxy,
      aiLocal,
      lines: linesStatus,
      shares: activeShares,
      mihomoLive,
      clash,
      v2rayn,
      tailscale,
      caddy,
      gateways,
      host: hostFacts,
    });
  }

  // --- Universal Core Operations ---

  async xray(opts = {}) {
    await this.loadConfig();
    const res = await runXRayProbe(opts);
    return redactDeep(res);
  }

  async scanPorts(opts = {}) {
    await this.loadConfig();
    const [scan, addrs] = await Promise.all([
      scanListeningPorts(opts),
      this._getLocalAddresses(),
    ]);
    const linesStatus = await this.lines.getAllStatus({
      lanIp: addrs.lanIp,
      tailscaleIp: addrs.tailscaleIp,
    });
    return redactDeep({
      ...scan,
      lines: linesStatus,
      shares: linesStatus.builtin.shares,
      tunnels: linesStatus.cloudflared.tunnels,
      lanIp: addrs.lanIp,
      tailscaleIp: addrs.tailscaleIp,
    });
  }

  async createShare(opts = {}) {
    await this.loadConfig();
    const addrs = await this._getLocalAddresses();
    const res = await this.lines.builtin.create({
      ...opts,
      lanIp: addrs.lanIp,
      tailscaleIp: addrs.tailscaleIp,
    });
    if (res.ok && res.accessToken) {
      const safe = redactDeep({ ...res, accessToken: undefined });
      safe.accessToken = res.accessToken;
      return safe;
    }
    return redactDeep(res);
  }

  async stopShare(id) {
    // Also stop any Cloudflare tunnel linked to this share
    for (const t of this.lines.cloudflared.tunnels.values()) {
      if (t.linkedShareId === id) {
        await this.lines.cloudflared.stop(t.id);
      }
    }
    const res = await this.lines.builtin.stop(id);
    return redactDeep(res);
  }

  async testShare(id, testPath = '/') {
    const res = await this.lines.builtin.testShare(id, testPath);
    return redactDeep(res);
  }

  async getShareRequestDetail(shareId, reqId) {
    const res = this.lines.builtin.getRequestDetail(shareId, reqId);
    return redactDeep(res);
  }

  async clearShareLogs(shareId) {
    const res = this.lines.builtin.clearLogs(shareId);
    return redactDeep(res);
  }

  async replayShareRequest(shareId, reqId) {
    const res = await this.lines.builtin.replayRequest(shareId, reqId);
    return redactDeep(res);
  }

  async killPortProcess({ pid, processName = '' } = {}) {
    const res = await killListeningProcess({ pid, processName });
    return redactDeep(res);
  }

  async startTunnel(opts = {}) {
    await this.loadConfig();
    let targetPort = opts.targetPort ? Number(opts.targetPort) : 0;
    let linkedShareId = opts.shareId || null;
    let accessToken = null;
    let createdShare = null;

    if (linkedShareId) {
      const existing = this.lines.builtin.shares.get(linkedShareId);
      if (!existing) {
        return { ok: false, error: `Share not found: ${linkedShareId}` };
      }
      targetPort = existing.listenPort;
    } else if (opts.protectWithToken !== false && targetPort > 0) {
      // Security-first: front the local port with BuiltinShareProxy + Bearer token before publishing on trycloudflare.com
      const shareRes = await this.createShare({
        targetPort,
        listenHost: '127.0.0.1',
        listenPort: 0,
        label: opts.label || `Tunnel Guard :${targetPort}`,
        requireToken: true,
      });
      if (!shareRes.ok) return shareRes;
      linkedShareId = shareRes.share.id;
      targetPort = shareRes.share.listenPort;
      accessToken = shareRes.accessToken;
      createdShare = shareRes.share;
    }

    const tunRes = await this.lines.cloudflared.start({
      targetPort,
      label: opts.label,
      linkedShareId,
      timeoutMs: opts.timeoutMs || 15000,
    });

    if (!tunRes.ok && createdShare) {
      await this.lines.builtin.stop(createdShare.id);
      return redactDeep(tunRes);
    }

    const out = redactDeep({ ...tunRes, createdShare });
    if (accessToken) out.accessToken = accessToken;
    return out;
  }

  async stopTunnel(id) {
    const res = await this.lines.cloudflared.stop(id);
    return redactDeep(res);
  }

  async probeAi(opts = {}) {
    const res = await probeAiEndpoint(opts);
    return redactDeep(res);
  }

  async benchmarkAi(opts = {}) {
    const res = await benchmarkAiEndpoint(opts);
    return redactDeep(res);
  }

  async getDevProxy() {
    const res = await getDevProxyStatus();
    return redactDeep(res);
  }

  async syncDevProxy(opts = {}) {
    return this._serializeWrite(async () => {
      const res = await applyDevProxySync(opts);
      return redactDeep(res);
    });
  }

  // --- Ecosystem Operations ---

  async getMihomoLive(opts = {}) {
    const cfg = await this.loadConfig();
    const res = await this.mihomo.getLiveState(cfg.clashConfigDir, opts);
    return redactDeep(res);
  }

  async controlMihomo(opts = {}) {
    const cfg = await this.loadConfig();
    const op = opts.op;
    if (op === 'set_mode') {
      return redactDeep(await this.mihomo.setMode(cfg.clashConfigDir, opts.mode));
    }
    if (op === 'select_proxy') {
      return redactDeep(await this.mihomo.selectProxy(cfg.clashConfigDir, opts.group, opts.node));
    }
    if (op === 'test_delay') {
      return redactDeep(await this.mihomo.testProxyDelay(cfg.clashConfigDir, opts.proxyName, opts.testUrl));
    }
    if (op === 'close_connection') {
      return redactDeep(await this.mihomo.closeConnection(cfg.clashConfigDir, opts.connectionId));
    }
    if (op === 'batch_test') {
      return redactDeep(
        await this.mihomo.batchTestGroup(cfg.clashConfigDir, opts.group, {
          autoSelectFastest: Boolean(opts.autoSelectFastest),
          testUrl: opts.testUrl,
        })
      );
    }
    if (op === 'add_direct_rule') {
      return this._serializeWrite(async () =>
        redactDeep(
          await addDirectRuleToClash({
            clashDir: cfg.clashConfigDir,
            ruleType: opts.ruleType || 'DOMAIN-SUFFIX',
            value: opts.value,
            campusDns: opts.campusDns || null,
            dryRun: Boolean(opts.dryRun),
          })
        )
      );
    }
    return { ok: false, error: `Unsupported mihomo op: ${op}` };
  }

  async diagnose(opts = {}) {
    const cfg = await this.loadConfig();
    const clash = await getClashVergeStatus(cfg.clashConfigDir);
    const report = await runNetworkDoctor({
      intranetHost: opts.campusHost || opts.intranetHost || cfg.intranetProbeHost || '',
      intranetPort: Number(opts.campusPort || opts.intranetPort || cfg.intranetProbePort || 443),
      clashPort: clash.mixedPort || 7897,
      antigravityPort: cfg.antigravityPort,
      loomgatePort: cfg.loomgatePort,
      clashStatus: clash,
    });
    return redactDeep({ ok: true, ...report });
  }

  async fixCampusClash(opts = {}) {
    return this._serializeWrite(async () => {
      const cfg = await this.loadConfig();
      const domains =
        Array.isArray(opts.domains) && opts.domains.length > 0 ? opts.domains : cfg.intranetDomains;
      if (!domains || domains.length === 0) {
        return {
          ok: false,
          error: 'No intranet/campus domains specified. Pass domains (e.g. ["example.edu.cn"]) or set intranetDomains in Settings.',
        };
      }
      let campusDns = opts.campusDns;
      if (!campusDns) {
        const hostFacts = await inspectHostNetworkFacts([cfg.antigravityPort]);
        campusDns = hostFacts.physicalDns[0]?.servers?.[0] || 'system';
      }
      const res = await fixCampusClashConfig({
        clashDir: cfg.clashConfigDir,
        domains,
        campusDns,
        excludeCidrs:
          Array.isArray(opts.excludeCidrs) && opts.excludeCidrs.length > 0
            ? opts.excludeCidrs
            : ['10.0.0.0/8', '100.64.0.0/10'],
        dryRun: Boolean(opts.dryRun),
      });
      return redactDeep(res);
    });
  }

  async setAntigravityLan(opts = {}) {
    return this._serializeWrite(async () => {
      const res = await setAntigravityLanAccess({
        allowLan: Boolean(opts.allowLan),
        dryRun: Boolean(opts.dryRun),
      });
      return redactDeep(res);
    });
  }

  async caddyPreview(opts = {}) {
    await this.loadConfig();
    const res = await this.lines.caddy.preview(opts);
    return redactDeep(res);
  }

  async caddyControl(opts = {}) {
    await this.loadConfig();
    return this._serializeWrite(async () => {
      const res = await this.lines.caddy.control(opts);
      return redactDeep(res);
    });
  }

  async caddyTestRoute(opts = {}) {
    const res = await this.lines.caddy.testRoute(opts);
    return redactDeep(res);
  }

  dispose() {
    this.lines.dispose();
  }
}
