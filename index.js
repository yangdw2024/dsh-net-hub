import { NetHubService } from './src/service.js';
import { isLoopbackRequest, readRequestJsonBody, writeJsonResponse } from './src/utils.js';

export const name = 'dsh-net-hub';
export const inject = ['webServer'];

function readOption(field) {
  if (field === undefined || field === null) return undefined;
  if (typeof field === 'object' && typeof field.get === 'function') {
    return field.get();
  }
  return field;
}

function resolveHostOverrides(config) {
  if (!config || typeof config !== 'object') return {};
  const out = {};
  for (const key of [
    'clashConfigDir',
    'v2raynDir',
    'caddyBinary',
    'caddyAdminUrl',
    'cloudflaredBinary',
    'loomgatePort',
    'antigravityPort',
    'intranetDomains',
    'intranetProbeHost',
    'intranetProbePort',
  ]) {
    const val = readOption(config[key]);
    if (val !== undefined) out[key] = val;
  }
  return out;
}

function isRequestAllowed(ctx, req) {
  if (isLoopbackRequest(req)) return true;
  try {
    const pairing = typeof ctx.get === 'function' ? ctx.get('remoteWebUiPairing', false) : undefined;
    if (pairing && typeof pairing.isPairedDevice === 'function') {
      return pairing.isPairedDevice(req) === true;
    }
  } catch {
    // ignore missing optional service
  }
  return false;
}

export function createNetHubRoutes(ctx, service) {
  const wrap = (method, fn) => async (req, res) => {
    if (!isRequestAllowed(ctx, req)) {
      writeJsonResponse(res, 403, { ok: false, error: 'forbidden: loopback-only' });
      return;
    }
    if (method !== 'ANY' && req.method !== method) {
      writeJsonResponse(res, 405, { ok: false, error: `method not allowed; expected ${method}` });
      return;
    }
    try {
      const body = req.method === 'POST' ? await readRequestJsonBody(req) : {};
      const query = Object.fromEntries(new URL(req.url || '/', 'http://127.0.0.1').searchParams.entries());
      const data = await fn(body, query, req.method);
      writeJsonResponse(res, 200, data);
    } catch (err) {
      const code = String(err?.message || '').includes('exceeds limit') ? 413 : 400;
      writeJsonResponse(res, code, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return [
    // Settings & Overview
    { kind: 'exact', path: '/api/dsh-net-hub/overview', handler: wrap('GET', () => service.getOverview()) },
    {
      kind: 'exact',
      path: '/api/dsh-net-hub/settings',
      handler: wrap('ANY', (b, _q, m) => (m === 'POST' ? service.updateSettings(b) : service.getSettings())),
    },

    // Core universal routes (zero external dependencies)
    { kind: 'exact', path: '/api/dsh-net-hub/xray', handler: wrap('POST', (b) => service.xray(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/ports', handler: wrap('GET', (_b, q) => service.scanPorts({ includeSystem: q.all === 'true' })) },
    { kind: 'exact', path: '/api/dsh-net-hub/ports/kill', handler: wrap('POST', (b) => service.killPortProcess({ pid: b.pid, processName: b.processName })) },
    { kind: 'exact', path: '/api/dsh-net-hub/lines', handler: wrap('GET', () => service.getLinesStatus()) },
    { kind: 'exact', path: '/api/dsh-net-hub/share/create', handler: wrap('POST', (b) => service.createShare(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/share/stop', handler: wrap('POST', (b) => service.stopShare(b.id)) },
    { kind: 'exact', path: '/api/dsh-net-hub/share/test', handler: wrap('POST', (b) => service.testShare(b.id, b.path || '/')) },
    { kind: 'exact', path: '/api/dsh-net-hub/share/inspect', handler: wrap('GET', (_b, q) => service.getShareRequestDetail(q.shareId, q.reqId)) },
    { kind: 'exact', path: '/api/dsh-net-hub/share/clear-logs', handler: wrap('POST', (b) => service.clearShareLogs(b.id)) },
    { kind: 'exact', path: '/api/dsh-net-hub/share/replay', handler: wrap('POST', (b) => service.replayShareRequest(b.shareId, b.reqId)) },
    { kind: 'exact', path: '/api/dsh-net-hub/tunnel/start', handler: wrap('POST', (b) => service.startTunnel(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/tunnel/stop', handler: wrap('POST', (b) => service.stopTunnel(b.id)) },
    { kind: 'exact', path: '/api/dsh-net-hub/ai/probe', handler: wrap('POST', (b) => service.probeAi(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/ai/benchmark', handler: wrap('POST', (b) => service.benchmarkAi(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/dev-proxy/sync', handler: wrap('POST', (b) => service.syncDevProxy(b)) },

    // Ecosystem routes (auto-unlocked when installed)
    { kind: 'exact', path: '/api/dsh-net-hub/mihomo/live', handler: wrap('GET', (_b, q) => service.getMihomoLive({ connectionFilter: q.q || '' })) },
    { kind: 'exact', path: '/api/dsh-net-hub/mihomo/control', handler: wrap('POST', (b) => service.controlMihomo(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/diagnose', handler: wrap('POST', (b) => service.diagnose(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/clash/fix-campus', handler: wrap('POST', (b) => service.fixCampusClash(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/antigravity/lan', handler: wrap('POST', (b) => service.setAntigravityLan(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/caddy/preview', handler: wrap('POST', (b) => service.caddyPreview(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/caddy/control', handler: wrap('POST', (b) => service.caddyControl(b)) },
    { kind: 'exact', path: '/api/dsh-net-hub/caddy/test-route', handler: wrap('POST', (b) => service.caddyTestRoute(b)) },
  ];
}

const MUTATING_NET_HUB_ACTIONS = new Set([
  'settings_update',
  'kill_port',
  'share_create',
  'share_stop',
  'share_replay',
  'tunnel_start',
  'tunnel_stop',
  'dev_proxy_sync',
  'mihomo_control',
  'fix_campus_clash',
  'set_antigravity_lan',
  'caddy_control',
]);

async function requireNetHubApproval(ctx, exec, action, args) {
  if (!MUTATING_NET_HUB_ACTIONS.has(action)) return null;

  // Preview-only dry-run calls on non-exposing config tools do not mutate state
  if (
    args?.dryRun === true &&
    (action === 'dev_proxy_sync' ||
      action === 'mihomo_control' ||
      action === 'fix_campus_clash' ||
      action === 'set_antigravity_lan')
  ) {
    return null;
  }

  let approval;
  try {
    approval = typeof ctx?.get === 'function' ? ctx.get('approval') : undefined;
  } catch {
    approval = undefined;
  }

  if (!approval || typeof approval.request !== 'function' || !exec?.agent) {
    return {
      ok: false,
      error: `Action '${action}' requires user approval via ctx.approval (unavailable in this context). Use the Net Hub Web UI instead.`,
    };
  }

  let sandboxNote = '';
  try {
    const sandboxPolicy = typeof ctx?.get === 'function' ? ctx.get('sandboxPolicy') : undefined;
    const resolved = sandboxPolicy?.resolve?.({ session: exec.agent.session });
    if (resolved?.mode === 'read-only') {
      sandboxNote = ' [session sandbox is read-only]';
    }
  } catch {
    // ignore optional sandboxPolicy lookup failure
  }

  const outcome = await approval.request({
    agent: exec.agent,
    toolName: 'net_hub',
    callId: exec.callId,
    reason: `Net Hub mutating/network action '${action}'${sandboxNote}`,
    signal: exec.signal,
  });

  if (outcome !== 'allowed-once') {
    return {
      ok: false,
      error: `Action '${action}' denied by user approval (outcome: ${String(outcome)}).`,
    };
  }
  return null;
}

export function createNetHubTool(ctx, service) {
  return {
    name: 'net_hub',
    description:
      'Cross-platform network X-Ray, port radar, multi-line local port sharing (built-in L7 reverse proxy, Cloudflare Quick Tunnel, Caddy v2, SSH), AI endpoint probe & streaming TTFT benchmark, dev-tool proxy sync (Git/npm/pnpm/pip), plus auto-discovered Mihomo/Clash live cockpit and read-only Tailscale status. Outputs are secret-redacted; writes create .bak backups; mutating/exposure actions require user approval.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'overview',
            'settings_get',
            'settings_update',
            'xray',
            'ports',
            'kill_port',
            'share_create',
            'share_stop',
            'share_test',
            'share_inspect',
            'share_replay',
            'tunnel_start',
            'tunnel_stop',
            'ai_probe',
            'ai_benchmark',
            'dev_proxy_sync',
            'mihomo_live',
            'mihomo_control',
            'diagnose',
            'fix_campus_clash',
            'set_antigravity_lan',
            'caddy_preview',
            'caddy_control',
            'caddy_test_route',
          ],
          description: 'Action to execute on Net Hub.',
        },
        settings: {
          type: 'object',
          additionalProperties: false,
          properties: {
            clashConfigDir: { type: 'string' },
            v2raynDir: { type: 'string' },
            caddyBinary: { type: 'string' },
            caddyAdminUrl: { type: 'string' },
            cloudflaredBinary: { type: 'string' },
            loomgatePort: { type: 'integer' },
            antigravityPort: { type: 'integer' },
            intranetDomains: { type: 'array', items: { type: 'string' } },
            intranetProbeHost: { type: 'string' },
            intranetProbePort: { type: 'integer' },
          },
          description: 'Settings patch for settings_update.',
        },
        target: { type: 'string', description: 'URL or host:port for xray.' },
        proxyPort: { type: 'integer', description: 'Optional local proxy port override for xray.' },
        includeSystem: { type: 'boolean', description: 'Include OS system ports in ports scan.' },
        pid: { type: 'integer', description: 'Process ID for kill_port.' },
        processName: { type: 'string', description: 'Process name for kill_port safety check.' },
        reqId: { type: 'string', description: 'Captured request ID for share_inspect or share_replay.' },
        autoSelectFastest: { type: 'boolean', description: 'For mihomo batch_test: automatically switch group to fastest node.' },
        targetPort: { type: 'integer', description: 'Local target port for share_create or tunnel_start.' },
        listenPort: { type: 'integer', description: 'Optional listen port (0 = auto) for share_create.' },
        listenHost: { type: 'string', description: 'Listen bind host for share_create (default "127.0.0.1"; set "0.0.0.0" only when LAN exposure is explicitly intended).' },
        label: { type: 'string', description: 'Display label for share_create or tunnel_start.' },
        requireToken: { type: 'boolean', description: 'Protect share proxy with Bearer token (default true).' },
        shareId: { type: 'string', description: 'Share id for share_stop, share_test, or tunnel_start.' },
        tunnelId: { type: 'string', description: 'Tunnel id for tunnel_stop.' },
        protectWithToken: { type: 'boolean', description: 'Front public tunnel with token-protected built-in proxy (default true).' },
        testPath: { type: 'string', description: 'HTTP path for share_test (default "/").' },
        baseUrl: { type: 'string', description: 'OpenAI/Anthropic compatible base URL for ai_probe or ai_benchmark.' },
        model: { type: 'string', description: 'Model id for ai_benchmark.' },
        apiKey: { type: 'string', description: 'Optional ephemeral API key (never persisted).' },
        syncMode: { type: 'string', enum: ['sync', 'clear'], description: 'Mode for dev_proxy_sync.' },
        proxyUrl: { type: 'string', description: 'Explicit proxy URL for dev_proxy_sync.' },
        targets: { type: 'array', items: { type: 'string' }, description: 'Tools for dev_proxy_sync (git, npm, pnpm, pip).' },
        connectionFilter: { type: 'string', description: 'Filter substring for mihomo_live connections.' },
        mihomoOp: {
          type: 'string',
          enum: ['set_mode', 'select_proxy', 'test_delay', 'batch_test', 'close_connection', 'add_direct_rule'],
          description: 'Operation for mihomo_control.',
        },
        mode: { type: 'string', enum: ['rule', 'global', 'direct'] },
        group: { type: 'string' },
        node: { type: 'string' },
        proxyName: { type: 'string' },
        connectionId: { type: 'string' },
        ruleType: { type: 'string', enum: ['DOMAIN-SUFFIX', 'DOMAIN', 'PROCESS-NAME', 'IP-CIDR'] },
        value: { type: 'string' },
        dryRun: { type: 'boolean' },
        domains: { type: 'array', items: { type: 'string' } },
        campusDns: { type: 'string' },
        campusHost: { type: 'string' },
        campusPort: { type: 'integer' },
        allowLan: { type: 'boolean' },
        listenAddr: { type: 'string' },
        routes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['prefix', 'upstream'],
            properties: {
              prefix: { type: 'string' },
              upstream: { type: 'string' },
              stripPrefix: { type: 'boolean' },
              label: { type: 'string' },
            },
          },
        },
        caddyAction: { type: 'string', enum: ['start', 'reload', 'stop'] },
        caddyfile: { type: 'string' },
        routeUrl: { type: 'string', description: 'Full local URL for caddy_test_route.' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      const action = args?.action;

      // Hard-blocked Agent escapes: arbitrary binary paths, raw Caddyfile, and unauthenticated public tunnels
      if (
        action === 'settings_update' &&
        args?.settings &&
        ('caddyBinary' in args.settings || 'cloudflaredBinary' in args.settings)
      ) {
        return JSON.stringify({
          ok: false,
          error: 'Modifying caddyBinary or cloudflaredBinary via Agent is disabled; configure binary paths in the Net Hub Web UI.',
        });
      }
      if (action === 'caddy_control' && args?.caddyfile) {
        return JSON.stringify({
          ok: false,
          error: 'Passing raw caddyfile via Agent is disabled; use structured routes or edit Caddyfile in the Net Hub Web UI.',
        });
      }
      if (action === 'share_create' && args?.requireToken === false) {
        return JSON.stringify({
          ok: false,
          error: 'Disabling token protection (requireToken=false) via Agent is disabled; configure this in the Net Hub Web UI.',
        });
      }
      if (action === 'tunnel_start' && args?.protectWithToken === false) {
        return JSON.stringify({
          ok: false,
          error: 'Disabling token protection (protectWithToken=false) on public tunnels via Agent is disabled.',
        });
      }

      const approvalDenial = await requireNetHubApproval(ctx, exec, action, args);
      if (approvalDenial) {
        return JSON.stringify(approvalDenial, null, 2);
      }

      let result;
      switch (action) {
        case 'overview':
          result = await service.getOverview();
          break;
        case 'settings_get':
          result = await service.getSettings();
          break;
        case 'settings_update':
          result = await service.updateSettings(args.settings || {});
          break;
        case 'xray':
          result = await service.xray({ target: args.target, proxyPort: args.proxyPort });
          break;
        case 'ports':
          result = await service.scanPorts({ includeSystem: args.includeSystem });
          break;
        case 'kill_port':
          result = await service.killPortProcess({ pid: args.pid, processName: args.processName });
          break;
        case 'share_create':
          result = await service.createShare({
            targetPort: args.targetPort,
            listenPort: args.listenPort,
            listenHost: args.listenHost,
            label: args.label,
            requireToken: args.requireToken,
          });
          break;
        case 'share_stop':
          result = await service.stopShare(args.shareId);
          break;
        case 'share_test':
          result = await service.testShare(args.shareId, args.testPath || '/');
          break;
        case 'share_inspect':
          result = await service.getShareRequestDetail(args.shareId, args.reqId);
          break;
        case 'share_replay':
          result = await service.replayShareRequest(args.shareId, args.reqId);
          break;
        case 'tunnel_start':
          result = await service.startTunnel({
            targetPort: args.targetPort,
            shareId: args.shareId,
            label: args.label,
            protectWithToken: args.protectWithToken,
          });
          break;
        case 'tunnel_stop':
          result = await service.stopTunnel(args.tunnelId);
          break;
        case 'ai_probe':
          result = await service.probeAi({ baseUrl: args.baseUrl, apiKey: args.apiKey });
          break;
        case 'ai_benchmark':
          result = await service.benchmarkAi({
            baseUrl: args.baseUrl,
            model: args.model,
            apiKey: args.apiKey,
          });
          break;
        case 'dev_proxy_sync':
          result = await service.syncDevProxy({
            mode: args.syncMode || 'sync',
            proxyUrl: args.proxyUrl,
            targets: args.targets,
            dryRun: args.dryRun,
          });
          break;
        case 'mihomo_live':
          result = await service.getMihomoLive({ connectionFilter: args.connectionFilter || '' });
          break;
        case 'mihomo_control':
          result = await service.controlMihomo({
            op: args.mihomoOp,
            mode: args.mode,
            group: args.group,
            node: args.node,
            proxyName: args.proxyName,
            connectionId: args.connectionId,
            autoSelectFastest: args.autoSelectFastest,
            ruleType: args.ruleType,
            value: args.value,
            campusDns: args.campusDns,
            dryRun: args.dryRun,
          });
          break;
        case 'diagnose':
          result = await service.diagnose({ campusHost: args.campusHost, campusPort: args.campusPort });
          break;
        case 'fix_campus_clash':
          result = await service.fixCampusClash({
            domains: args.domains,
            campusDns: args.campusDns,
            dryRun: args.dryRun,
          });
          break;
        case 'set_antigravity_lan':
          result = await service.setAntigravityLan({ allowLan: args.allowLan, dryRun: args.dryRun });
          break;
        case 'caddy_preview':
          result = await service.caddyPreview({
            listenAddr: args.listenAddr,
            routes: args.routes,
            rawCaddyfile: args.caddyfile,
          });
          break;
        case 'caddy_control':
          result = await service.caddyControl({ action: args.caddyAction, caddyfile: args.caddyfile });
          break;
        case 'caddy_test_route':
          result = await service.caddyTestRoute({ url: args.routeUrl });
          break;
        default:
          result = { ok: false, error: `Unknown action: ${args?.action}` };
      }
      return JSON.stringify(result, null, 2);
    },
  };
}

const MOUNTED = Symbol.for('dsh-net-hub.mounted');
const WAITERS = Symbol.for('dsh-net-hub.waiters');

function mountPlugin(ctx, config) {
  if (globalThis[MOUNTED]) {
    const queue = (globalThis[WAITERS] ??= []);
    let alive = true;
    const entry = {
      run: () => {
        if (alive) mountPlugin(ctx, config);
      },
    };
    ctx.effect(() => () => {
      alive = false;
      const idx = queue.indexOf(entry);
      if (idx >= 0) queue.splice(idx, 1);
    });
    queue.push(entry);
    return;
  }

  globalThis[MOUNTED] = true;
  const service = new NetHubService(() => resolveHostOverrides(config));

  ctx.effect(() => {
    const disposers = createNetHubRoutes(ctx, service).map((r) => ctx.webServer.register(r));
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {}
      }
      service.dispose();
      globalThis[MOUNTED] = false;
      const queue = globalThis[WAITERS];
      if (Array.isArray(queue) && queue.length > 0) {
        const next = queue.shift();
        queueMicrotask(() => next?.run());
      }
    };
  });

  ctx.inject(['tools'], (tctx) => {
    tctx.tools.register(createNetHubTool(ctx, service));
  });
}

export function apply(ctx, config) {
  mountPlugin(ctx, config);
}
