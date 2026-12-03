window.__ModuleLoader__.load({
  id: 'dsh-net-hub',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef } = React;

    const PANEL_ID = 'net-hub';

    // =========================================================================
    // Compact Offline QR Code Encoder (Byte Mode, ECC L, Version 1-6)
    // =========================================================================
    const QR_CAP_L = [0, 17, 32, 53, 78, 106, 134];
    const QR_EC_PER_BLOCK = [0, 7, 10, 15, 20, 26, 18];
    const QR_BLOCKS = [0, 1, 1, 1, 1, 1, 2];
    const QR_DATA_CW = [0, 19, 34, 55, 80, 108, 136];
    const QR_ALIGN = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34]];
    const GF_EXP = new Uint8Array(512);
    const GF_LOG = new Uint8Array(256);
    (() => {
      let x = 1;
      for (let i = 0; i < 255; i++) {
        GF_EXP[i] = x;
        GF_LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
      }
      for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
    })();
    function gfMul(a, b) {
      return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
    }
    function rsPoly(deg) {
      let p = [1];
      for (let i = 0; i < deg; i++) {
        const next = new Array(p.length + 1).fill(0);
        const root = GF_EXP[i];
        for (let j = 0; j < p.length; j++) {
          next[j] ^= p[j];
          next[j + 1] ^= gfMul(p[j], root);
        }
        p = next;
      }
      return p;
    }
    function rsEncode(data, ecLen) {
      const gen = rsPoly(ecLen);
      const rem = new Uint8Array(ecLen);
      for (const byte of data) {
        const factor = byte ^ rem[0];
        for (let i = 0; i < ecLen - 1; i++) rem[i] = rem[i + 1];
        rem[ecLen - 1] = 0;
        if (factor !== 0) for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1], factor);
      }
      return Array.from(rem);
    }
    function encodeQrMatrix(text) {
      const bytes = Array.from(new TextEncoder().encode(String(text || '')));
      let ver = 1;
      while (ver <= 6 && bytes.length > QR_CAP_L[ver]) ver++;
      if (ver > 6) return null;
      const size = ver * 4 + 17;
      const bits = [];
      const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
      pushBits(0b0100, 4);
      pushBits(bytes.length, 8);
      for (const b of bytes) pushBits(b, 8);
      const totalDataBits = QR_DATA_CW[ver] * 8;
      pushBits(0, Math.min(4, totalDataBits - bits.length));
      while (bits.length % 8 !== 0) bits.push(0);
      const padBytes = [0xec, 0x11];
      let pi = 0;
      while (bits.length < totalDataBits) pushBits(padBytes[pi++ & 1], 8);
      const dataCw = [];
      for (let i = 0; i < bits.length; i += 8) {
        let v = 0;
        for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
        dataCw.push(v);
      }
      const blocks = QR_BLOCKS[ver];
      const ecLen = QR_EC_PER_BLOCK[ver];
      const blockSize = Math.floor(dataCw.length / blocks);
      const dBlocks = [];
      const eBlocks = [];
      for (let b = 0; b < blocks; b++) {
        const chunk = dataCw.slice(b * blockSize, (b + 1) * blockSize);
        dBlocks.push(chunk);
        eBlocks.push(rsEncode(chunk, ecLen));
      }
      const finalCw = [];
      for (let i = 0; i < blockSize; i++) for (let b = 0; b < blocks; b++) finalCw.push(dBlocks[b][i]);
      for (let i = 0; i < ecLen; i++) for (let b = 0; b < blocks; b++) finalCw.push(eBlocks[b][i]);
      const mat = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
      const func = Array.from({ length: size }, () => new Uint8Array(size));
      const setMod = (r, c, dark) => {
        if (r < 0 || r >= size || c < 0 || c >= size) return;
        mat[r][c] = dark ? 1 : 0;
        func[r][c] = 1;
      };
      const drawFinder = (r0, c0) => {
        for (let dr = -1; dr <= 7; dr++) {
          for (let dc = -1; dc <= 7; dc++) {
            const r = r0 + dr, c = c0 + dc;
            if (r < 0 || r >= size || c < 0 || c >= size) continue;
            const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
            const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
            const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
            setMod(r, c, inOuter && (onBorder || inCore));
          }
        }
      };
      drawFinder(0, 0);
      drawFinder(0, size - 7);
      drawFinder(size - 7, 0);
      for (let i = 8; i < size - 8; i++) {
        setMod(6, i, i % 2 === 0);
        setMod(i, 6, i % 2 === 0);
      }
      for (const ar of QR_ALIGN[ver]) {
        for (const ac of QR_ALIGN[ver]) {
          if (func[ar][ac]) continue;
          for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
            setMod(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
      }
      setMod(4 * ver + 9, 8, true);
      const fmtBits = 0b111011111000100;
      const f1 = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
      const f2 = [[size-1,8],[size-2,8],[size-3,8],[size-4,8],[size-5,8],[size-6,8],[size-7,8],[8,size-8],[8,size-7],[8,size-6],[8,size-5],[8,size-4],[8,size-3],[8,size-2],[8,size-1]];
      for (let i = 0; i < 15; i++) {
        const bit = ((fmtBits >> (14 - i)) & 1) === 1;
        setMod(f1[i][0], f1[i][1], bit);
        setMod(f2[i][0], f2[i][1], bit);
      }
      const allBits = [];
      for (const cw of finalCw) for (let i = 7; i >= 0; i--) allBits.push((cw >> i) & 1);
      let bi = 0, up = true;
      for (let col = size - 1; col >= 1; col -= 2) {
        if (col === 6) col--;
        for (let step = 0; step < size; step++) {
          const r = up ? size - 1 - step : step;
          for (let dx = 0; dx < 2; dx++) {
            const c = col - dx;
            if (func[r][c]) continue;
            const raw = bi < allBits.length ? allBits[bi++] : 0;
            mat[r][c] = (r + c) % 2 === 0 ? raw ^ 1 : raw;
          }
        }
        up = !up;
      }
      return mat;
    }

    function QrSvg({ text, size = 196 }) {
      const mat = useMemo(() => encodeQrMatrix(text), [text]);
      if (!mat) return h('div', { className: 'nh-muted' }, 'URL too long for compact QR');
      const n = mat.length, quiet = 3, total = n + quiet * 2;
      const d = [];
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (mat[r][c] === 1) d.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      return h('svg', {
        width: size, height: size, viewBox: `0 0 ${total} ${total}`, shapeRendering: 'crispEdges',
        style: { background: '#fff', borderRadius: 12, padding: 6, display: 'block', border: '1px solid rgba(15,23,42,0.08)' },
      }, h('rect', { width: total, height: total, fill: '#fff' }), h('path', { d: d.join(''), fill: '#0f172a' }));
    }

    // =========================================================================
    // Live Dual-Series SVG Sparkline Chart (Download Emerald + Upload Indigo)
    // =========================================================================
    function TrafficSparkline({ history, height = 84 }) {
      const w = 420;
      const pts = history.length >= 2 ? history : [{ down: 0, up: 0 }, { down: 0, up: 0 }];
      const maxVal = Math.max(10240, ...pts.map((p) => Math.max(p.down, p.up)));
      const toPath = (key, closeArea) => {
        const coords = pts.map((p, i) => {
          const x = (i / Math.max(1, pts.length - 1)) * w;
          const y = height - 6 - (Math.min(p[key], maxVal) / maxVal) * (height - 14);
          return [x.toFixed(1), y.toFixed(1)];
        });
        const line = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c[0]},${c[1]}`).join(' ');
        if (!closeArea) return line;
        return `${line} L${w},${height} L0,${height} Z`;
      };
      return h('svg', {
        viewBox: `0 0 ${w} ${height}`,
        preserveAspectRatio: 'none',
        style: { width: '100%', height, display: 'block' },
      },
        h('defs', null,
          h('linearGradient', { id: 'nh-grad-down', x1: '0', y1: '0', x2: '0', y2: '1' },
            h('stop', { offset: '0%', stopColor: '#10b981', stopOpacity: '0.28' }),
            h('stop', { offset: '100%', stopColor: '#10b981', stopOpacity: '0.01' })
          ),
          h('linearGradient', { id: 'nh-grad-up', x1: '0', y1: '0', x2: '0', y2: '1' },
            h('stop', { offset: '0%', stopColor: '#6366f1', stopOpacity: '0.22' }),
            h('stop', { offset: '100%', stopColor: '#6366f1', stopOpacity: '0.01' })
          )
        ),
        h('line', { x1: 0, y1: height * 0.5, x2: w, y2: height * 0.5, stroke: 'currentColor', strokeOpacity: 0.08, strokeDasharray: '3 4' }),
        h('path', { d: toPath('down', true), fill: 'url(#nh-grad-down)' }),
        h('path', { d: toPath('up', true), fill: 'url(#nh-grad-up)' }),
        h('path', { d: toPath('down', false), fill: 'none', stroke: '#10b981', strokeWidth: 2, strokeLinecap: 'round' }),
        h('path', { d: toPath('up', false), fill: 'none', stroke: '#6366f1', strokeWidth: 1.6, strokeLinecap: 'round' })
      );
    }

    function Switch({ checked, onChange, label }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': String(Boolean(checked)),
        className: 'nh-switch-wrap',
        onClick: () => onChange(!checked),
      },
        h('span', { className: 'nh-switch-track', 'data-on': String(Boolean(checked)) },
          h('span', { className: 'nh-switch-thumb' })
        ),
        label && h('span', { className: 'nh-switch-lbl' }, label)
      );
    }

    // =========================================================================
    // I18n Dictionary (100% consistent zh / en, zero mixed-language headers)
    // =========================================================================
    const I18N = {
      zh: {
        entry: '网络中枢',
        title: '网络中枢',
        subtitle: '端口管理与公网穿透 · HTTP/AI 实时抓包 · 流量驾驶舱 · 网络诊断',
        tabPorts: '端口穿透与抓包',
        tabCockpit: '流量驾驶舱',
        tabTools: '诊断与 AI 测速',
        settings: '设置',
        refresh: '刷新',
        refreshing: '刷新中…',
        copy: '复制',
        copied: '已复制',
        close: '关闭',
        cancel: '取消',
        save: '保存',
        // Tab 1: Ports + Tunnel + Inspector
        quickShareTitle: '一键端口共享与公网穿透',
        targetPort: '本机端口',
        listenPort: '对外端口',
        autoPort: '0 = 自动',
        tokenGuard: '令牌鉴权',
        startLanShare: '启动抓包共享',
        startPublicTunnel: '启动公网 HTTPS 隧道',
        cfReady: 'Cloudflare 就绪',
        cfMissing: '未检测到 cloudflared',
        activeChannels: '活跃共享与抓包监视器',
        noActiveShares: '暂未启动共享代理。在下方端口雷达中点任意行的「共享」或「公网」，即可开启局域网/公网转发并实时抓包查看每一条 HTTP / AI 请求。',
        qrCode: '扫码',
        testLive: '探活',
        addTunnel: '挂公网',
        stop: '停止',
        clearLogs: '清空',
        inspectorEmpty: '等待流量进入… 点「探活」或从手机/另一台电脑访问上方链接，即可在此实时查看脱敏后的请求头、正文、TTFT 与耗时。',
        colTime: '时间',
        colMethod: '方法',
        colPath: '路径',
        colStatus: '状态',
        colTtft: '首字 / 耗时',
        colSize: '体积',
        reqDetailTitle: '抓包详情（已自动脱敏）',
        replayBtn: '重放此请求',
        reqHeaders: '请求头',
        reqBody: '请求正文',
        resHeaders: '响应头',
        resBody: '响应正文',
        radarTitle: '本机活跃端口雷达',
        rescan: '重新扫描',
        scanning: '扫描中…',
        colPort: '端口',
        colService: '识别服务',
        colProcess: '进程 / PID',
        colScope: '可见范围',
        colActions: '操作',
        scopeLan: '局域网',
        scopeLoopback: '仅本机',
        openBrowser: '打开',
        shareBtn: '共享',
        tunnelBtn: '公网',
        killBtn: '释放',
        killConfirm: '确认结束?',
        // Tab 2: Cockpit
        downSpeed: '实时下行',
        upSpeed: '实时上行',
        totalTraffic: '累计流量',
        activeConns: '活跃连接',
        proxyMode: '代理模式',
        modeRule: '规则',
        modeGlobal: '全局',
        modeDirect: '直连',
        nodeMatrix: '节点切换与并发测速',
        batchTestFastest: '全组测速并切最快',
        testingAll: '并发测速中…',
        autoRefresh: '2s 实时刷新',
        ping: '测速',
        liveConns: '实时连接追踪',
        filterPlaceholder: '筛选进程或域名…',
        closeAllConns: '断开全部',
        colConnProc: '进程',
        colConnHost: '目标主机',
        colConnChain: '链路与命中规则',
        colConnTraffic: '下行流量',
        addDirect: '加直连',
        killConn: '断开',
        // Tab 3: Diagnostics & AI Lab
        xrayTitle: 'URL / API 连通性 X 光透视',
        xrayPlaceholder: '输入任意网址、域名或 IP:端口（回车透视）',
        xrayRun: '透视',
        xrayRunning: '透视中…',
        dnsCompare: '多路 DNS 对比',
        raceCompare: '直连 vs 代理竞速',
        tlsCheck: 'HTTP 与 TLS 握手',
        directLbl: '直连',
        proxyLbl: '代理',
        devProxyTitle: '终端与包管理器代理对齐',
        syncSelected: '同步勾选',
        clearSelected: '清空勾选',
        colTool: '工具',
        colHttpProxy: 'HTTP 代理',
        colHttpsProxy: 'HTTPS 代理',
        colToolStatus: '状态',
        statusSet: '已配置',
        statusDirect: '直连',
        aiLabTitle: 'AI 端点探测与流式 TTFT 基准',
        aiUrlPlaceholder: 'OpenAI / Anthropic 兼容地址 (如 http://127.0.0.1:11434/v1)',
        aiKeyPlaceholder: '临时 API Key（仅内存透传，不落盘）',
        aiModelPlaceholder: '模型 ID（点击下方列表自动填入）',
        probeModels: '拉取模型',
        probing: '探测中…',
        runBench: '流式 TTFT 测速',
        benching: '测速中…',
        ttftLbl: '首字延迟 (TTFT)',
        tpsLbl: '生成速度',
        totalMsLbl: '总耗时',
        actualModelLbl: '实际模型',
        ecoTitle: '已发现的本机生态扩展',
        caddyToggle: '展开 Caddy 控制台',
        caddyHide: '收起 Caddy 控制台',
      },
      en: {
        entry: 'Net hub',
        title: 'Net Hub',
        subtitle: 'Port Radar & Public Tunnels · HTTP/AI Traffic Inspector · Live Proxy Cockpit · Diagnostics',
        tabPorts: 'Ports & Inspector',
        tabCockpit: 'Traffic Cockpit',
        tabTools: 'Diagnostics & AI Lab',
        settings: 'Settings',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        copy: 'Copy',
        copied: 'Copied',
        close: 'Close',
        cancel: 'Cancel',
        save: 'Save',
        quickShareTitle: 'One-Click Port Share & Public Tunnel',
        targetPort: 'Local Port',
        listenPort: 'Listen Port',
        autoPort: '0 = auto',
        tokenGuard: 'Token Guard',
        startLanShare: 'Start Inspector Share',
        startPublicTunnel: 'Start Public HTTPS Tunnel',
        cfReady: 'Cloudflare Ready',
        cfMissing: 'cloudflared not found',
        activeChannels: 'Active Shares & Live Traffic Inspector',
        noActiveShares: 'No active share proxy yet. Click "Share" or "Tunnel" on any port below to expose it and inspect live HTTP/AI requests.',
        qrCode: 'QR',
        testLive: 'Probe',
        addTunnel: '+ Public',
        stop: 'Stop',
        clearLogs: 'Clear',
        inspectorEmpty: 'Waiting for traffic… Click "Probe" or call the share URL to inspect redacted headers, body, TTFT & latency live.',
        colTime: 'Time',
        colMethod: 'Method',
        colPath: 'Path',
        colStatus: 'Status',
        colTtft: 'TTFT / Total',
        colSize: 'Size',
        reqDetailTitle: 'Captured Request (Redacted)',
        replayBtn: 'Replay Request',
        reqHeaders: 'Request Headers',
        reqBody: 'Request Body',
        resHeaders: 'Response Headers',
        resBody: 'Response Body',
        radarTitle: 'Listening Port Radar',
        rescan: 'Rescan',
        scanning: 'Scanning…',
        colPort: 'Port',
        colService: 'Service',
        colProcess: 'Process / PID',
        colScope: 'Scope',
        colActions: 'Actions',
        scopeLan: 'LAN',
        scopeLoopback: 'Loopback',
        openBrowser: 'Open',
        shareBtn: 'Share',
        tunnelBtn: 'Tunnel',
        killBtn: 'Kill',
        killConfirm: 'Confirm Kill?',
        downSpeed: 'Download',
        upSpeed: 'Upload',
        totalTraffic: 'Total Traffic',
        activeConns: 'Connections',
        proxyMode: 'Proxy Mode',
        modeRule: 'Rule',
        modeGlobal: 'Global',
        modeDirect: 'Direct',
        nodeMatrix: 'Proxy Nodes & Batch Benchmark',
        batchTestFastest: 'Test All & Pick Fastest',
        testingAll: 'Testing…',
        autoRefresh: '2s Live',
        ping: 'Ping',
        liveConns: 'Live Connections',
        filterPlaceholder: 'Filter process or host…',
        closeAllConns: 'Close All',
        colConnProc: 'Process',
        colConnHost: 'Target Host',
        colConnChain: 'Chain / Rule',
        colConnTraffic: 'Download',
        addDirect: 'Direct',
        killConn: 'Kill',
        xrayTitle: 'URL / API Connectivity X-Ray',
        xrayPlaceholder: 'Enter any URL, domain, or host:port (Enter to probe)',
        xrayRun: 'Probe',
        xrayRunning: 'Probing…',
        dnsCompare: 'Multi-DNS Check',
        raceCompare: 'Direct vs Proxy Race',
        tlsCheck: 'HTTP & TLS Handshake',
        directLbl: 'Direct',
        proxyLbl: 'Proxy',
        devProxyTitle: 'Dev Tool Proxy Sync',
        syncSelected: 'Sync',
        clearSelected: 'Clear',
        colTool: 'Tool',
        colHttpProxy: 'HTTP Proxy',
        colHttpsProxy: 'HTTPS Proxy',
        colToolStatus: 'Status',
        statusSet: 'Configured',
        statusDirect: 'Direct',
        aiLabTitle: 'AI Endpoint & Streaming TTFT Lab',
        aiUrlPlaceholder: 'OpenAI / Anthropic compatible base URL',
        aiKeyPlaceholder: 'Ephemeral API Key (never saved)',
        aiModelPlaceholder: 'Model ID (click any discovered model below)',
        probeModels: 'List Models',
        probing: 'Probing…',
        runBench: 'Run TTFT Benchmark',
        benching: 'Running…',
        ttftLbl: 'TTFT',
        tpsLbl: 'Throughput',
        totalMsLbl: 'Total',
        actualModelLbl: 'Actual Model',
        ecoTitle: 'Auto-Discovered Local Ecosystem',
        caddyToggle: 'Open Caddy Studio',
        caddyHide: 'Hide Caddy Studio',
      },
    };

    function formatBytes(bytes) {
      const n = Number(bytes || 0);
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
      return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }

    function formatSpeed(bps) {
      const n = Number(bps || 0);
      if (n < 1024) return `${n} B/s`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB/s`;
      return `${(n / (1024 * 1024)).toFixed(2)} MB/s`;
    }

    function getLang(ctx, override) {
      if (override) {
        return String(override).toLowerCase().startsWith('en') ? 'en' : 'zh';
      }
      try {
        const loc = ctx?.get?.('locale') ?? ctx?.locale;
        const active =
          (typeof loc?.getLocale === 'function' ? loc.getLocale()?.active : undefined) ??
          (typeof loc?.getSnapshot === 'function' ? loc.getSnapshot()?.active : undefined) ??
          loc?.current ??
          loc?.locale ??
          (typeof navigator !== 'undefined' ? navigator.language : 'zh');
        return String(active || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';
      } catch {
        return 'zh';
      }
    }

    async function apiCall(path, method = 'GET', body = null) {
      const init = { method, signal: AbortSignal.timeout(25000) };
      if (method === 'POST') {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(body ?? {});
      }
      const res = await fetch(path, init);
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok && data.ok !== false) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    function NetHubIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('circle', { cx: 12, cy: 12, r: 3 }),
        h('circle', { cx: 12, cy: 4.5, r: 1.6 }),
        h('circle', { cx: 18.8, cy: 8.5, r: 1.6 }),
        h('circle', { cx: 18.8, cy: 15.5, r: 1.6 }),
        h('circle', { cx: 12, cy: 19.5, r: 1.6 }),
        h('circle', { cx: 5.2, cy: 15.5, r: 1.6 }),
        h('circle', { cx: 5.2, cy: 8.5, r: 1.6 }),
        h('path', { d: 'M12 6.2V9M12 15v2.8M6.8 9.4L9.4 10.7M17.2 9.4l-2.6 1.3M6.8 14.6l2.6-1.3M17.2 14.6l-2.6-1.3' })
      );
    }

    // =========================================================================
    // Linear / Vercel / Modern NOC Design System (Host-theme native)
    // =========================================================================
    const STYLES = `
.nh-root {
  box-sizing: border-box;
  height: 100%;
  overflow-y: auto;
  padding: calc(var(--dsh-frame-top-clearance, 14px) + 10px) 22px 36px calc(var(--dsh-frame-leading-clearance, 0px) + 22px);
  color: var(--dsw-alias-label-primary, #0f172a);
  font-family: var(--dsh-font-family-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 13px;
  line-height: 1.5;
  --nh-bg: rgba(255, 255, 255, 0.78);
  --nh-bg-elevated: rgba(255, 255, 255, 0.94);
  --nh-bg-subtle: rgba(15, 23, 42, 0.035);
  --nh-border: rgba(15, 23, 42, 0.10);
  --nh-border-strong: rgba(15, 23, 42, 0.18);
  --nh-ink: var(--dsw-alias-label-primary, #0f172a);
  --nh-muted: var(--dsw-alias-label-secondary, #64748b);
  --nh-primary-bg: #111827;
  --nh-primary-fg: #ffffff;
  --nh-accent: #4f46e5;
  --nh-ok: #059669;
  --nh-warn: #d97706;
  --nh-danger: #dc2626;
  --nh-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 8px 24px rgba(15, 23, 42, 0.04);
}
body[data-ds-dark-theme] .nh-root {
  --nh-bg: rgba(22, 25, 32, 0.80);
  --nh-bg-elevated: rgba(29, 33, 43, 0.94);
  --nh-bg-subtle: rgba(255, 255, 255, 0.045);
  --nh-border: rgba(255, 255, 255, 0.10);
  --nh-border-strong: rgba(255, 255, 255, 0.18);
  --nh-ink: var(--dsw-alias-label-primary, #f1f5f9);
  --nh-muted: var(--dsw-alias-label-secondary, #94a3b8);
  --nh-primary-bg: #f8fafc;
  --nh-primary-fg: #0f172a;
  --nh-accent: #818cf8;
  --nh-ok: #34d399;
  --nh-warn: #fbbf24;
  --nh-danger: #f87171;
  --nh-shadow: 0 2px 12px rgba(0, 0, 0, 0.28);
}
.nh-wrap { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }

/* Header & Segmented Navigation */
.nh-topbar {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
  padding: 12px 16px; border-radius: 14px;
  background: var(--nh-bg); border: 1px solid var(--nh-border);
  backdrop-filter: blur(20px) saturate(140%); box-shadow: var(--nh-shadow);
}
.nh-brand { display: flex; align-items: center; gap: 10px; }
.nh-logo-badge {
  width: 30px; height: 30px; border-radius: 9px;
  background: var(--nh-primary-bg); color: var(--nh-primary-fg);
  display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
}
.nh-title { margin: 0; font-size: 15.5px; font-weight: 700; letter-spacing: -0.015em; color: var(--nh-ink); }
.nh-sub { margin: 0; font-size: 11.5px; color: var(--nh-muted); }

.nh-seg {
  display: inline-flex; gap: 3px; padding: 3px; border-radius: 10px;
  background: var(--nh-bg-subtle); border: 1px solid var(--nh-border);
}
.nh-seg-btn {
  appearance: none; border: none; background: transparent; cursor: pointer;
  color: var(--nh-muted); padding: 6px 13px; border-radius: 7px;
  font-size: 12.5px; font-weight: 500; font-family: inherit;
  display: inline-flex; align-items: center; gap: 6px; transition: all 0.14s ease;
}
.nh-seg-btn:hover { color: var(--nh-ink); }
.nh-seg-btn[data-active="true"] {
  background: var(--nh-bg-elevated); color: var(--nh-ink); font-weight: 600;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.10);
}
.nh-seg-count {
  font-size: 10px; font-weight: 700; padding: 0 5px; height: 16px; line-height: 16px;
  border-radius: 999px; background: rgba(16, 185, 129, 0.15); color: var(--nh-ok);
  font-variant-numeric: tabular-nums;
}

/* Panels & Surfaces */
.nh-panel {
  border: 1px solid var(--nh-border); border-radius: 14px; padding: 15px 16px;
  background: var(--nh-bg); backdrop-filter: blur(20px) saturate(140%);
  box-shadow: var(--nh-shadow); display: flex; flex-direction: column; gap: 12px;
}
.nh-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.nh-panel-title { margin: 0; font-size: 13.5px; font-weight: 650; color: var(--nh-ink); display: inline-flex; align-items: center; gap: 7px; }
.nh-muted { font-size: 12px; color: var(--nh-muted); }
.nh-mono { font-family: var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-variant-numeric: tabular-nums; }

.nh-grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 14px; }
.nh-grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; }
.nh-grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }

.nh-metric {
  border: 1px solid var(--nh-border); border-radius: 11px; padding: 11px 13px;
  background: var(--nh-bg-elevated); display: flex; flex-direction: column; gap: 2px;
}
.nh-metric-lbl { font-size: 11px; font-weight: 500; color: var(--nh-muted); text-transform: uppercase; letter-spacing: 0.02em; }
.nh-metric-val { font-size: 19px; font-weight: 700; color: var(--nh-ink); font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }

/* Controls & Buttons */
.nh-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.nh-btn {
  appearance: none; cursor: pointer; font-family: inherit;
  border-radius: 8px; padding: 6px 12px; font-size: 12px; font-weight: 500;
  border: 1px solid var(--nh-border-strong); background: var(--nh-bg-elevated); color: var(--nh-ink);
  display: inline-flex; align-items: center; gap: 5px; transition: all 0.12s ease; white-space: nowrap;
}
.nh-btn:hover:not(:disabled) { border-color: var(--nh-ink); }
.nh-btn:disabled { opacity: 0.42; cursor: not-allowed; }
.nh-btn-xs { padding: 3px 8px; font-size: 11.5px; border-radius: 6px; }
.nh-btn-primary {
  background: var(--nh-primary-bg); color: var(--nh-primary-fg); border-color: transparent; font-weight: 600;
}
.nh-btn-primary:hover:not(:disabled) { opacity: 0.88; border-color: transparent; }
.nh-btn-accent {
  background: rgba(79, 70, 229, 0.12); color: var(--nh-accent); border-color: rgba(79, 70, 229, 0.28); font-weight: 600;
}
.nh-btn-accent:hover:not(:disabled) { background: rgba(79, 70, 229, 0.20); border-color: var(--nh-accent); }
.nh-btn-danger { color: var(--nh-danger); border-color: rgba(220, 38, 38, 0.28); }
.nh-btn-danger:hover:not(:disabled) { background: rgba(220, 38, 38, 0.10); border-color: var(--nh-danger); }

.nh-input {
  box-sizing: border-box; padding: 6px 10px; border-radius: 8px; font-size: 12.5px; font-family: inherit;
  border: 1px solid var(--nh-border-strong); background: var(--nh-bg-elevated); color: var(--nh-ink); outline: none;
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}
.nh-input:focus { border-color: var(--nh-ink); box-shadow: 0 0 0 3px rgba(15, 23, 42, 0.08); }
.nh-textarea {
  width: 100%; box-sizing: border-box; min-height: 145px; padding: 10px 12px; border-radius: 9px; font-size: 12px;
  font-family: var(--dsh-font-family-code, ui-monospace, Consolas, monospace);
  border: 1px solid var(--nh-border-strong); background: var(--nh-bg-elevated); color: var(--nh-ink); resize: vertical;
}

/* Custom Toggle Switch */
.nh-switch-wrap {
  appearance: none; border: none; background: transparent; padding: 2px 0; cursor: pointer;
  display: inline-flex; align-items: center; gap: 7px; color: var(--nh-ink); font-family: inherit; font-size: 12px;
}
.nh-switch-track {
  width: 30px; height: 17px; border-radius: 999px; background: rgba(148, 163, 184, 0.36);
  position: relative; transition: background-color 0.15s ease; display: inline-block;
}
.nh-switch-track[data-on="true"] { background: #10b981; }
.nh-switch-thumb {
  width: 13px; height: 13px; border-radius: 50%; background: #ffffff;
  position: absolute; top: 2px; left: 2px; transition: transform 0.15s ease;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
}
.nh-switch-track[data-on="true"] .nh-switch-thumb { transform: translateX(13px); }
.nh-switch-lbl { font-weight: 500; }

/* Status Badges & Chips */
.nh-pill {
  display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600;
  padding: 2px 8px; border-radius: 999px; white-space: nowrap; font-variant-numeric: tabular-nums;
}
.nh-pill-ok { background: rgba(16, 185, 129, 0.14); color: var(--nh-ok); }
.nh-pill-warn { background: rgba(245, 158, 11, 0.16); color: var(--nh-warn); }
.nh-pill-fail { background: rgba(239, 68, 68, 0.14); color: var(--nh-danger); }
.nh-pill-accent { background: rgba(79, 70, 229, 0.13); color: var(--nh-accent); }
.nh-pill-neutral { background: var(--nh-bg-subtle); color: var(--nh-muted); border: 1px solid var(--nh-border); }

.nh-dot { width: 6px; height: 6px; border-radius: 50%; display: inline-block; flex: 0 0 auto; }
.nh-dot-live { background: #10b981; box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.22); }
.nh-dot-off { background: #94a3b8; }

.nh-chip {
  appearance: none; cursor: pointer; border: 1px solid var(--nh-border);
  background: var(--nh-bg-elevated); color: var(--nh-ink); font-family: inherit;
  border-radius: 999px; padding: 3px 10px; font-size: 11.5px; transition: all 0.12s ease;
}
.nh-chip:hover { border-color: var(--nh-ink); }
.nh-chip[data-selected="true"] { background: var(--nh-primary-bg); color: var(--nh-primary-fg); border-color: transparent; }

/* Compact Data Tables */
.nh-table-wrap { width: 100%; overflow-x: auto; }
.nh-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.nh-table th, .nh-table td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--nh-border); vertical-align: middle; }
.nh-table th { color: var(--nh-muted); font-weight: 500; font-size: 11px; white-space: nowrap; }
.nh-table tr:last-child td { border-bottom: none; }
.nh-table tbody tr.nh-clickable { cursor: pointer; transition: background-color 0.1s ease; }
.nh-table tbody tr.nh-clickable:hover { background: var(--nh-bg-subtle); }
.nh-table tbody tr[data-selected="true"] { background: rgba(79, 70, 229, 0.09); }

/* Code & Inspector Drawer */
.nh-code {
  margin: 0; padding: 9px 11px; border-radius: 8px; overflow: auto; font-size: 11.5px; max-height: 220px;
  font-family: var(--dsh-font-family-code, ui-monospace, Consolas, monospace);
  background: var(--nh-bg-elevated); border: 1px solid var(--nh-border);
  white-space: pre-wrap; word-break: break-word; color: var(--nh-ink);
}
.nh-inspector-box {
  border: 1px solid var(--nh-border-strong); border-radius: 11px; padding: 12px 14px;
  background: var(--nh-bg-elevated); display: flex; flex-direction: column; gap: 10px;
}

/* Node Matrix */
.nh-node-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); gap: 7px; max-height: 240px; overflow-y: auto; padding-right: 2px; }
.nh-node {
  border: 1px solid var(--nh-border); border-radius: 9px; padding: 8px 10px;
  background: var(--nh-bg-elevated); cursor: pointer; text-align: left;
  display: flex; flex-direction: column; gap: 4px; transition: all 0.12s ease; color: var(--nh-ink);
}
.nh-node:hover { border-color: var(--nh-border-strong); transform: translateY(-1px); }
.nh-node[data-selected="true"] { border-color: var(--nh-ink); box-shadow: 0 0 0 1px var(--nh-ink) inset; }

/* Toast & Modal */
.nh-toast {
  padding: 9px 13px; border-radius: 10px; font-size: 12px;
  border: 1px solid var(--nh-border-strong); background: var(--nh-bg-elevated);
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
}
.nh-toast[data-kind="error"] { border-color: rgba(220, 38, 38, 0.35); color: var(--nh-danger); }
.nh-modal-mask {
  position: fixed; inset: 0; z-index: 9999; background: rgba(15, 23, 42, 0.45);
  backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; padding: 16px;
}
.nh-modal {
  width: min(520px, 95vw); max-height: 86vh; overflow-y: auto;
  border-radius: 16px; padding: 18px 20px; border: 1px solid var(--nh-border-strong);
  background: var(--nh-bg-elevated); color: var(--nh-ink);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.32); display: flex; flex-direction: column; gap: 12px;
}
.nh-field { display: flex; flex-direction: column; gap: 4px; }
.nh-field label { font-size: 11.5px; font-weight: 500; color: var(--nh-muted); }
`;

    function pillCls(kind) {
      if (kind === 'ok' || kind === 'pass' || kind === true) return 'nh-pill nh-pill-ok';
      if (kind === 'warn') return 'nh-pill nh-pill-warn';
      if (kind === 'fail' || kind === false) return 'nh-pill nh-pill-fail';
      if (kind === 'accent') return 'nh-pill nh-pill-accent';
      return 'nh-pill nh-pill-neutral';
    }

    function delayTone(ms) {
      if (!ms || ms <= 0) return 'neutral';
      if (ms < 300) return 'ok';
      if (ms < 800) return 'warn';
      return 'fail';
    }

    function createPanel(ctx, subscribeLocale, getActiveLocale) {
      return function NetHubPanel() {
        const [activeLocale, setActiveLocale] = useState(() => getActiveLocale());
        useEffect(() => subscribeLocale((next) => setActiveLocale(next)), []);
        const lang = getLang(ctx, activeLocale);
        const t = I18N[lang] || I18N.zh;
        const isZh = lang === 'zh';

        const [tab, setTab] = useState('ports');
        const [overview, setOverview] = useState(null);
        const [loading, setLoading] = useState(true);
        const [toast, setToast] = useState(null);
        const [copied, setCopied] = useState(null);
        const [busy, setBusy] = useState(false);

        // Modals
        const [settingsOpen, setSettingsOpen] = useState(false);
        const [settingsDraft, setSettingsDraft] = useState({});
        const [qrModal, setQrModal] = useState(null);

        // Tab 1: Ports + Multi-Line Share + Live HTTP/AI Inspector
        const [portData, setPortData] = useState(null);
        const [portBusy, setPortBusy] = useState(false);
        const [shareTargetPort, setShareTargetPort] = useState('');
        const [shareListenPort, setShareListenPort] = useState('0');
        const [shareRequireToken, setShareRequireToken] = useState(true);
        const [latestToken, setLatestToken] = useState(null);
        const [selectedShareId, setSelectedShareId] = useState(null);
        const [inspectedReq, setInspectedReq] = useState(null);
        const [confirmKillPid, setConfirmKillPid] = useState(null);

        // Tab 2: Mihomo Traffic Cockpit
        const [mihomo, setMihomo] = useState(null);
        const [mihomoAuto, setMihomoAuto] = useState(true);
        const [mihomoGroup, setMihomoGroup] = useState('');
        const [connFilter, setConnFilter] = useState('');
        const [nodeDelays, setNodeDelays] = useState({});
        const [batchBusy, setBatchBusy] = useState(false);
        const [speedHistory, setSpeedHistory] = useState([]);

        // Tab 3: Diagnostics & AI Lab
        const [xrayInput, setXrayInput] = useState('https://api.github.com');
        const [xrayResult, setXrayResult] = useState(null);
        const [xrayBusy, setXrayBusy] = useState(false);
        const [syncTargets, setSyncTargets] = useState({ git: true, npm: true, pnpm: false, pip: false });
        const [aiUrl, setAiUrl] = useState('');
        const [aiKey, setAiKey] = useState('');
        const [aiModel, setAiModel] = useState('');
        const [aiResult, setAiResult] = useState(null);
        const [aiBench, setAiBench] = useState(null);
        const [aiBusy, setAiBusy] = useState(false);
        const [aiBenchBusy, setAiBenchBusy] = useState(false);
        const [showCaddy, setShowCaddy] = useState(false);
        const [caddyListen, setCaddyListen] = useState(':8088');
        const [caddyText, setCaddyText] = useState('');
        const [caddyDirty, setCaddyDirty] = useState(false);

        const notify = useCallback((msg, kind = 'info') => setToast({ msg, kind }), []);

        const copyText = useCallback((key, text) => {
          if (!text) return;
          navigator.clipboard?.writeText(text).then(() => {
            setCopied(key);
            setTimeout(() => setCopied((cur) => (cur === key ? null : cur)), 1500);
          }).catch(() => {});
        }, []);

        useEffect(() => {
          const onKey = (e) => {
            if (e.key === 'Escape') {
              setSettingsOpen(false);
              setQrModal(null);
            }
          };
          window.addEventListener('keydown', onKey);
          return () => window.removeEventListener('keydown', onKey);
        }, []);

        const refreshPorts = useCallback(async () => {
          setPortBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/ports', 'GET');
            setPortData(res);
            setShareTargetPort((prev) => {
              if (prev) return prev;
              const firstGood = (res.ports || []).find((p) => p.category === 'ai' || p.category === 'dev') || res.ports?.[0];
              return firstGood ? String(firstGood.port) : '3000';
            });
            if (res.shares?.length > 0) {
              setSelectedShareId((prev) => (prev && res.shares.some((s) => s.id === prev) ? prev : res.shares[0].id));
            }
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setPortBusy(false);
          }
        }, [notify]);

        const loadOverview = useCallback(async () => {
          setLoading(true);
          try {
            const data = await apiCall('api/dsh-net-hub/overview', 'GET');
            setOverview(data);
            if (data?.mihomoLive?.available) {
              setMihomo(data.mihomoLive);
              setMihomoGroup((prev) => prev || data.mihomoLive.groups?.[0]?.name || '');
            }
            if (!caddyDirty && data?.caddy?.caddyfile) setCaddyText(data.caddy.caddyfile);
            setAiUrl((prev) => {
              if (prev) return prev;
              const running = data?.aiLocal?.endpoints?.find((e) => e.running);
              return running ? running.baseUrl : 'http://127.0.0.1:11434/v1';
            });
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setLoading(false);
          }
        }, [caddyDirty, notify]);

        useEffect(() => {
          loadOverview();
          refreshPorts();
        }, [loadOverview, refreshPorts]);

        // Poll active share inspector logs every 2.5s when shares are running on Tab 1
        const activeShares = portData?.shares || overview?.shares || [];
        const activeTunnels = portData?.tunnels || overview?.lines?.cloudflared?.tunnels || [];
        useEffect(() => {
          if (tab !== 'ports' || activeShares.length === 0) return;
          const timer = setInterval(() => {
            apiCall('api/dsh-net-hub/ports', 'GET').then(setPortData).catch(() => {});
          }, 2500);
          return () => clearInterval(timer);
        }, [tab, activeShares.length]);

        // Poll Mihomo live speed + connections every 2s on Cockpit tab
        const refreshMihomo = useCallback(async () => {
          try {
            const q = connFilter ? `?q=${encodeURIComponent(connFilter)}` : '';
            const res = await apiCall(`api/dsh-net-hub/mihomo/live${q}`, 'GET');
            setMihomo(res);
            if (res?.available) {
              setMihomoGroup((prev) => prev || res.groups?.[0]?.name || '');
              setSpeedHistory((prev) => {
                const next = [...prev, { down: res.traffic?.downloadBps || 0, up: res.traffic?.uploadBps || 0 }];
                return next.slice(-40);
              });
            }
          } catch {}
        }, [connFilter]);

        useEffect(() => {
          if (tab !== 'cockpit') return;
          refreshMihomo();
          if (!mihomoAuto) return;
          const timer = setInterval(refreshMihomo, 2000);
          return () => clearInterval(timer);
        }, [tab, mihomoAuto, refreshMihomo]);

        // --- Actions ---
        const openSettings = useCallback(async () => {
          try {
            const res = await apiCall('api/dsh-net-hub/settings', 'GET');
            if (res.ok) {
              setSettingsDraft({
                ...res.settings,
                intranetDomainsText: (res.settings.intranetDomains || []).join(', '),
              });
              setSettingsOpen(true);
            }
          } catch (err) { notify(String(err), 'error'); }
        }, [notify]);

        const saveSettings = useCallback(async () => {
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/settings', 'POST', {
              clashConfigDir: settingsDraft.clashConfigDir || '',
              v2raynDir: settingsDraft.v2raynDir || '',
              caddyBinary: settingsDraft.caddyBinary || '',
              caddyAdminUrl: settingsDraft.caddyAdminUrl || 'http://127.0.0.1:2019',
              cloudflaredBinary: settingsDraft.cloudflaredBinary || '',
              loomgatePort: Number(settingsDraft.loomgatePort || 8787),
              antigravityPort: Number(settingsDraft.antigravityPort || 8045),
              intranetDomains: settingsDraft.intranetDomainsText || '',
              intranetProbeHost: settingsDraft.intranetProbeHost || '',
              intranetProbePort: Number(settingsDraft.intranetProbePort || 443),
            });
            if (res.ok) {
              setSettingsOpen(false);
              notify(isZh ? `设置已保存` : 'Settings saved');
              await loadOverview();
              await refreshPorts();
            } else {
              notify(res.error || 'Save failed', 'error');
            }
          } finally { setBusy(false); }
        }, [settingsDraft, isZh, loadOverview, refreshPorts, notify]);

        const startShare = useCallback(async (portOverride, labelOverride) => {
          const p = Number(portOverride ?? shareTargetPort);
          if (!p) return;
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/share/create', 'POST', {
              targetPort: p,
              listenPort: Number(shareListenPort || 0),
              label: labelOverride || `:${p}`,
              requireToken: shareRequireToken,
            });
            if (res.ok) {
              setSelectedShareId(res.share.id);
              setLatestToken(res.accessToken ? { id: res.share.id, token: res.accessToken } : null);
              notify(isZh ? `抓包共享已启动 :${res.share.listenPort} → 127.0.0.1:${p}` : `Share live :${res.share.listenPort} → 127.0.0.1:${p}`);
              await refreshPorts();
            } else {
              notify(res.error || 'Failed', 'error');
            }
          } finally { setBusy(false); }
        }, [shareTargetPort, shareListenPort, shareRequireToken, isZh, refreshPorts, notify]);

        const stopShare = useCallback(async (id) => {
          setBusy(true);
          try {
            await apiCall('api/dsh-net-hub/share/stop', 'POST', { id });
            if (inspectedReq?.shareId === id) setInspectedReq(null);
            await refreshPorts();
          } finally { setBusy(false); }
        }, [inspectedReq, refreshPorts]);

        const startTunnel = useCallback(async ({ shareId, targetPort, label }) => {
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/tunnel/start', 'POST', {
              shareId, targetPort, label, protectWithToken: shareRequireToken,
            });
            if (res.ok) {
              if (res.accessToken) setLatestToken({ id: res.tunnel.id, token: res.accessToken });
              if (res.createdShare?.id) setSelectedShareId(res.createdShare.id);
              notify(isZh ? `公网 HTTPS 已就绪：${res.tunnel.publicUrl}` : `Public HTTPS live: ${res.tunnel.publicUrl}`);
              await refreshPorts();
            } else {
              notify(res.installHint ? `${res.error} (${res.installHint})` : res.error || 'Tunnel failed', 'error');
            }
          } finally { setBusy(false); }
        }, [shareRequireToken, isZh, refreshPorts, notify]);

        const stopTunnel = useCallback(async (id) => {
          setBusy(true);
          try {
            await apiCall('api/dsh-net-hub/tunnel/stop', 'POST', { id });
            await refreshPorts();
          } finally { setBusy(false); }
        }, [refreshPorts]);

        const inspectRequest = useCallback(async (shareId, reqId) => {
          try {
            const res = await apiCall(`api/dsh-net-hub/share/inspect?shareId=${encodeURIComponent(shareId)}&reqId=${encodeURIComponent(reqId)}`, 'GET');
            if (res.ok) setInspectedReq({ shareId, ...res.detail });
          } catch (err) { notify(String(err), 'error'); }
        }, [notify]);

        const replayRequest = useCallback(async (shareId, reqId) => {
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/share/replay', 'POST', { shareId, reqId });
            notify(res.ok ? `Replay HTTP ${res.status} (${res.latencyMs}ms)` : res.error || 'Replay failed', res.ok ? 'info' : 'error');
            await refreshPorts();
          } finally { setBusy(false); }
        }, [refreshPorts, notify]);

        const killPort = useCallback(async (pid, processName) => {
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/ports/kill', 'POST', { pid, processName });
            setConfirmKillPid(null);
            notify(res.ok ? (isZh ? `已结束进程 ${processName} (${pid})` : `Terminated ${processName} (${pid})`) : res.error || 'Failed', res.ok ? 'info' : 'error');
            if (res.ok) setTimeout(refreshPorts, 400);
          } finally { setBusy(false); }
        }, [isZh, refreshPorts, notify]);

        const mihomoOp = useCallback(async (payload, msg) => {
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/mihomo/control', 'POST', payload);
            if (res.ok) {
              if (msg) notify(msg);
              if (payload.op === 'test_delay') {
                setNodeDelays((prev) => ({ ...prev, [payload.proxyName]: res.delay }));
              } else {
                await refreshMihomo();
              }
            } else {
              notify(res.error || 'Mihomo failed', 'error');
            }
          } finally { setBusy(false); }
        }, [notify, refreshMihomo]);

        const batchTestFastest = useCallback(async (groupName) => {
          if (!groupName) return;
          setBatchBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/mihomo/control', 'POST', {
              op: 'batch_test', group: groupName, autoSelectFastest: true,
            });
            if (res.ok) {
              setNodeDelays((prev) => ({ ...prev, ...(res.delays || {}) }));
              notify(
                res.fastest
                  ? (isZh ? `测速完成 (${res.reachableCount}/${res.testedCount})，已切换最快节点：${res.fastest.node} (${res.fastest.delay}ms)` : `Fastest: ${res.fastest.node} (${res.fastest.delay}ms)`)
                  : (isZh ? '未找到可用节点' : 'No reachable node'),
                res.fastest ? 'info' : 'error'
              );
              await refreshMihomo();
            } else {
              notify(res.error || 'Batch test failed', 'error');
            }
          } finally { setBatchBusy(false); }
        }, [isZh, refreshMihomo, notify]);

        const runXRay = useCallback(async (override) => {
          const target = (override ?? xrayInput).trim();
          if (!target) return;
          if (override) setXrayInput(override);
          setXrayBusy(true);
          try {
            setXrayResult(await apiCall('api/dsh-net-hub/xray', 'POST', { target }));
          } catch (err) { notify(String(err), 'error'); }
          finally { setXrayBusy(false); }
        }, [xrayInput, notify]);

        const syncDevProxy = useCallback(async (mode) => {
          const targets = Object.entries(syncTargets).filter(([, v]) => v).map(([k]) => k);
          if (!targets.length) return;
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/dev-proxy/sync', 'POST', { mode, targets });
            notify(res.ok ? (mode === 'sync' ? `${targets.join(', ')} → ${res.proxyUrl}` : `Cleared ${targets.join(', ')}`) : res.error, res.ok ? 'info' : 'error');
            await loadOverview();
          } finally { setBusy(false); }
        }, [syncTargets, loadOverview, notify]);

        const runAiProbe = useCallback(async (overrideUrl) => {
          const u = (overrideUrl ?? aiUrl).trim();
          if (!u) return;
          if (overrideUrl) setAiUrl(overrideUrl);
          setAiBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/ai/probe', 'POST', { baseUrl: u, apiKey: aiKey });
            setAiResult(res);
            if (res.models?.length && !aiModel) setAiModel(res.models[0]);
          } catch (err) { notify(String(err), 'error'); }
          finally { setAiBusy(false); }
        }, [aiUrl, aiKey, aiModel, notify]);

        const runAiBenchmark = useCallback(async () => {
          if (!aiUrl.trim() || !aiModel.trim()) return;
          setAiBenchBusy(true);
          try {
            setAiBench(await apiCall('api/dsh-net-hub/ai/benchmark', 'POST', { baseUrl: aiUrl.trim(), model: aiModel.trim(), apiKey: aiKey }));
          } catch (err) { notify(String(err), 'error'); }
          finally { setAiBenchBusy(false); }
        }, [aiUrl, aiModel, aiKey, notify]);

        const eco = overview?.ecosystemAvailable || {};
        const cfStatus = portData?.lines?.cloudflared || overview?.lines?.cloudflared || null;
        const selectedShare = activeShares.find((s) => s.id === selectedShareId) || activeShares[0] || null;
        const selectedGroupObj = useMemo(
          () => (mihomo?.groups || []).find((g) => g.name === mihomoGroup) || mihomo?.groups?.[0] || null,
          [mihomo, mihomoGroup]
        );

        const navTabs = useMemo(() => {
          const list = [
            { id: 'ports', label: t.tabPorts, badge: activeShares.length + activeTunnels.length || null },
          ];
          if (eco.mihomoLive) {
            list.push({ id: 'cockpit', label: t.tabCockpit, badge: mihomo?.traffic?.activeConnections || null });
          }
          list.push({ id: 'tools', label: t.tabTools, badge: null });
          return list;
        }, [t.tabPorts, t.tabCockpit, t.tabTools, activeShares.length, activeTunnels.length, eco.mihomoLive, mihomo?.traffic?.activeConnections]);

        const xrayPresets = useMemo(() => {
          const list = [
            ['GitHub', 'https://api.github.com'],
            ['DeepSeek', 'https://api.deepseek.com'],
            ['PyPI', 'https://pypi.org'],
            ['npm', 'https://registry.npmjs.org'],
            ['Google', 'https://www.google.com'],
          ];
          const host = overview?.settings?.intranetProbeHost;
          const port = overview?.settings?.intranetProbePort || 443;
          if (host) {
            list.push([host, /^https?:\/\//i.test(host) ? host : `https://${host}${port === 443 ? '' : `:${port}`}`]);
          }
          return list;
        }, [overview?.settings]);

        return h('div', { className: 'nh-root' },
          h('style', null, STYLES),
          h('div', { className: 'nh-wrap' },
            // ===== TOP COMMAND BAR =====
            h('div', { className: 'nh-topbar' },
              h('div', { className: 'nh-brand' },
                h('div', { className: 'nh-logo-badge' }, h(NetHubIcon)),
                h('div', null,
                  h('h1', { className: 'nh-title' }, t.title),
                  h('p', { className: 'nh-sub' }, t.subtitle)
                )
              ),
              h('div', { className: 'nh-seg', role: 'tablist' },
                navTabs.map((tb) =>
                  h('button', {
                    key: tb.id,
                    role: 'tab',
                    'aria-selected': tab === tb.id,
                    'data-active': String(tab === tb.id),
                    className: 'nh-seg-btn',
                    onClick: () => setTab(tb.id),
                  }, tb.label, tb.badge ? h('span', { className: 'nh-seg-count' }, String(tb.badge)) : null)
                )
              ),
              h('div', { className: 'nh-row' },
                overview?.summary?.detectedProxyUrl &&
                  h('span', { className: pillCls('ok') }, h('span', { className: 'nh-dot nh-dot-live' }), overview.summary.detectedProxyUrl.replace('http://', '')),
                cfStatus?.installed &&
                  h('span', { className: pillCls('accent') }, `CF ${cfStatus.version || ''}`),
                overview?.summary?.tailscaleIp &&
                  h('span', { className: pillCls('neutral') }, `TS ${overview.summary.tailscaleIp}`),
                h('button', { className: 'nh-btn nh-btn-xs', onClick: openSettings }, `⚙ ${t.settings}`),
                h('button', { className: 'nh-btn nh-btn-xs', disabled: loading, onClick: () => { loadOverview(); refreshPorts(); } }, loading ? t.refreshing : t.refresh)
              )
            ),

            toast &&
              h('div', { className: 'nh-toast', 'data-kind': toast.kind },
                h('span', null, toast.msg),
                h('button', { className: 'nh-btn nh-btn-xs', onClick: () => setToast(null) }, '×')
              ),

            // ==================== TAB 1: PORTS, PUBLIC TUNNELS & LIVE INSPECTOR ====================
            tab === 'ports' &&
              h(React.Fragment, null,
                // Quick Share & Tunnel Launcher
                h('div', { className: 'nh-panel' },
                  h('div', { className: 'nh-panel-head' },
                    h('h2', { className: 'nh-panel-title' }, t.quickShareTitle),
                    h('span', { className: pillCls(cfStatus?.installed ? 'ok' : 'neutral') },
                      h('span', { className: cfStatus?.installed ? 'nh-dot nh-dot-live' : 'nh-dot nh-dot-off' }),
                      cfStatus?.installed ? `${t.cfReady} (${cfStatus.version || 'OK'})` : t.cfMissing
                    )
                  ),
                  h('div', { className: 'nh-row' },
                    h('span', { className: 'nh-muted' }, t.targetPort),
                    h('input', { className: 'nh-input nh-mono', style: { width: 88 }, value: shareTargetPort, onChange: (e) => setShareTargetPort(e.target.value), placeholder: '3000' }),
                    h('span', { className: 'nh-muted' }, t.listenPort),
                    h('input', { className: 'nh-input nh-mono', style: { width: 84 }, value: shareListenPort, onChange: (e) => setShareListenPort(e.target.value), placeholder: t.autoPort }),
                    h(Switch, { checked: shareRequireToken, onChange: setShareRequireToken, label: t.tokenGuard }),
                    h('button', { className: 'nh-btn nh-btn-primary', disabled: busy || !shareTargetPort, onClick: () => startShare() }, t.startLanShare),
                    h('button', {
                      className: 'nh-btn nh-btn-accent',
                      disabled: busy || !shareTargetPort,
                      onClick: () => startTunnel({ targetPort: Number(shareTargetPort), label: `:${shareTargetPort}` }),
                    }, t.startPublicTunnel)
                  ),
                  latestToken &&
                    h('div', { className: 'nh-toast' },
                      h('span', { className: 'nh-mono' }, `Bearer ${latestToken.token}`),
                      h('button', { className: 'nh-btn nh-btn-xs', onClick: () => copyText('tok', latestToken.token) }, copied === 'tok' ? `✓ ${t.copied}` : t.copy)
                    )
                ),

                // Active Channels + Live HTTP/AI Traffic Inspector
                h('div', { className: 'nh-panel' },
                  h('div', { className: 'nh-panel-head' },
                    h('h2', { className: 'nh-panel-title' }, t.activeChannels),
                    selectedShare &&
                      h('div', { className: 'nh-row' },
                        activeShares.map((s) =>
                          h('button', {
                            key: s.id,
                            className: 'nh-chip nh-mono',
                            'data-selected': String(selectedShare.id === s.id),
                            onClick: () => { setSelectedShareId(s.id); setInspectedReq(null); },
                          }, `${s.label} (:${s.listenPort}) · ${s.requestCount}`)
                        ),
                        h('button', {
                          className: 'nh-btn nh-btn-xs',
                          onClick: async () => {
                            await apiCall('api/dsh-net-hub/share/clear-logs', 'POST', { id: selectedShare.id });
                            setInspectedReq(null);
                            refreshPorts();
                          },
                        }, t.clearLogs)
                      )
                  ),

                  // Public Cloudflare Tunnels Strip
                  activeTunnels.length > 0 &&
                    activeTunnels.map((tn) =>
                      h('div', { key: tn.id, className: 'nh-toast' },
                        h('div', { className: 'nh-row' },
                          h('span', { className: 'nh-dot nh-dot-live' }),
                          h('strong', null, `HTTPS · ${tn.label}`),
                          h('span', { className: 'nh-mono', style: { fontSize: 12 } }, tn.publicUrl)
                        ),
                        h('div', { className: 'nh-row' },
                          h('button', { className: 'nh-btn nh-btn-xs', onClick: () => copyText(`cf-${tn.id}`, tn.publicUrl) }, copied === `cf-${tn.id}` ? '✓' : t.copy),
                          h('button', { className: 'nh-btn nh-btn-xs', onClick: () => setQrModal({ title: tn.label, url: tn.publicUrl }) }, t.qrCode),
                          h('button', { className: 'nh-btn nh-btn-danger nh-btn-xs', disabled: busy, onClick: () => stopTunnel(tn.id) }, t.stop)
                        )
                      )
                    ),

                  !selectedShare
                    ? h('div', { className: 'nh-muted' }, t.noActiveShares)
                    : h(React.Fragment, null,
                        // Selected share control bar
                        h('div', { className: 'nh-metric', style: { gap: 8 } },
                          h('div', { className: 'nh-panel-head' },
                            h('div', { className: 'nh-row' },
                              h('span', { className: 'nh-dot nh-dot-live' }),
                              h('strong', { className: 'nh-mono' }, `:${selectedShare.listenPort} → 127.0.0.1:${selectedShare.targetPort}`),
                              selectedShare.requireToken && h('span', { className: pillCls('accent') }, t.tokenGuard),
                              h('span', { className: pillCls('neutral') }, `↓${formatBytes(selectedShare.totalBytesOut)} · ↑${formatBytes(selectedShare.totalBytesIn)}`)
                            ),
                            h('div', { className: 'nh-row' },
                              selectedShare.urls?.tailscale && h('button', { className: 'nh-btn nh-btn-xs', onClick: () => copyText('s-ts', selectedShare.urls.tailscale) }, copied === 's-ts' ? '✓' : 'Tailscale'),
                              selectedShare.urls?.lan && h('button', { className: 'nh-btn nh-btn-xs', onClick: () => copyText('s-lan', selectedShare.urls.lan) }, copied === 's-lan' ? '✓' : 'LAN'),
                              h('button', { className: 'nh-btn nh-btn-xs', onClick: () => setQrModal({ title: selectedShare.label, url: selectedShare.urls?.tailscale || selectedShare.urls?.lan || selectedShare.urls?.local }) }, t.qrCode),
                              cfStatus?.installed && h('button', { className: 'nh-btn nh-btn-accent nh-btn-xs', disabled: busy, onClick: () => startTunnel({ shareId: selectedShare.id, label: selectedShare.label }) }, t.addTunnel),
                              h('button', {
                                className: 'nh-btn nh-btn-xs',
                                disabled: busy,
                                onClick: async () => {
                                  const r = await apiCall('api/dsh-net-hub/share/test', 'POST', { id: selectedShare.id, path: '/v1/models' });
                                  notify(r.ok ? `HTTP ${r.status} (${r.latencyMs}ms)` : r.error, r.ok ? 'info' : 'error');
                                  refreshPorts();
                                },
                              }, t.testLive),
                              h('button', { className: 'nh-btn nh-btn-danger nh-btn-xs', disabled: busy, onClick: () => stopShare(selectedShare.id) }, t.stop)
                            )
                          )
                        ),

                        // Live captured request table
                        (selectedShare.recentLogs || []).length === 0
                          ? h('div', { className: 'nh-muted', style: { padding: '8px 2px' } }, t.inspectorEmpty)
                          : h('div', { className: 'nh-table-wrap' },
                              h('table', { className: 'nh-table' },
                                h('thead', null, h('tr', null,
                                  h('th', null, t.colTime), h('th', null, t.colMethod), h('th', null, t.colPath),
                                  h('th', null, t.colStatus), h('th', null, t.colTtft), h('th', null, t.colSize)
                                )),
                                h('tbody', null,
                                  selectedShare.recentLogs.slice().reverse().slice(0, 20).map((log) =>
                                    h('tr', {
                                      key: log.reqId,
                                      className: 'nh-clickable',
                                      'data-selected': String(inspectedReq?.reqId === log.reqId),
                                      onClick: () => inspectRequest(selectedShare.id, log.reqId),
                                    },
                                      h('td', { className: 'nh-mono nh-muted' }, log.at.slice(11, 19)),
                                      h('td', { className: 'nh-mono', style: { fontWeight: 600 } }, log.method),
                                      h('td', { className: 'nh-mono' }, log.path, log.isStream && h('span', { className: pillCls('accent'), style: { marginLeft: 6 } }, 'SSE')),
                                      h('td', null, h('span', { className: pillCls(log.status < 300 ? 'ok' : log.status < 500 ? 'warn' : 'fail') }, String(log.status))),
                                      h('td', { className: 'nh-mono nh-muted' }, `${log.ttftMs}ms / ${log.latencyMs}ms`),
                                      h('td', { className: 'nh-mono nh-muted' }, formatBytes(log.resBytes))
                                    )
                                  )
                                )
                              )
                            ),

                        // Request / Response Inspector Detail Drawer
                        inspectedReq &&
                          h('div', { className: 'nh-inspector-box' },
                            h('div', { className: 'nh-panel-head' },
                              h('div', { className: 'nh-row' },
                                h('strong', null, t.reqDetailTitle),
                                h('span', { className: 'nh-mono nh-muted' }, `${inspectedReq.method} ${inspectedReq.rawUrl}`),
                                h('span', { className: pillCls(inspectedReq.status < 300 ? 'ok' : 'warn') }, `HTTP ${inspectedReq.status}`)
                              ),
                              h('div', { className: 'nh-row' },
                                h('button', { className: 'nh-btn nh-btn-primary nh-btn-xs', disabled: busy, onClick: () => replayRequest(inspectedReq.shareId, inspectedReq.reqId) }, t.replayBtn),
                                h('button', { className: 'nh-btn nh-btn-xs', onClick: () => setInspectedReq(null) }, '×')
                              )
                            ),
                            h('div', { className: 'nh-grid-2' },
                              h('div', { className: 'nh-field' },
                                h('label', null, `${t.reqHeaders} & ${t.reqBody}`),
                                h('pre', { className: 'nh-code' }, JSON.stringify(inspectedReq.reqHeaders, null, 2) + (inspectedReq.reqBodyPreview ? `\n\n${inspectedReq.reqBodyPreview}` : ''))
                              ),
                              h('div', { className: 'nh-field' },
                                h('label', null, `${t.resHeaders} & ${t.resBody}`),
                                h('pre', { className: 'nh-code' }, JSON.stringify(inspectedReq.resHeaders, null, 2) + (inspectedReq.resBodyPreview ? `\n\n${inspectedReq.resBodyPreview}` : ''))
                              )
                            )
                          )
                      )
                ),

                // Listening Port Radar (with Open + Share + Tunnel + Safe Kill PID)
                h('div', { className: 'nh-panel' },
                  h('div', { className: 'nh-panel-head' },
                    h('h2', { className: 'nh-panel-title' }, `${t.radarTitle} (${portData?.total ?? '…'})`),
                    h('button', { className: 'nh-btn nh-btn-xs', disabled: portBusy, onClick: refreshPorts }, portBusy ? t.scanning : t.rescan)
                  ),
                  h('div', { className: 'nh-table-wrap' },
                    h('table', { className: 'nh-table' },
                      h('thead', null, h('tr', null,
                        h('th', null, t.colPort), h('th', null, t.colService), h('th', null, t.colProcess),
                        h('th', null, t.colScope), h('th', null, t.colActions)
                      )),
                      h('tbody', null,
                        (portData?.ports || []).map((p) =>
                          h('tr', { key: `${p.port}-${p.pid}` },
                            h('td', { className: 'nh-mono', style: { fontWeight: 700 } }, `:${p.port}`),
                            h('td', null,
                              h('span', { className: pillCls(p.category === 'ai' ? 'accent' : p.category === 'proxy' ? 'warn' : 'neutral'), style: { marginRight: 6 } }, p.category.toUpperCase()),
                              p.tag
                            ),
                            h('td', { className: 'nh-mono nh-muted' }, `${p.process} (${p.pid})`),
                            h('td', null, h('span', { className: pillCls(p.scope === 'lan' ? 'ok' : 'neutral') }, p.scope === 'lan' ? t.scopeLan : t.scopeLoopback)),
                            h('td', null,
                              h('div', { className: 'nh-row' },
                                h('a', {
                                  href: `http://127.0.0.1:${p.port}`,
                                  target: '_blank',
                                  rel: 'noreferrer',
                                  className: 'nh-btn nh-btn-xs',
                                  style: { textDecoration: 'none' },
                                }, t.openBrowser),
                                h('button', { className: 'nh-btn nh-btn-xs', disabled: busy, onClick: () => startShare(p.port, p.tag) }, t.shareBtn),
                                cfStatus?.installed && h('button', { className: 'nh-btn nh-btn-accent nh-btn-xs', disabled: busy, onClick: () => startTunnel({ targetPort: p.port, label: p.tag }) }, t.tunnelBtn),
                                confirmKillPid === p.pid
                                  ? h('button', { className: 'nh-btn nh-btn-danger nh-btn-xs', disabled: busy, onClick: () => killPort(p.pid, p.process) }, t.killConfirm)
                                  : h('button', {
                                      className: 'nh-btn nh-btn-danger nh-btn-xs',
                                      disabled: busy,
                                      onClick: () => {
                                        setConfirmKillPid(p.pid);
                                        setTimeout(() => setConfirmKillPid((cur) => (cur === p.pid ? null : cur)), 3500);
                                      },
                                    }, t.killBtn)
                              )
                            )
                          )
                        )
                      )
                    )
                  )
                )
              ),

            // ==================== TAB 2: MIHOMO TRAFFIC COCKPIT ====================
            tab === 'cockpit' &&
              mihomo?.available &&
              h(React.Fragment, null,
                // Live SVG Sparkline + Key Metrics + Mode Switcher
                h('div', { className: 'nh-panel' },
                  h('div', { className: 'nh-grid-2', style: { alignItems: 'center' } },
                    h('div', null,
                      h('div', { className: 'nh-row', style: { marginBottom: 6, justifyContent: 'space-between' } },
                        h('div', { className: 'nh-row' },
                          h('span', { className: 'nh-mono', style: { fontWeight: 700, color: '#10b981', fontSize: 15 } }, `↓ ${formatSpeed(mihomo.traffic?.downloadBps)}`),
                          h('span', { className: 'nh-mono', style: { fontWeight: 600, color: '#6366f1', fontSize: 13 } }, `↑ ${formatSpeed(mihomo.traffic?.uploadBps)}`)
                        ),
                        h(Switch, { checked: mihomoAuto, onChange: setMihomoAuto, label: t.autoRefresh })
                      ),
                      h(TrafficSparkline, { history: speedHistory, height: 84 })
                    ),
                    h('div', { className: 'nh-grid-2', style: { gridTemplateColumns: '1fr 1fr', gap: 8 } },
                      h('div', { className: 'nh-metric' },
                        h('span', { className: 'nh-metric-lbl' }, t.totalTraffic),
                        h('span', { className: 'nh-metric-val' }, formatBytes(mihomo.traffic?.downloadTotal)),
                        h('span', { className: 'nh-muted nh-mono' }, `↑ ${formatBytes(mihomo.traffic?.uploadTotal)}`)
                      ),
                      h('div', { className: 'nh-metric' },
                        h('span', { className: 'nh-metric-lbl' }, t.activeConns),
                        h('span', { className: 'nh-metric-val' }, String(mihomo.traffic?.activeConnections ?? 0)),
                        h('span', { className: 'nh-muted nh-mono' }, `TUN=${mihomo.tunEnabled ? mihomo.tunDevice || 'ON' : 'OFF'} · :${mihomo.mixedPort}`)
                      ),
                      h('div', { className: 'nh-metric', style: { gridColumn: '1 / -1' } },
                        h('div', { className: 'nh-panel-head' },
                          h('span', { className: 'nh-metric-lbl' }, t.proxyMode),
                          h('div', { className: 'nh-seg' },
                            [['rule', t.modeRule], ['global', t.modeGlobal], ['direct', t.modeDirect]].map(([m, lbl]) =>
                              h('button', {
                                key: m,
                                className: 'nh-seg-btn',
                                style: { padding: '4px 12px', fontSize: 12 },
                                'data-active': String(mihomo.mode === m),
                                disabled: busy,
                                onClick: () => mihomoOp({ op: 'set_mode', mode: m }, `${t.proxyMode} → ${lbl}`),
                              }, lbl)
                            )
                          )
                        )
                      )
                    )
                  )
                ),

                // Node Matrix + One-Click Batch Test & Auto-Fastest
                selectedGroupObj &&
                  h('div', { className: 'nh-panel' },
                    h('div', { className: 'nh-panel-head' },
                      h('div', { className: 'nh-row' },
                        h('h2', { className: 'nh-panel-title' }, t.nodeMatrix),
                        (mihomo.groups || []).map((g) =>
                          h('button', {
                            key: g.name,
                            className: 'nh-chip',
                            'data-selected': String(selectedGroupObj.name === g.name),
                            onClick: () => setMihomoGroup(g.name),
                          }, `${g.name} · ${g.now}`)
                        )
                      ),
                      h('button', {
                        className: 'nh-btn nh-btn-primary nh-btn-xs',
                        disabled: batchBusy,
                        onClick: () => batchTestFastest(selectedGroupObj.name),
                      }, batchBusy ? t.testingAll : t.batchTestFastest)
                    ),
                    h('div', { className: 'nh-node-grid' },
                      (selectedGroupObj.nodes || []).map((n) => {
                        const d = nodeDelays[n.name] !== undefined ? nodeDelays[n.name] : n.delay;
                        return h('div', {
                          key: n.name,
                          className: 'nh-node',
                          'data-selected': String(selectedGroupObj.now === n.name),
                          onClick: () => mihomoOp({ op: 'select_proxy', group: selectedGroupObj.name, node: n.name }, `${selectedGroupObj.name} → ${n.name}`),
                        },
                          h('div', { style: { fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: n.name }, n.name),
                          h('div', { className: 'nh-panel-head' },
                            h('span', { className: 'nh-muted', style: { fontSize: 11 } }, n.type),
                            h('button', {
                              className: pillCls(delayTone(d)),
                              style: { border: 'none', cursor: 'pointer' },
                              onClick: (e) => { e.stopPropagation(); mihomoOp({ op: 'test_delay', proxyName: n.name }); },
                            }, d ? `${d}ms` : t.ping)
                          )
                        );
                      })
                    )
                  ),

                // Live Connections Tracker
                h('div', { className: 'nh-panel' },
                  h('div', { className: 'nh-panel-head' },
                    h('h2', { className: 'nh-panel-title' }, `${t.liveConns} (${mihomo.filteredConnectionCount ?? 0})`),
                    h('div', { className: 'nh-row' },
                      h('input', { className: 'nh-input', style: { width: 210, padding: '4px 9px', fontSize: 12 }, value: connFilter, onChange: (e) => setConnFilter(e.target.value), placeholder: t.filterPlaceholder }),
                      h('button', { className: 'nh-btn nh-btn-danger nh-btn-xs', disabled: busy, onClick: () => mihomoOp({ op: 'close_connection', connectionId: 'all' }, t.closeAllConns) }, t.closeAllConns)
                    )
                  ),
                  h('div', { className: 'nh-table-wrap' },
                    h('table', { className: 'nh-table' },
                      h('thead', null, h('tr', null,
                        h('th', null, t.colConnProc), h('th', null, t.colConnHost), h('th', null, t.colConnChain),
                        h('th', null, t.colConnTraffic), h('th', null, t.colActions)
                      )),
                      h('tbody', null,
                        (mihomo.connections || []).slice(0, 24).map((c) =>
                          h('tr', { key: c.id },
                            h('td', { className: 'nh-mono', style: { fontWeight: 500 } }, c.process || '—'),
                            h('td', { className: 'nh-mono', style: { maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: `${c.host}:${c.port}` }, `${c.host}:${c.port}`),
                            h('td', null,
                              h('span', { className: pillCls(c.chain.includes('DIRECT') ? 'ok' : 'accent') }, c.chain || '—'),
                              h('div', { className: 'nh-muted', style: { fontSize: 11 } }, c.rule)
                            ),
                            h('td', { className: 'nh-mono nh-muted' }, formatBytes(c.download)),
                            h('td', null,
                              h('div', { className: 'nh-row' },
                                c.host && !/^\d+\.\d+\.\d+\.\d+$/.test(c.host) &&
                                  h('button', {
                                    className: 'nh-btn nh-btn-xs',
                                    onClick: () => mihomoOp({ op: 'add_direct_rule', ruleType: 'DOMAIN-SUFFIX', value: c.host }, `+ DIRECT: ${c.host}`),
                                  }, t.addDirect),
                                h('button', { className: 'nh-btn nh-btn-danger nh-btn-xs', onClick: () => mihomoOp({ op: 'close_connection', connectionId: c.id }) }, t.killConn)
                              )
                            )
                          )
                        )
                      )
                    )
                  )
                )
              ),

            // ==================== TAB 3: DIAGNOSTICS, DEV PROXY & AI LAB ====================
            tab === 'tools' &&
              h(React.Fragment, null,
                // Compact X-Ray Strip
                h('div', { className: 'nh-panel' },
                  h('div', { className: 'nh-panel-head' },
                    h('h2', { className: 'nh-panel-title' }, t.xrayTitle),
                    h('div', { className: 'nh-row' },
                      xrayPresets.map(([lbl, url]) => h('button', { key: url, className: 'nh-chip', onClick: () => runXRay(url) }, lbl))
                    )
                  ),
                  h('div', { className: 'nh-row' },
                    h('input', {
                      className: 'nh-input nh-mono',
                      style: { flex: '1 1 300px' },
                      value: xrayInput,
                      onChange: (e) => setXrayInput(e.target.value),
                      onKeyDown: (e) => { if (e.key === 'Enter') runXRay(); },
                      placeholder: t.xrayPlaceholder,
                    }),
                    h('button', { className: 'nh-btn nh-btn-primary', disabled: xrayBusy, onClick: () => runXRay() }, xrayBusy ? t.xrayRunning : t.xrayRun)
                  ),
                  xrayResult &&
                    h(React.Fragment, null,
                      h('div', { className: 'nh-toast', 'data-kind': xrayResult.verdict === 'unreachable' ? 'error' : 'info' },
                        h('span', null, xrayResult.recommendation),
                        xrayResult.actions?.length > 0 && eco.clashVerge &&
                          h('button', {
                            className: 'nh-btn nh-btn-primary nh-btn-xs',
                            onClick: () => {
                              const act = xrayResult.actions[0];
                              mihomoOp({ op: 'add_direct_rule', ruleType: 'DOMAIN-SUFFIX', value: act.domain, campusDns: act.dns }, `+ DIRECT: ${act.domain}`);
                            },
                          }, `${t.addDirect} (${xrayResult.actions[0].domain})`)
                      ),
                      h('div', { className: 'nh-grid-3' },
                        h('div', { className: 'nh-metric' },
                          h('span', { className: 'nh-metric-lbl' }, t.dnsCompare),
                          (xrayResult.dns || []).map((d) =>
                            h('div', { key: d.server, className: 'nh-panel-head', style: { fontSize: 11.5, marginTop: 3 } },
                              h('span', { className: 'nh-muted' }, d.label),
                              h('span', { className: 'nh-mono' }, d.ok ? `${d.ips[0]} (${d.latencyMs}ms)` : d.error)
                            )
                          )
                        ),
                        h('div', { className: 'nh-metric' },
                          h('span', { className: 'nh-metric-lbl' }, t.raceCompare),
                          h('div', { className: 'nh-panel-head', style: { marginTop: 4 } },
                            h('span', null, t.directLbl),
                            h('span', { className: pillCls(xrayResult.direct?.tcp?.ok ? 'ok' : 'fail') }, xrayResult.direct?.tcp?.ok ? `${xrayResult.direct.tcp.latencyMs}ms` : xrayResult.direct?.tcp?.error)
                          ),
                          xrayResult.proxy &&
                            h('div', { className: 'nh-panel-head', style: { marginTop: 4 } },
                              h('span', null, `${t.proxyLbl} (${xrayResult.proxy.endpoint})`),
                              h('span', { className: pillCls(xrayResult.proxy.probe?.ok ? 'ok' : 'fail') }, xrayResult.proxy.probe?.ok ? `${xrayResult.proxy.probe.latencyMs}ms` : xrayResult.proxy.probe?.error)
                            )
                        ),
                        h('div', { className: 'nh-metric' },
                          h('span', { className: 'nh-metric-lbl' }, t.tlsCheck),
                          h('div', { className: 'nh-muted nh-mono', style: { marginTop: 4 } }, xrayResult.direct?.http?.statusLine || xrayResult.direct?.http?.error || '—'),
                          xrayResult.direct?.tls &&
                            h('div', { className: 'nh-muted nh-mono' }, xrayResult.direct.tls.ok ? `${xrayResult.direct.tls.protocol} · ${xrayResult.direct.tls.subject || '-'}` : xrayResult.direct.tls.error)
                        )
                      )
                    )
                ),

                // Two-Column Workbench: Dev Proxy Sync (Left) + AI Endpoint TTFT Lab (Right)
                h('div', { className: 'nh-grid-2' },
                  // Left: Dev Tool Proxy Sync
                  overview?.devProxy &&
                    h('div', { className: 'nh-panel' },
                      h('div', { className: 'nh-panel-head' },
                        h('h2', { className: 'nh-panel-title' }, t.devProxyTitle),
                        h('div', { className: 'nh-row' },
                          h('button', { className: 'nh-btn nh-btn-primary nh-btn-xs', disabled: busy || !overview.devProxy.detectedProxyUrl, onClick: () => syncDevProxy('sync') }, t.syncSelected),
                          h('button', { className: 'nh-btn nh-btn-danger nh-btn-xs', disabled: busy, onClick: () => syncDevProxy('clear') }, t.clearSelected)
                        )
                      ),
                      h('div', { className: 'nh-row' },
                        ['git', 'npm', 'pnpm', 'pip'].map((k) =>
                          h('button', {
                            key: k,
                            className: 'nh-chip nh-mono',
                            'data-selected': String(Boolean(syncTargets[k])),
                            onClick: () => setSyncTargets((prev) => ({ ...prev, [k]: !prev[k] })),
                          }, `${syncTargets[k] ? '✓ ' : ''}${k}`)
                        )
                      ),
                      h('table', { className: 'nh-table' },
                        h('thead', null, h('tr', null, h('th', null, t.colTool), h('th', null, t.colHttpProxy), h('th', null, t.colToolStatus))),
                        h('tbody', null,
                          [
                            ['Git', overview.devProxy.tools?.git?.httpProxy],
                            ['npm', overview.devProxy.tools?.npm?.httpProxy],
                            ['pnpm', overview.devProxy.tools?.pnpm?.httpProxy],
                            ['pip', overview.devProxy.tools?.pip?.httpProxy],
                            [isZh ? '系统代理' : 'OS Proxy', overview.devProxy.tools?.system?.enabled ? overview.devProxy.tools?.system?.httpProxy : null],
                          ].map(([name, val]) =>
                            h('tr', { key: name },
                              h('td', { style: { fontWeight: 500 } }, name),
                              h('td', { className: 'nh-mono nh-muted' }, val || '—'),
                              h('td', null, h('span', { className: pillCls(val ? 'ok' : 'neutral') }, val ? t.statusSet : t.statusDirect))
                            )
                          )
                        )
                      ),
                      overview.devProxy.shellSnippets &&
                        h('div', { className: 'nh-row' },
                          [['powershell', 'PowerShell'], ['bash', 'Bash / Zsh'], ['fish', 'Fish']].map(([k, lbl]) =>
                            h('button', { key: k, className: 'nh-btn nh-btn-xs', onClick: () => copyText(`sh-${k}`, overview.devProxy.shellSnippets[k]) }, copied === `sh-${k}` ? `✓ ${lbl}` : lbl)
                          )
                        )
                    ),

                  // Right: AI Endpoint & Streaming TTFT Lab
                  h('div', { className: 'nh-panel' },
                    h('div', { className: 'nh-panel-head' },
                      h('h2', { className: 'nh-panel-title' }, t.aiLabTitle),
                      h('div', { className: 'nh-row' },
                        (overview?.aiLocal?.endpoints || []).filter((e) => e.running).map((ep) =>
                          h('button', { key: ep.id, className: 'nh-chip', onClick: () => runAiProbe(ep.baseUrl) }, `${ep.name} :${ep.port}`)
                        )
                      )
                    ),
                    h('div', { className: 'nh-row' },
                      h('input', { className: 'nh-input nh-mono', style: { flex: '2 1 200px' }, value: aiUrl, onChange: (e) => setAiUrl(e.target.value), placeholder: t.aiUrlPlaceholder }),
                      h('button', { className: 'nh-btn nh-btn-primary nh-btn-xs', disabled: aiBusy, onClick: () => runAiProbe() }, aiBusy ? t.probing : t.probeModels)
                    ),
                    h('div', { className: 'nh-row' },
                      h('input', { className: 'nh-input', type: 'password', style: { flex: '1 1 140px' }, value: aiKey, onChange: (e) => setAiKey(e.target.value), placeholder: t.aiKeyPlaceholder }),
                      h('input', { className: 'nh-input nh-mono', style: { flex: '1 1 140px' }, value: aiModel, onChange: (e) => setAiModel(e.target.value), placeholder: t.aiModelPlaceholder }),
                      h('button', { className: 'nh-btn nh-btn-accent nh-btn-xs', disabled: aiBenchBusy || !aiModel.trim(), onClick: runAiBenchmark }, aiBenchBusy ? t.benching : t.runBench)
                    ),
                    aiBench &&
                      h('div', { className: 'nh-grid-4' },
                        h('div', { className: 'nh-metric' }, h('span', { className: 'nh-metric-lbl' }, t.ttftLbl), h('span', { className: 'nh-metric-val', style: { fontSize: 16, color: aiBench.ok ? 'var(--nh-ok)' : 'var(--nh-danger)' } }, aiBench.ok ? `${aiBench.ttftMs}ms` : aiBench.error)),
                        h('div', { className: 'nh-metric' }, h('span', { className: 'nh-metric-lbl' }, t.tpsLbl), h('span', { className: 'nh-metric-val', style: { fontSize: 16 } }, aiBench.ok ? `${aiBench.tokensPerSec}/s` : '—')),
                        h('div', { className: 'nh-metric' }, h('span', { className: 'nh-metric-lbl' }, t.totalMsLbl), h('span', { className: 'nh-metric-val', style: { fontSize: 16 } }, `${aiBench.totalMs ?? 0}ms`))
                      ),
                    aiResult &&
                      h(React.Fragment, null,
                        h('div', { className: 'nh-row' },
                          h('span', { className: pillCls(aiResult.ok ? 'ok' : aiResult.status === 401 ? 'warn' : 'fail') }, aiResult.status ? `HTTP ${aiResult.status}` : 'Error'),
                          h('span', { className: pillCls('neutral') }, `${aiResult.latencyMs}ms · ${aiResult.modelCount}`),
                          aiResult.snippets &&
                            [['openaiEnv', 'OpenAI'], ['claudeEnv', 'Claude'], ['codexToml', 'Codex'], ['curl', 'cURL']].map(([k, lbl]) =>
                              h('button', { key: k, className: 'nh-btn nh-btn-xs', onClick: () => copyText(`ai-${k}`, aiResult.snippets[k]) }, copied === `ai-${k}` ? '✓' : lbl)
                            )
                        ),
                        aiResult.models?.length > 0 &&
                          h('div', { className: 'nh-row', style: { maxHeight: 110, overflowY: 'auto' } },
                            aiResult.models.map((m) =>
                              h('button', {
                                key: m, className: 'nh-chip nh-mono', 'data-selected': String(aiModel === m),
                                onClick: () => { setAiModel(m); copyText(`m-${m}`, m); },
                              }, m)
                            )
                          )
                      )
                  )
                ),

                // Compact Auto-Discovered Local Ecosystem Strip (Only shown if tools exist)
                (eco.tailscale || eco.caddy || eco.antigravity) &&
                  h('div', { className: 'nh-panel' },
                    h('div', { className: 'nh-panel-head' },
                      h('h2', { className: 'nh-panel-title' }, t.ecoTitle),
                      h('div', { className: 'nh-row' },
                        eco.tailscale && overview?.summary?.sshJumpSnippet &&
                          h('button', { className: 'nh-btn nh-btn-xs', onClick: () => copyText('ssh-j', overview.summary.sshJumpSnippet) }, copied === 'ssh-j' ? `✓ ${t.copied}` : '复制 SSH ProxyJump'),
                        eco.antigravity &&
                          h('button', {
                            className: 'nh-btn nh-btn-xs',
                            disabled: busy,
                            onClick: async () => {
                              setBusy(true);
                              try {
                                const r = await apiCall('api/dsh-net-hub/antigravity/lan', 'POST', { allowLan: !overview.gateways.antigravity.allowLanAccess });
                                notify(r.ok ? r.note : r.error, r.ok ? 'info' : 'error');
                                await loadOverview();
                              } finally { setBusy(false); }
                            },
                          }, `Antigravity LAN: ${overview?.gateways?.antigravity?.allowLanAccess ? 'ON' : 'OFF'}`),
                        eco.caddy &&
                          h('button', { className: 'nh-btn nh-btn-xs', onClick: () => setShowCaddy((v) => !v) }, showCaddy ? t.caddyHide : `${t.caddyToggle} (${overview.caddy?.version || 'v2'})`)
                      )
                    ),
                    eco.caddy && showCaddy &&
                      h(React.Fragment, null,
                        h('div', { className: 'nh-row' },
                          h('input', { className: 'nh-input nh-mono', style: { width: 150 }, value: caddyListen, onChange: (e) => setCaddyListen(e.target.value) }),
                          h('button', {
                            className: 'nh-btn nh-btn-xs',
                            onClick: async () => {
                              const r = await apiCall('api/dsh-net-hub/caddy/preview', 'POST', { listenAddr: caddyListen, rawCaddyfile: caddyDirty ? caddyText : undefined });
                              if (r.caddyfile) { setCaddyText(r.caddyfile); setCaddyDirty(true); }
                              notify(r.ok ? 'Caddyfile Valid' : r.validation?.stderr || 'Invalid', r.ok ? 'info' : 'error');
                            },
                          }, 'Validate'),
                          h('button', {
                            className: 'nh-btn nh-btn-primary nh-btn-xs',
                            onClick: async () => {
                              const r = await apiCall('api/dsh-net-hub/caddy/control', 'POST', { action: 'start', caddyfile: caddyText });
                              notify(r.ok ? 'Caddy started' : r.error, r.ok ? 'info' : 'error');
                              loadOverview();
                            },
                          }, 'Start / Reload'),
                          h('button', {
                            className: 'nh-btn nh-btn-danger nh-btn-xs',
                            disabled: !overview.caddy?.running,
                            onClick: async () => {
                              const r = await apiCall('api/dsh-net-hub/caddy/control', 'POST', { action: 'stop' });
                              notify(r.ok ? 'Caddy stopped' : r.error, r.ok ? 'info' : 'error');
                              loadOverview();
                            },
                          }, t.stop)
                        ),
                        h('textarea', { className: 'nh-textarea', value: caddyText, onChange: (e) => { setCaddyText(e.target.value); setCaddyDirty(true); } })
                      )
                  )
              )
          ),

          // Settings Modal
          settingsOpen &&
            h('div', { className: 'nh-modal-mask', onClick: () => setSettingsOpen(false) },
              h('div', { className: 'nh-modal', role: 'dialog', 'aria-modal': 'true', onClick: (e) => e.stopPropagation() },
                h('div', { className: 'nh-panel-head' },
                  h('h3', { className: 'nh-panel-title' }, `${t.settings} (~/.dsh/net-hub/settings.json)`),
                  h('button', { className: 'nh-btn nh-btn-xs', onClick: () => setSettingsOpen(false) }, '×')
                ),
                h('div', { className: 'nh-field' },
                  h('label', null, isZh ? '自定义内网直连域名（逗号分隔，可选）' : 'Intranet direct domains (comma-separated)'),
                  h('input', { className: 'nh-input nh-mono', value: settingsDraft.intranetDomainsText || '', onChange: (e) => setSettingsDraft({ ...settingsDraft, intranetDomainsText: e.target.value }), placeholder: 'example.edu.cn, corp.internal' })
                ),
                h('div', { className: 'nh-grid-2', style: { gridTemplateColumns: '2fr 1fr' } },
                  h('div', { className: 'nh-field' },
                    h('label', null, isZh ? '内网探测主机（可选）' : 'Intranet probe host'),
                    h('input', { className: 'nh-input nh-mono', value: settingsDraft.intranetProbeHost || '', onChange: (e) => setSettingsDraft({ ...settingsDraft, intranetProbeHost: e.target.value }) })
                  ),
                  h('div', { className: 'nh-field' },
                    h('label', null, isZh ? '端口' : 'Port'),
                    h('input', { className: 'nh-input nh-mono', value: settingsDraft.intranetProbePort || 443, onChange: (e) => setSettingsDraft({ ...settingsDraft, intranetProbePort: e.target.value }) })
                  )
                ),
                h('div', { className: 'nh-field' },
                  h('label', null, isZh ? 'cloudflared 路径（留空自动查找 ~/.dsh/cloudflared 与 PATH）' : 'cloudflared binary (blank = auto-detect)'),
                  h('input', { className: 'nh-input nh-mono', value: settingsDraft.cloudflaredBinary || '', onChange: (e) => setSettingsDraft({ ...settingsDraft, cloudflaredBinary: e.target.value }) })
                ),
                h('div', { className: 'nh-field' },
                  h('label', null, isZh ? 'Caddy 路径（留空自动查找 PATH）' : 'Caddy binary (blank = auto-detect)'),
                  h('input', { className: 'nh-input nh-mono', value: settingsDraft.caddyBinary || '', onChange: (e) => setSettingsDraft({ ...settingsDraft, caddyBinary: e.target.value }) })
                ),
                h('div', { className: 'nh-row', style: { justifyContent: 'flex-end', marginTop: 4 } },
                  h('button', { className: 'nh-btn', onClick: () => setSettingsOpen(false) }, t.cancel),
                  h('button', { className: 'nh-btn nh-btn-primary', disabled: busy, onClick: saveSettings }, t.save)
                )
              )
            ),

          // QR Code Modal
          qrModal &&
            h('div', { className: 'nh-modal-mask', onClick: () => setQrModal(null) },
              h('div', { className: 'nh-modal', style: { width: 310, alignItems: 'center', textAlign: 'center' }, role: 'dialog', 'aria-modal': 'true', onClick: (e) => e.stopPropagation() },
                h('strong', null, qrModal.title),
                h(QrSvg, { text: qrModal.url, size: 204 }),
                h('div', { className: 'nh-muted nh-mono', style: { fontSize: 11 } }, qrModal.url),
                h('div', { className: 'nh-row' },
                  h('button', { className: 'nh-btn nh-btn-xs', onClick: () => copyText('qr', qrModal.url) }, copied === 'qr' ? `✓ ${t.copied}` : t.copy),
                  h('button', { className: 'nh-btn nh-btn-xs', onClick: () => setQrModal(null) }, t.close)
                )
              )
            )
        );
      };
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        let currentLocale = getLang(ctx);
        const localeListeners = new Set();
        const subscribeLocale = (fn) => {
          localeListeners.add(fn);
          return () => localeListeners.delete(fn);
        };
        const getActiveLocale = () => currentLocale;

        if (typeof ctx?.inject === 'function') {
          ctx.inject(['locale'], (locCtx) => {
            const loc = locCtx?.locale;
            if (!loc) return undefined;
            const sync = () => {
              const raw =
                (typeof loc.getLocale === 'function' ? loc.getLocale()?.active : undefined) ??
                (typeof loc.getSnapshot === 'function' ? loc.getSnapshot()?.active : undefined) ??
                loc.current ??
                loc.locale;
              if (!raw) return;
              const next = String(raw).toLowerCase().startsWith('en') ? 'en' : 'zh';
              if (next !== currentLocale) {
                currentLocale = next;
                for (const fn of localeListeners) fn(next);
              }
            };
            sync();
            if (typeof loc.subscribe === 'function') {
              return loc.subscribe(sync);
            }
            return undefined;
          });
        }

        const Panel = createPanel(ctx, subscribeLocale, getActiveLocale);
        const disposeSidebar = ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 65,
              label: () => (I18N[currentLocale] || I18N.zh).entry,
            },
            NetHubIcon
          )
        );
        const disposeMain = ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel)
        );
        ctx.effect(() => () => {
          try { disposeSidebar(); } catch {}
          try { disposeMain(); } catch {}
        });
      },
    };
  },
});
