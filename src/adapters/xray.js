import { Resolver } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { getPhysicalDnsServers } from '../platform.js';
import {
  assertNoControlChars,
  probeRawHttpHead,
  probeTcp,
  probeViaHttpProxy,
} from '../utils.js';

export function probeViaHttpsProxy(proxyHost, proxyPort, targetHost, targetPort, timeoutMs = 5000, verifyTls = true) {
  try {
    assertNoControlChars(targetHost, 'targetHost');
  } catch (err) {
    return Promise.resolve({ ok: false, latencyMs: 0, statusLine: null, error: err.message });
  }
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host: proxyHost, port: proxyPort });
    let settled = false;
    let buf = '';
    const finish = (ok, statusLine, error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, latencyMs: Date.now() - started, statusLine: statusLine ?? null, error: error ?? null });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
    });
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      socket.off('data', onData);
      const firstLine = buf.slice(0, buf.indexOf('\r\n'));
      if (!firstLine.includes('200')) {
        finish(false, firstLine, `proxy rejected CONNECT: ${firstLine}`);
        return;
      }
      const tlsSock = tls.connect(
        { socket, servername: targetHost, rejectUnauthorized: verifyTls !== false },
        () => {
          const proto = tlsSock.getProtocol?.() || 'TLS';
          tlsSock.end();
          finish(true, `CONNECT 200 + ${proto}`, null);
        }
      );
      tlsSock.setTimeout(timeoutMs, () => {
        tlsSock.destroy();
        finish(false, null, 'TLS over proxy timeout');
      });
      tlsSock.once('error', (err) => {
        tlsSock.destroy();
        finish(false, null, err?.code || err?.message || 'TLS over proxy error');
      });
    };
    socket.on('data', onData);
    socket.once('timeout', () => finish(false, null, 'timeout'));
    socket.once('error', (err) => finish(false, null, err?.code || err?.message || 'error'));
  });
}

async function probeDirectHttpOrHttps(parsed, timeoutMs = 4500) {
  if (parsed.protocol !== 'https:') {
    return probeRawHttpHead(parsed.hostname, parsed.port, `${parsed.hostname}:${parsed.port}`, timeoutMs);
  }
  const started = Date.now();
  try {
    const resp = await fetch(parsed.url, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      ok: true,
      latencyMs: Date.now() - started,
      statusLine: `HTTP ${resp.status} ${resp.statusText || ''}`.trim(),
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      statusLine: null,
      error: err?.cause?.code || err?.message || 'fetch error',
    };
  }
}

const COMMON_PROXY_PORTS = [7897, 7890, 10808, 10809, 20171, 20172, 7899, 8080];

export async function detectActiveLocalProxy() {
  const probes = await Promise.all(
    COMMON_PROXY_PORTS.map(async (port) => {
      const r = await probeTcp('127.0.0.1', port, 350);
      return r.ok ? { host: '127.0.0.1', port, latencyMs: r.latencyMs } : null;
    })
  );
  const found = probes.filter(Boolean);
  return {
    primary: found[0] || null,
    all: found,
  };
}

function parseTargetInput(rawInput) {
  let raw = String(rawInput ?? '').trim();
  if (!raw) throw new Error('Target URL or host is required');
  if (!/^[a-z]+:\/\//i.test(raw)) {
    raw = `https://${raw}`;
  }
  const u = new URL(raw);
  const protocol = u.protocol === 'http:' ? 'http:' : 'https:';
  const port = u.port ? Number(u.port) : protocol === 'https:' ? 443 : 80;
  return {
    raw: rawInput,
    url: u.toString(),
    protocol,
    hostname: u.hostname,
    port,
    pathname: u.pathname || '/',
  };
}

async function resolveWithServer(hostname, serverIp, timeoutMs = 2500) {
  const started = Date.now();
  const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
  if (serverIp) resolver.setServers([serverIp]);
  try {
    const ips = await resolver.resolve4(hostname);
    return { ok: true, ips, latencyMs: Date.now() - started, error: null };
  } catch (err) {
    return { ok: false, ips: [], latencyMs: Date.now() - started, error: err?.code || err?.message || 'error' };
  }
}

function probeTlsHandshake(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const sock = tls.connect(
      { host, port, servername: host, rejectUnauthorized: false, timeout: timeoutMs },
      () => {
        const cert = sock.getPeerCertificate();
        const authorized = sock.authorized;
        const authErr = sock.authorizationError || null;
        sock.end();
        finish({
          ok: true,
          latencyMs: Date.now() - started,
          authorized,
          authError: authErr ? String(authErr) : null,
          subject: cert?.subject?.CN || null,
          issuer: cert?.issuer?.CN || cert?.issuer?.O || null,
          validTo: cert?.valid_to || null,
          protocol: sock.getProtocol?.() || null,
        });
      }
    );
    sock.setTimeout(timeoutMs, () => {
      sock.destroy();
      finish({ ok: false, latencyMs: Date.now() - started, error: 'TLS timeout' });
    });
    sock.once('error', (err) => {
      sock.destroy();
      finish({ ok: false, latencyMs: Date.now() - started, error: err?.code || err?.message || 'TLS error' });
    });
  });
}

async function getPhysicalDnsIp() {
  const list = await getPhysicalDnsServers();
  const first = list[0];
  if (first && first.servers?.[0]) {
    return { alias: first.alias, server: first.servers[0] };
  }
  return null;
}

export async function runXRayProbe({ target, proxyPort } = {}) {
  const parsed = parseTargetInput(target);
  const isIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(parsed.hostname) || parsed.hostname === 'localhost';

  const [physDns, activeProxies] = await Promise.all([
    getPhysicalDnsIp(),
    proxyPort
      ? Promise.resolve({ primary: { host: '127.0.0.1', port: Number(proxyPort) }, all: [] })
      : detectActiveLocalProxy(),
  ]);

  const dnsPromises = isIp
    ? []
    : [
        resolveWithServer(parsed.hostname, null).then((r) => ({ label: 'System DNS', server: 'system', ...r })),
        resolveWithServer(parsed.hostname, '223.5.5.5').then((r) => ({ label: 'AliDNS', server: '223.5.5.5', ...r })),
        resolveWithServer(parsed.hostname, '8.8.8.8').then((r) => ({ label: 'Google DNS', server: '8.8.8.8', ...r })),
      ];
  if (!isIp && physDns?.server && !['223.5.5.5', '8.8.8.8'].includes(physDns.server)) {
    dnsPromises.unshift(
      resolveWithServer(parsed.hostname, physDns.server).then((r) => ({
        label: `Physical DNS (${physDns.alias})`,
        server: physDns.server,
        ...r,
      }))
    );
  }

  const proxy = activeProxies.primary;

  const [dnsResults, directTcp, directHttp, directTls, proxyProbe] = await Promise.all([
    Promise.all(dnsPromises),
    probeTcp(parsed.hostname, parsed.port, 4000),
    probeDirectHttpOrHttps(parsed, 4500),
    parsed.protocol === 'https:' ? probeTlsHandshake(parsed.hostname, parsed.port, 4500) : Promise.resolve(null),
    proxy
      ? parsed.protocol === 'https:'
        ? probeViaHttpsProxy(proxy.host, proxy.port, parsed.hostname, parsed.port, 5000)
        : probeViaHttpProxy(proxy.host, proxy.port, parsed.hostname, parsed.port, 4500)
      : Promise.resolve(null),
  ]);

  // Analyze Split-Horizon / Fake-IP / Direct vs Proxy verdict
  const sysDns = dnsResults.find((d) => d.server === 'system');
  const physDnsRes = physDns ? dnsResults.find((d) => d.server === physDns.server) : null;
  const pubDnsRes = dnsResults.find((d) => d.server === '223.5.5.5');

  const isFakeIp = Boolean(sysDns?.ips?.some((ip) => ip.startsWith('198.18.')));
  const isSplitHorizon = Boolean(physDnsRes?.ok && pubDnsRes && !pubDnsRes.ok);

  let verdict = 'ok';
  let recommendation = '';
  const actions = [];

  if (isSplitHorizon) {
    verdict = directTcp.ok ? 'split_horizon_ok' : 'split_horizon_blocked';
    recommendation =
      `检测到内外网分离 DNS：仅物理网络 DNS (${physDns.server}) 能解析 ${parsed.hostname}，公网 DNS 查无记录。` +
      (directTcp.ok
        ? '当前直连正常。'
        : '建议将该域名加入代理直连规则，并指定走物理网络 DNS 解析。');
    if (!isIp) {
      actions.push({ type: 'add_clash_direct', domain: parsed.hostname, dns: physDns.server });
    }
  } else if (!directTcp.ok && proxyProbe?.ok) {
    verdict = 'proxy_only';
    recommendation = `直连失败 (${directTcp.error})，但经由本地代理 127.0.0.1:${proxy.port} 可正常连通 (${proxyProbe.latencyMs}ms)。请确保终端/应用走代理或开启 TUN。`;
  } else if (directTcp.ok && proxyProbe && !proxyProbe.ok) {
    verdict = 'direct_only';
    recommendation = `直连正常 (${directTcp.latencyMs}ms)，但走代理 127.0.0.1:${proxy.port} 失败 (${proxyProbe.error})。建议将 ${parsed.hostname} 设为 DIRECT 直连。`;
    if (!isIp) {
      actions.push({ type: 'add_clash_direct', domain: parsed.hostname, dns: physDns?.server || 'system' });
    }
  } else if (directTcp.ok && proxyProbe?.ok) {
    const faster = directTcp.latencyMs <= proxyProbe.latencyMs ? '直连' : `代理 (:${proxy.port})`;
    verdict = 'both_ok';
    recommendation = `直连 (${directTcp.latencyMs}ms) 与代理 (${proxyProbe.latencyMs}ms) 均通畅，当前 ${faster} 更快。${isFakeIp ? '（系统 DNS 已命中 Fake-IP 198.18.x）' : ''}`;
  } else if (directTcp.ok) {
    verdict = 'direct_ok';
    recommendation = `直连正常 (${directTcp.latencyMs}ms)${directTls?.ok ? `，TLS ${directTls.protocol || ''} 握手正常` : ''}。`;
  } else {
    verdict = 'unreachable';
    recommendation = `直连与代理均无法访问 ${parsed.hostname}:${parsed.port}（${directTcp.error || 'timeout'}）。请检查目标服务是否启动、端口是否开放或防火墙设置。`;
  }

  return {
    ok: true,
    probedAt: new Date().toISOString(),
    target: parsed,
    detectedProxy: proxy,
    flags: { isIp, isFakeIp, isSplitHorizon },
    dns: dnsResults,
    direct: {
      tcp: directTcp,
      http: directHttp,
      tls: directTls,
    },
    proxy: proxy
      ? {
          endpoint: `${proxy.host}:${proxy.port}`,
          probe: proxyProbe,
        }
      : null,
    verdict,
    recommendation,
    actions,
  };
}
