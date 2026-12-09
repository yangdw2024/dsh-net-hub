import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { benchmarkAiEndpoint, buildClientSnippets } from '../src/adapters/ai-lab.js';
import { BuiltinShareProxyManager } from '../src/adapters/builtin-proxy.js';
import { CaddyManager, generateCaddyfile } from '../src/adapters/caddy.js';
import {
  buildClashMergeYaml,
  ensureTunExclusionsInConfigYaml,
} from '../src/adapters/clash-verge.js';
import {
  CloudflaredTunnelManager,
  extractQuickTunnelUrl,
} from '../src/lines/cloudflared.js';
import { killListeningProcess } from '../src/adapters/port-radar.js';
import {
  parseLinuxResolvConf,
  parseLsofListenOutput,
  parseMacScutilDns,
  parseSsListenOutput,
} from '../src/platform.js';
import { redactDeep } from '../src/redact.js';
import { NetHubService } from '../src/service.js';
import { SettingsStore, getUniversalDefaults } from '../src/settings.js';
import { isLoopbackRequest } from '../src/utils.js';

test('redactDeep masks secret keys and inline tokens without mutating safe fields', () => {
  const input = {
    port: 8045,
    allow_lan_access: true,
    api_key: 'sk-1234567890abcdef',
    admin_password: 'supersecret',
    note: 'Authorization: Bearer my-secret-token-value',
    nested: { subscription_url: 'https://sub.example.com/abc', safe: 'ok' },
  };
  const out = redactDeep(input);
  assert.equal(out.port, 8045);
  assert.equal(out.allow_lan_access, true);
  assert.equal(out.api_key, '<REDACTED>');
  assert.equal(out.admin_password, '<REDACTED>');
  assert.equal(out.nested.subscription_url, '<REDACTED>');
  assert.equal(out.nested.safe, 'ok');
  assert.ok(!out.note.includes('my-secret-token-value'));
});

test('universal defaults contain zero hardcoded personal paths or university domains', () => {
  const defs = getUniversalDefaults();
  const text = JSON.stringify(defs);
  assert.ok(!text.includes('ybu.edu.cn'), 'Must not hardcode personal campus domain');
  assert.ok(!text.includes('E:\\\\'), 'Must not hardcode personal Windows drive paths');
  assert.deepEqual(defs.intranetDomains, []);
  assert.equal(defs.intranetProbeHost, '');
});

test('SettingsStore persists and reloads custom settings atomically with backup', async () => {
  const tmpDir = path.join(os.tmpdir(), `dsh-nh-settings-${process.pid}-${Date.now()}`);
  const cfgPath = path.join(tmpDir, 'settings.json');
  const store = new SettingsStore(cfgPath);
  try {
    const init = await store.load();
    assert.deepEqual(init.intranetDomains, []);

    const upd = await store.update({
      intranetDomains: '*.example.edu.cn, corp.local',
      intranetProbeHost: 'hpc.example.edu.cn',
      intranetProbePort: 6081,
    });
    assert.equal(upd.ok, true);
    assert.deepEqual(upd.settings.intranetDomains, ['example.edu.cn', 'corp.local']);
    assert.equal(upd.settings.intranetProbeHost, 'hpc.example.edu.cn');

    const reloaded = await new SettingsStore(cfgPath).load();
    assert.equal(reloaded.intranetProbePort, 6081);
    assert.deepEqual(reloaded.intranetDomains, ['example.edu.cn', 'corp.local']);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('cross-platform parsers decode macOS lsof/scutil and Linux ss/resolv.conf accurately', () => {
  const lsofSample = [
    'COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
    'node    12345 dev   22u  IPv4 0x1234      0t0  TCP 127.0.0.1:8045 (LISTEN)',
    'ollama  22222 dev   10u  IPv6 0x5678      0t0  TCP *:11434 (LISTEN)',
  ].join('\n');
  const lsofRows = parseLsofListenOutput(lsofSample);
  assert.equal(lsofRows.length, 2);
  assert.deepEqual(lsofRows[0], { process: 'node', pid: 12345, address: '127.0.0.1', port: 8045 });
  assert.deepEqual(lsofRows[1], { process: 'ollama', pid: 22222, address: '0.0.0.0', port: 11434 });

  const ssSample = [
    'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
    'LISTEN 0      128    127.0.0.1:8787     0.0.0.0:*         users:(("gateway-daemon",pid=999,fd=8))',
    'LISTEN 0      511    [::]:8088          [::]:*            users:(("caddy",pid=1001,fd=9))',
  ].join('\n');
  const ssRows = parseSsListenOutput(ssSample);
  assert.equal(ssRows.length, 2);
  assert.equal(ssRows[0].process, 'gateway-daemon');
  assert.equal(ssRows[0].port, 8787);
  assert.equal(ssRows[1].address, '::');
  assert.equal(ssRows[1].port, 8088);

  const scutilSample = 'resolver #1\n  nameserver[0] : 198.18.0.2\n  nameserver[1] : 10.10.0.53\n';
  assert.deepEqual(parseMacScutilDns(scutilSample), [{ alias: 'macOS', servers: ['10.10.0.53'] }]);

  const resolvSample = '# comment\nnameserver 127.0.0.53\nnameserver 192.168.1.1\n';
  assert.deepEqual(parseLinuxResolvConf(resolvSample), [{ alias: 'resolv.conf', servers: ['192.168.1.1'] }]);
});

test('buildClashMergeYaml preserves store-selected, custom prepend-rules, and omits fake-ip-filter override', () => {
  const existing = 'prepend-rules:\n  - DOMAIN-SUFFIX,example.edu.cn,DIRECT\n  - PROCESS-NAME,Weixin.exe,DIRECT\n\nprofile:\n  store-selected: true\n';
  const yaml = buildClashMergeYaml({
    domains: ['*.example.edu.cn', 'edu.cn'],
    campusDns: '10.0.0.53',
    existingText: existing,
  });
  assert.ok(yaml.includes('DOMAIN-SUFFIX,example.edu.cn,DIRECT'));
  assert.ok(yaml.includes('DOMAIN-SUFFIX,edu.cn,DIRECT'));
  assert.ok(yaml.includes('DOMAIN-SUFFIX,ts.net,DIRECT'));
  assert.ok(yaml.includes('PROCESS-NAME,Weixin.exe,DIRECT'));
  assert.ok(yaml.includes('"+.example.edu.cn": "10.0.0.53"'));
  assert.ok(yaml.includes('store-selected: true'));
  assert.ok(!yaml.includes('fake-ip-filter'));
});

test('ensureTunExclusionsInConfigYaml appends missing CIDRs idempotently', () => {
  const base = 'tun:\n  enable: true\n  stack: gvisor\n';
  const r1 = ensureTunExclusionsInConfigYaml(base, ['10.0.0.0/8', '100.64.0.0/10']);
  assert.equal(r1.changed, true);
  assert.ok(r1.nextText.includes('10.0.0.0/8'));
  assert.ok(r1.nextText.includes('100.64.0.0/10'));
  const r2 = ensureTunExclusionsInConfigYaml(r1.nextText, ['10.0.0.0/8', '100.64.0.0/10']);
  assert.equal(r2.changed, false);
});

test('isLoopbackRequest enforces loopback socket + Host and rejects forwarded requests', () => {
  assert.equal(
    isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:52429' } }),
    true
  );
  assert.equal(
    isLoopbackRequest({
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { host: 'localhost:52429', origin: 'http://localhost:52429' },
    }),
    true
  );
  assert.equal(
    isLoopbackRequest({ socket: { remoteAddress: '10.120.100.200' }, headers: { host: '127.0.0.1:52429' } }),
    false
  );
  assert.equal(
    isLoopbackRequest({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:52429', 'x-forwarded-for': '8.8.8.8' },
    }),
    false
  );
});

test('CloudflaredTunnelManager extracts trycloudflare URL and gracefully reports missing binary', async () => {
  assert.equal(
    extractQuickTunnelUrl('INF |  https://warm-river-test-99.trycloudflare.com  |'),
    'https://warm-river-test-99.trycloudflare.com'
  );
  const mgr = new CloudflaredTunnelManager(() => ({ cloudflaredBinary: '' }));
  mgr.resolveBinary = async () => null;
  const res = await mgr.start({ targetPort: 8045 });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'missing_binary');
  assert.ok(res.installHint.length > 0);
});

test('BuiltinShareProxyManager forwards requests, enforces Bearer token, and records live logs', async () => {
  const backend = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;

  const shares = new BuiltinShareProxyManager();
  try {
    const created = await shares.create({
      targetPort: backendPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
      label: 'Unit Test Backend',
      requireToken: true,
    });
    assert.equal(created.ok, true);
    assert.ok(created.accessToken?.startsWith('nh_'));
    const port = created.share.listenPort;

    const unauth = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(unauth.status, 401);

    const authed = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { Authorization: `Bearer ${created.accessToken}` },
    });
    assert.equal(authed.status, 200);
    const body = await authed.json();
    assert.equal(body.path, '/v1/models');

    const testRes = await shares.testShare(created.share.id, '/v1/ping');
    assert.equal(testRes.ok, true);
    assert.equal(testRes.status, 200);

    // Inspect captured request detail (headers/body redacted) + Replay
    const listed = shares.list();
    const okLog = listed[0].recentLogs.find((l) => l.status === 200);
    assert.ok(okLog && okLog.reqId);
    const detailRes = shares.getRequestDetail(created.share.id, okLog.reqId);
    assert.equal(detailRes.ok, true);
    assert.equal(detailRes.detail.reqHeaders.authorization, '<REDACTED>');
    assert.ok(detailRes.detail.resBodyPreview.includes('/v1/models') || detailRes.detail.resBodyPreview.includes('/v1/ping'));

    const replayRes = await shares.replayRequest(created.share.id, okLog.reqId);
    assert.equal(replayRes.ok, true);
    assert.equal(replayRes.status, 200);

    const stopRes = await shares.stop(created.share.id);
    assert.equal(stopRes.ok, true);
  } finally {
    shares.dispose();
    await new Promise((resolve) => backend.close(resolve));
  }
});

test('killListeningProcess refuses system PIDs, protected processes, and current host PID', async () => {
  const r1 = await killListeningProcess({ pid: 4, processName: 'System' });
  assert.equal(r1.ok, false);
  const r2 = await killListeningProcess({ pid: process.pid, processName: 'node' });
  assert.equal(r2.ok, false);
  const r3 = await killListeningProcess({ pid: 99999, processName: 'DeepSeek Harness' });
  assert.equal(r3.ok, false);
});

test('CloudflaredTunnelManager discovers DSH-managed ~/.dsh/cloudflared binary when present', async () => {
  const mgr = new CloudflaredTunnelManager(() => ({ cloudflaredBinary: '' }));
  const status = await mgr.getStatus();
  assert.equal(typeof status.installed, 'boolean');
  if (status.installed) {
    assert.ok(status.binary && status.binary.toLowerCase().includes('cloudflared'));
  }
});

test('BuiltinShareProxyManager enforces secure defaults (127.0.0.1 bind + requireToken=true)', async () => {
  const backend = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;

  const shares = new BuiltinShareProxyManager();
  try {
    const created = await shares.create({ targetPort: backendPort });
    assert.equal(created.ok, true);
    assert.equal(created.share.listenHost, '127.0.0.1');
    assert.equal(created.share.requireToken, true);
    assert.ok(created.accessToken?.startsWith('nh_'));

    const unauth = await fetch(`http://127.0.0.1:${created.share.listenPort}/`);
    assert.equal(unauth.status, 401);
  } finally {
    shares.dispose();
    await new Promise((resolve) => backend.close(resolve));
  }
});

test('benchmarkAiEndpoint measures streaming SSE TTFT and tok/s accurately', async () => {
  const mockAi = http.createServer((req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunks = ['Hello ', 'from ', 'mock ', 'stream!'];
    let i = 0;
    const sendNext = () => {
      if (i >= chunks.length) {
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const payload = JSON.stringify({
        model: 'mock-model-actual',
        choices: [{ delta: { content: chunks[i++] } }],
      });
      res.write(`data: ${payload}\n\n`);
      setTimeout(sendNext, 15);
    };
    setTimeout(sendNext, 25);
  });
  await new Promise((resolve) => mockAi.listen(0, '127.0.0.1', resolve));
  const aiPort = mockAi.address().port;

  try {
    const bench = await benchmarkAiEndpoint({
      baseUrl: `http://127.0.0.1:${aiPort}/v1`,
      model: 'mock-model',
      apiKey: 'sk-ephemeral-secret-key',
    });
    assert.equal(bench.ok, true);
    assert.equal(bench.streaming, true);
    assert.equal(bench.actualModel, 'mock-model-actual');
    assert.ok(bench.ttftMs >= 10);
    assert.ok(bench.tokensPerSec > 0);
    assert.ok(!JSON.stringify(bench).includes('sk-ephemeral-secret-key'));

    const snips = buildClientSnippets(`http://127.0.0.1:${aiPort}/v1`, 'mock-model');
    assert.ok(snips.openaiEnv.includes('OPENAI_BASE_URL'));
    assert.ok(snips.claudeEnv.includes('ANTHROPIC_BASE_URL'));
    assert.ok(snips.codexToml.includes('openai_base_url'));
  } finally {
    await new Promise((resolve) => mockAi.close(resolve));
  }
});

test('CaddyManager validates generated Caddyfile and proxies a live local backend when caddy is installed', async () => {
  const tmpStateDir = path.join(os.tmpdir(), `dsh-net-hub-test-${process.pid}-${Date.now()}`);
  const caddy = new CaddyManager(() => ({
    caddyBinary: '',
    caddyAdminUrl: 'http://127.0.0.1:12019',
    loomgatePort: 8787,
    antigravityPort: 8045,
  }));
  caddy.stateDir = tmpStateDir;
  caddy.caddyfilePath = path.join(tmpStateDir, 'Caddyfile');

  const binary = await caddy.resolveBinary();
  if (!binary) {
    // Gracefully skip on machines without caddy installed
    await rm(tmpStateDir, { recursive: true, force: true }).catch(() => {});
    return;
  }

  const backend = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, receivedPath: req.url }));
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;

  try {
    const caddyfile = generateCaddyfile({
      listenAddr: '127.0.0.1:18088',
      adminAddr: '127.0.0.1:12019',
      routes: [
        { prefix: '/mock/*', upstream: `127.0.0.1:${backendPort}`, stripPrefix: true, label: 'Mock' },
      ],
    });
    const val = await caddy.validateCaddyfile(caddyfile);
    assert.equal(val.ok, true, `caddy validate failed: ${val.stderr}`);
    const startRes = await caddy.control({ action: 'start', caddyfile });
    assert.equal(startRes.ok, true, `caddy start failed: ${JSON.stringify(startRes)}`);
    const routeTest = await caddy.testRoute({ url: 'http://127.0.0.1:18088/mock/v1/models' });
    assert.equal(routeTest.ok, true);
    assert.equal(routeTest.status, 200);
    const stopRes = await caddy.control({ action: 'stop' });
    assert.equal(stopRes.ok, true);
  } finally {
    caddy.dispose();
    await new Promise((resolve) => backend.close(resolve));
    await rm(tmpStateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('NetHubService v2 universal overview, xray, ports, and lines status work cleanly and redact secrets', async () => {
  const tmpDir = path.join(os.tmpdir(), `dsh-nh-svc-${process.pid}-${Date.now()}`);
  const svc = new NetHubService(null, path.join(tmpDir, 'settings.json'));
  try {
    const [overview, xray, ports, lines] = await Promise.all([
      svc.getOverview(),
      svc.xray({ target: 'https://www.google.com' }),
      svc.scanPorts(),
      svc.getLinesStatus(),
    ]);
    assert.equal(overview.ok, true);
    assert.equal(typeof overview.ecosystemAvailable, 'object');
    assert.equal(xray.ok, true);
    assert.ok(xray.recommendation.length > 0);
    assert.equal(ports.ok, true);
    assert.ok(ports.ports.length > 0);
    assert.equal(lines.ok, true);
    assert.equal(lines.lines.builtin.installed, true);

    const serialized = JSON.stringify({ overview, xray, ports, lines });
    assert.ok(!/sk-[A-Za-z0-9_-]{8,}/.test(serialized), 'Must never leak API keys');
  } finally {
    svc.dispose();
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('PR #278 security remediation: no auth:anonymous, approval gating, proxy forwarding, and CRLF guards', async () => {
  const { createNetHubRoutes, createNetHubTool } = await import('../index.js');
  const { applyDevProxySync } = await import('../src/adapters/dev-proxy-sync.js');
  const { addDirectRuleToClash } = await import('../src/adapters/clash-verge.js');
  const { validateProxyUrl } = await import('../src/utils.js');

  // 1. All DSH webServer routes omit auth: 'anonymous' (use default DSH auth)
  const dummySvc = new NetHubService();
  const routes = createNetHubRoutes({ get: () => undefined }, dummySvc);
  assert.equal(routes.length, 25);
  for (const r of routes) {
    assert.equal(r.auth, undefined, `Route ${r.path} must not set auth: 'anonymous'`);
  }

  // 2. net_hub tool blocks dangerous agent overrides & requires ctx.approval for mutations
  const toolNoApproval = createNetHubTool({ get: () => undefined }, dummySvc);
  const blockedBin = JSON.parse(
    await toolNoApproval.execute({ action: 'settings_update', settings: { caddyBinary: '/bin/echo' } }, {})
  );
  assert.equal(blockedBin.ok, false);
  const blockedCaddyfile = JSON.parse(
    await toolNoApproval.execute({ action: 'caddy_control', caddyAction: 'start', caddyfile: ':80 { file_server }' }, {})
  );
  assert.equal(blockedBin.ok, false);
  assert.equal(blockedCaddyfile.ok, false);
  const blockedNoTok = JSON.parse(
    await toolNoApproval.execute({ action: 'tunnel_start', targetPort: 8080, protectWithToken: false }, {})
  );
  assert.equal(blockedNoTok.ok, false);
  const deniedMut = JSON.parse(
    await toolNoApproval.execute({ action: 'dev_proxy_sync', syncMode: 'sync', dryRun: false }, {})
  );
  assert.equal(deniedMut.ok, false);
  assert.match(deniedMut.error, /approval/i);

  const toolRejected = createNetHubTool(
    { get: (name) => (name === 'approval' ? { request: async () => 'rejected' } : undefined) },
    dummySvc
  );
  const rejectedMut = JSON.parse(
    await toolRejected.execute(
      { action: 'share_stop', shareId: 'share-1' },
      { agent: { id: 'a1' }, callId: 'c1' }
    )
  );
  assert.equal(rejectedMut.ok, false);
  assert.match(rejectedMut.error, /denied/i);
  dummySvc.dispose();

  // 3. Expanded forwarded header denylist & strict loopback check
  for (const hdr of [
    'forwarded',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-real-ip',
    'x-dsh-via',
    'x-dsh-instance',
    'tailscale-user-login',
  ]) {
    assert.equal(
      isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3000', [hdr]: '1.2.3.4' } }),
      false,
      `Should reject forwarded header ${hdr}`
    );
  }
  assert.equal(
    isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.evil.com:3000' } }),
    false
  );

  // 4. BuiltinShareProxyManager strips ?token=, adds X-Forwarded-For/Host, blocks control-plane ports, hides target on health
  const seen = [];
  const backend = http.createServer((req, res) => {
    seen.push({ url: req.url, xff: req.headers['x-forwarded-for'], xfh: req.headers['x-forwarded-host'] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const shares = new BuiltinShareProxyManager();
  try {
    const blockedCtrl = await shares.create({ targetPort: 2019 });
    assert.equal(blockedCtrl.ok, false);

    const created = await shares.create({ targetPort: backend.address().port, requireToken: true });
    assert.equal(created.ok, true);
    const p = created.share.listenPort;

    const health = await fetch(`http://127.0.0.1:${p}/__net_hub_health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal('target' in health, false);

    const qRes = await fetch(`http://127.0.0.1:${p}/api/test?foo=1&token=${created.accessToken}`);
    assert.equal(qRes.status, 200);
    assert.equal(seen[0].url, '/api/test?foo=1');
    assert.ok(seen[0].xff);
    assert.ok(seen[0].xfh);
  } finally {
    shares.dispose();
    await new Promise((resolve) => backend.close(resolve));
  }

  // 5. CRLF / YAML / pip.ini injection guards
  assert.throws(() => validateProxyUrl('http://127.0.0.1:7890\n[install]\nindex-url=http://evil'), /control characters/);
  const badSync = await applyDevProxySync({ mode: 'sync', proxyUrl: 'http://127.0.0.1:7890\nevil', targets: ['pip'] });
  assert.equal(badSync.ok, false);
  const badClash = await addDirectRuleToClash({ clashDir: os.tmpdir(), value: 'evil.com,DIRECT\n  - MATCH,REJECT' });
  assert.equal(badClash.ok, false);
});

test('v3.0.2 security regressions: malformed proxy URL 400 (no crash), CRLF probe guard, snippet escaping, Chinese settings path', async () => {
  const net = await import('node:net');
  const { probeViaHttpsProxy } = await import('../src/adapters/xray.js');
  const { probeRawHttpHead, probeViaHttpProxy } = await import('../src/utils.js');

  // 1. Raw TCP malformed request-target GET http://[ HTTP/1.1 on BuiltinShareProxyManager returns 400 without crashing
  const backend = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise((r) => backend.listen(0, '127.0.0.1', r));
  const shares = new BuiltinShareProxyManager();
  try {
    const created = await shares.create({ targetPort: backend.address().port, requireToken: true });
    const p = created.share.listenPort;
    const rawResp = await new Promise((resolve, reject) => {
      const s = net.default.createConnection({ host: '127.0.0.1', port: p }, () => {
        s.write('GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      });
      let buf = '';
      s.on('data', (c) => { buf += c.toString('utf8'); });
      s.on('end', () => resolve(buf));
      s.on('error', reject);
    });
    assert.match(rawResp, /HTTP\/1\.1 400/);
  } finally {
    shares.dispose();
    await new Promise((r) => backend.close(r));
  }

  // 2. CRLF injection rejected in raw HTTP / proxy probes
  const crlf1 = await probeViaHttpsProxy('127.0.0.1', 7897, 'example.com\r\nX-Injected: 1', 443);
  assert.equal(crlf1.ok, false);
  assert.match(crlf1.error, /control characters/);
  const crlf2 = await probeViaHttpProxy('127.0.0.1', 7897, 'example.com\r\nEvil: 1', 80);
  assert.equal(crlf2.ok, false);
  const crlf3 = await probeRawHttpHead('127.0.0.1', 80, 'example.com\r\nEvil: 1');
  assert.equal(crlf3.ok, false);

  // 3. buildClientSnippets strips quotes, backticks, $, and newlines from untrusted model IDs
  const snips = buildClientSnippets('http://127.0.0.1:8000"$(whoami)', 'deepseek-r1"\nexec="evil`$PATH`');
  assert.ok(!snips.codexToml.includes('exec='));
  assert.ok(!snips.codexToml.includes('`'));
  assert.ok(!snips.openaiEnv.includes('$('));

  // 4. Chinese + space sandbox settings path persistence
  const tmpDir = path.join(os.tmpdir(), `nh-测试 数据 (QA)-${process.pid}-${Date.now()}`);
  const store = new SettingsStore(path.join(tmpDir, 'settings.json'));
  try {
    const upd = await store.update({ loomgatePort: 8877 });
    assert.equal(upd.ok, true);
    assert.equal(upd.settings.loomgatePort, 8877);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
