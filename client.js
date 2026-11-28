window.__ModuleLoader__.load({
  id: 'dsh-net-hub',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo } = React;

    const PANEL_ID = 'net-hub';

    // Compact self-contained QR Code (Byte mode, ECC Level L, Version 1-6 up to 134 bytes)
    // Zero external dependencies, works completely offline inside DSH Web GUI.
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
      if (a === 0 || b === 0) return 0;
      return GF_EXP[GF_LOG[a] + GF_LOG[b]];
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
        if (factor !== 0) {
          for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1], factor);
        }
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
      const pushBits = (val, len) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
      };
      // Byte mode (0100) + length (8 bits for v1..9)
      pushBits(0b0100, 4);
      pushBits(bytes.length, 8);
      for (const b of bytes) pushBits(b, 8);

      const totalDataBits = QR_DATA_CW[ver] * 8;
      pushBits(0, Math.min(4, totalDataBits - bits.length));
      while (bits.length % 8 !== 0) bits.push(0);
      const padBytes = [0xec, 0x11];
      let pi = 0;
      while (bits.length < totalDataBits) {
        pushBits(padBytes[pi++ & 1], 8);
      }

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
            const r = r0 + dr;
            const c = c0 + dc;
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
      const align = QR_ALIGN[ver];
      for (const ar of align) {
        for (const ac of align) {
          if (func[ar][ac]) continue;
          for (let dr = -2; dr <= 2; dr++) {
            for (let dc = -2; dc <= 2; dc++) {
              setMod(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
            }
          }
        }
      }
      setMod(4 * ver + 9, 8, true);

      // Reserve format info bits (use ECC L=01, mask 0=000 -> format bits 111011111000100)
      const fmtBits = 0b111011111000100;
      const fmtCoords1 = [
        [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
        [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
      ];
      const fmtCoords2 = [
        [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],
        [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1],
      ];
      for (let i = 0; i < 15; i++) {
        const bit = ((fmtBits >> (14 - i)) & 1) === 1;
        setMod(fmtCoords1[i][0], fmtCoords1[i][1], bit);
        setMod(fmtCoords2[i][0], fmtCoords2[i][1], bit);
      }

      // Place data bits with mask 0 ((r + c) % 2 === 0)
      const allBits = [];
      for (const cw of finalCw) {
        for (let i = 7; i >= 0; i--) allBits.push((cw >> i) & 1);
      }
      let bitIdx = 0;
      let up = true;
      for (let col = size - 1; col >= 1; col -= 2) {
        if (col === 6) col--;
        for (let step = 0; step < size; step++) {
          const r = up ? size - 1 - step : step;
          for (let dx = 0; dx < 2; dx++) {
            const c = col - dx;
            if (func[r][c]) continue;
            const raw = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
            const masked = (r + c) % 2 === 0 ? raw ^ 1 : raw;
            mat[r][c] = masked;
          }
        }
        up = !up;
      }
      return mat;
    }

    function QrSvg({ text, size = 180 }) {
      const mat = useMemo(() => encodeQrMatrix(text), [text]);
      if (!mat) {
        return h('div', { className: 'dnh-muted' }, 'URL too long for compact QR');
      }
      const n = mat.length;
      const quiet = 3;
      const total = n + quiet * 2;
      const rects = [];
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          if (mat[r][c] === 1) {
            rects.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
          }
        }
      }
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: `0 0 ${total} ${total}`,
          shapeRendering: 'crispEdges',
          style: { background: '#ffffff', borderRadius: 10, padding: 4, display: 'block' },
        },
        h('rect', { width: total, height: total, fill: '#ffffff' }),
        h('path', { d: rects.join(''), fill: '#0f172a' })
      );
    }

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

    function getLang(ctx) {
      try {
        const lang = ctx?.locale?.current || ctx?.locale?.locale || navigator.language || 'zh';
        return String(lang).toLowerCase().startsWith('en') ? 'en' : 'zh';
      } catch {
        return 'zh';
      }
    }

    async function apiCall(path, method = 'GET', body = null) {
      const init = { method, signal: AbortSignal.timeout(22000) };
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
      return h(
        'svg',
        {
          width: 16,
          height: 16,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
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

    const STYLES = `
.dnh-root {
  box-sizing: border-box;
  height: 100%;
  overflow-y: auto;
  padding: calc(var(--dsh-frame-top-clearance, 16px) + 12px) 24px 36px calc(var(--dsh-frame-leading-clearance, 0px) + 24px);
  color: var(--dsw-alias-label-primary, #1f2937);
  font-size: 13px;
  line-height: 1.5;
  --dnh-surface: rgba(255, 255, 255, 0.82);
  --dnh-surface-strong: rgba(255, 255, 255, 0.94);
  --dnh-border: var(--dsw-alias-border-l1, rgba(15, 23, 42, 0.13));
  --dnh-accent: var(--dsw-alias-brand-primary, #2563eb);
  --dnh-muted: var(--dsw-alias-label-secondary, #64748b);
}
body[data-ds-dark-theme] .dnh-root {
  --dnh-surface: rgba(26, 29, 36, 0.84);
  --dnh-surface-strong: rgba(32, 36, 45, 0.95);
  --dnh-border: var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.12));
}
.dnh-wrap { max-width: 1080px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
.dnh-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
.dnh-title-row { display: flex; align-items: center; gap: 9px; }
.dnh-title { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
.dnh-ver { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: rgba(37,99,235,0.12); color: var(--dnh-accent); }
.dnh-sub { margin: 2px 0 0; font-size: 12px; color: var(--dnh-muted); }
.dnh-actions { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; }

.dnh-tabs {
  display: flex; gap: 6px; padding: 5px; border-radius: 12px;
  background: var(--dnh-surface); border: 1px solid var(--dnh-border);
  backdrop-filter: blur(14px); flex-wrap: wrap;
}
.dnh-tab {
  appearance: none; border: 1px solid transparent; background: transparent; cursor: pointer;
  color: var(--dnh-muted); padding: 7px 13px; border-radius: 9px; font-size: 13px; font-weight: 500;
  display: inline-flex; align-items: center; gap: 6px; transition: all 0.14s ease;
}
.dnh-tab:hover { color: var(--dsw-alias-label-primary, inherit); background: rgba(128,128,128,0.08); }
.dnh-tab[data-active="true"] { background: var(--dnh-accent); color: #ffffff; box-shadow: 0 2px 8px rgba(37,99,235,0.28); }
.dnh-tab-pill { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; background: rgba(16,185,129,0.2); color: #059669; }
.dnh-tab[data-active="true"] .dnh-tab-pill { background: rgba(255,255,255,0.25); color: #ffffff; }

.dnh-card {
  border: 1px solid var(--dnh-border); border-radius: 14px; padding: 15px 16px;
  background: var(--dnh-surface); backdrop-filter: blur(16px);
  box-shadow: 0 2px 12px rgba(15, 23, 42, 0.04); display: flex; flex-direction: column; gap: 10px;
}
.dnh-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.dnh-card-title { font-weight: 600; font-size: 14px; margin: 0; display: inline-flex; align-items: center; gap: 7px; }
.dnh-muted { font-size: 12px; color: var(--dnh-muted); word-break: break-word; }

.dnh-grid-4 { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px; }
.dnh-grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
.dnh-grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 12px; }

.dnh-stat {
  border: 1px solid var(--dnh-border); border-radius: 12px; padding: 12px 14px;
  background: var(--dnh-surface-strong); display: flex; flex-direction: column; gap: 4px;
}
.dnh-stat-val { font-size: 19px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
.dnh-stat-lbl { font-size: 11.5px; color: var(--dnh-muted); }

.dnh-btn {
  appearance: none; cursor: pointer; border-radius: 8px; padding: 6px 12px; font-size: 12px; font-weight: 500;
  border: 1px solid var(--dnh-border); background: var(--dnh-surface-strong);
  color: var(--dsw-alias-label-primary, inherit); transition: all 0.12s ease;
  display: inline-flex; align-items: center; gap: 5px;
}
.dnh-btn:hover:not(:disabled) { border-color: var(--dnh-accent); color: var(--dnh-accent); }
.dnh-btn:disabled { opacity: 0.48; cursor: not-allowed; }
.dnh-btn-sm { padding: 3px 8px; font-size: 11.5px; border-radius: 6px; }
.dnh-btn-primary { background: var(--dnh-accent); color: #ffffff; border-color: transparent; }
.dnh-btn-primary:hover:not(:disabled) { opacity: 0.92; color: #ffffff; }
.dnh-btn-danger { color: #dc2626; border-color: rgba(220,38,38,0.35); }
.dnh-btn-danger:hover:not(:disabled) { background: rgba(220,38,38,0.08); border-color: #dc2626; color: #dc2626; }

.dnh-input {
  box-sizing: border-box; padding: 7px 11px; border-radius: 9px; font-size: 13px;
  border: 1px solid var(--dnh-border); background: var(--dnh-surface-strong);
  color: var(--dsw-alias-label-primary, inherit); outline: none;
}
.dnh-input:focus { border-color: var(--dnh-accent); box-shadow: 0 0 0 3px rgba(37,99,235,0.16); }
.dnh-textarea {
  width: 100%; box-sizing: border-box; min-height: 165px; padding: 10px 12px; border-radius: 9px; font-size: 12px;
  font-family: var(--dsh-font-family-code, ui-monospace, Consolas, monospace);
  border: 1px solid var(--dnh-border); background: var(--dnh-surface-strong);
  color: var(--dsw-alias-label-primary, inherit); resize: vertical;
}

.dnh-badge { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
.dnh-badge-ok { background: rgba(16,185,129,0.15); color: #059669; }
.dnh-badge-warn { background: rgba(245,158,11,0.18); color: #d97706; }
.dnh-badge-fail { background: rgba(239,68,68,0.16); color: #dc2626; }
.dnh-badge-accent { background: rgba(37,99,235,0.14); color: var(--dnh-accent); }
.dnh-badge-info { background: rgba(100,116,139,0.15); color: var(--dnh-muted); }

.dnh-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; flex: 0 0 auto; }
.dnh-dot-green { background: #10b981; box-shadow: 0 0 0 3px rgba(16,185,129,0.22); }
.dnh-dot-gray { background: #94a3b8; }

.dnh-chip {
  appearance: none; cursor: pointer; border: 1px solid var(--dnh-border);
  background: var(--dnh-surface-strong); color: var(--dsw-alias-label-primary, inherit);
  border-radius: 999px; padding: 3px 10px; font-size: 11.5px; transition: all 0.12s ease;
}
.dnh-chip:hover { border-color: var(--dnh-accent); color: var(--dnh-accent); }
.dnh-bar-track { height: 7px; border-radius: 999px; background: rgba(128,128,128,0.16); overflow: hidden; margin-top: 4px; }
.dnh-bar-fill { height: 100%; border-radius: 999px; transition: width 0.25s ease; }

.dnh-code {
  margin: 0; padding: 10px 12px; border-radius: 9px; overflow-x: auto; font-size: 12px;
  font-family: var(--dsh-font-family-code, ui-monospace, Consolas, monospace);
  background: var(--dnh-surface-strong); border: 1px solid var(--dnh-border);
  white-space: pre-wrap; word-break: break-word;
}
.dnh-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.dnh-table th, .dnh-table td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--dnh-border); vertical-align: middle; }
.dnh-table th { color: var(--dnh-muted); font-weight: 500; font-size: 11.5px; }
.dnh-mono { font-family: var(--dsh-font-family-code, ui-monospace, Consolas, monospace); }

.dnh-node-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 8px; max-height: 250px; overflow-y: auto; padding-right: 2px; }
.dnh-node {
  border: 1px solid var(--dnh-border); border-radius: 10px; padding: 8px 10px;
  background: var(--dnh-surface-strong); cursor: pointer; text-align: left;
  display: flex; flex-direction: column; gap: 4px; transition: all 0.12s ease;
  color: var(--dsw-alias-label-primary, inherit);
}
.dnh-node:hover { border-color: var(--dnh-accent); }
.dnh-node[data-selected="true"] { border-color: var(--dnh-accent); background: rgba(37,99,235,0.11); box-shadow: 0 0 0 1px var(--dnh-accent) inset; }

.dnh-toast {
  padding: 9px 13px; border-radius: 10px; font-size: 12.5px;
  border: 1px solid rgba(37,99,235,0.3); background: rgba(37,99,235,0.10);
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
}
.dnh-toast[data-kind="error"] { border-color: rgba(220,38,38,0.4); background: rgba(220,38,38,0.1); color: #dc2626; }

.dnh-modal-mask {
  position: fixed; inset: 0; z-index: 9999; background: rgba(15, 23, 42, 0.45);
  backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; padding: 16px;
}
.dnh-modal {
  width: min(540px, 96vw); max-height: 86vh; overflow-y: auto;
  border-radius: 16px; padding: 18px 20px; border: 1px solid var(--dnh-border);
  background: var(--dnh-surface-strong); color: var(--dsw-alias-label-primary, #1f2937);
  box-shadow: 0 24px 60px rgba(0,0,0,0.28); display: flex; flex-direction: column; gap: 12px;
}
.dnh-field { display: flex; flex-direction: column; gap: 4px; }
.dnh-field label { font-size: 12px; font-weight: 500; color: var(--dnh-muted); }
`;

    function badgeCls(kind) {
      if (kind === 'ok' || kind === 'pass' || kind === true) return 'dnh-badge dnh-badge-ok';
      if (kind === 'warn') return 'dnh-badge dnh-badge-warn';
      if (kind === 'fail' || kind === false) return 'dnh-badge dnh-badge-fail';
      if (kind === 'accent') return 'dnh-badge dnh-badge-accent';
      return 'dnh-badge dnh-badge-info';
    }

    function createPanel(ctx) {
      return function NetHubPanel() {
        const isZh = getLang(ctx) === 'zh';

        const [tab, setTab] = useState('xray');
        const [overview, setOverview] = useState(null);
        const [loading, setLoading] = useState(true);
        const [toast, setToast] = useState(null);
        const [copied, setCopied] = useState(null);
        const [busy, setBusy] = useState(false);

        // Settings modal & QR modal
        const [settingsOpen, setSettingsOpen] = useState(false);
        const [settingsDraft, setSettingsDraft] = useState({});
        const [qrModal, setQrModal] = useState(null); // { title, url }

        // Tab 1: X-Ray & Dev Proxy Sync
        const [xrayInput, setXrayInput] = useState('https://api.github.com');
        const [xrayResult, setXrayResult] = useState(null);
        const [xrayBusy, setXrayBusy] = useState(false);
        const [syncTargets, setSyncTargets] = useState({ git: true, npm: true, pnpm: false, pip: false });

        // Tab 2: Port Radar & Multi-Line Share
        const [portData, setPortData] = useState(null);
        const [portBusy, setPortBusy] = useState(false);
        const [shareTargetPort, setShareTargetPort] = useState('8045');
        const [shareListenPort, setShareListenPort] = useState('0');
        const [shareRequireToken, setShareRequireToken] = useState(true);
        const [latestToken, setLatestToken] = useState(null);
        const [shareTestResult, setShareTestResult] = useState(null);

        // Tab 3: AI Endpoint Lab
        const [aiUrl, setAiUrl] = useState('http://127.0.0.1:11434/v1');
        const [aiKey, setAiKey] = useState('');
        const [aiModel, setAiModel] = useState('');
        const [aiResult, setAiResult] = useState(null);
        const [aiBench, setAiBench] = useState(null);
        const [aiBusy, setAiBusy] = useState(false);
        const [aiBenchBusy, setAiBenchBusy] = useState(false);

        // Tab 4: Mihomo Live Cockpit
        const [mihomo, setMihomo] = useState(null);
        const [mihomoAuto, setMihomoAuto] = useState(true);
        const [mihomoGroup, setMihomoGroup] = useState('');
        const [connFilter, setConnFilter] = useState('');
        const [nodeDelays, setNodeDelays] = useState({});

        // Tab 5: Caddy Studio (ecosystem)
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

        // Close modals on Escape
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

        const loadOverview = useCallback(async () => {
          setLoading(true);
          try {
            const data = await apiCall('api/dsh-net-hub/overview', 'GET');
            setOverview(data);
            if (data?.mihomoLive?.available) {
              setMihomo(data.mihomoLive);
              if (!mihomoGroup && data.mihomoLive.groups?.length) {
                setMihomoGroup(data.mihomoLive.groups[0].name);
              }
            }
            if (!caddyDirty && data?.caddy?.caddyfile) {
              setCaddyText(data.caddy.caddyfile);
            }
            // Pick first running local AI endpoint as default URL if untouched
            const runningAi = data?.aiLocal?.endpoints?.find((e) => e.running);
            if (runningAi && aiUrl === 'http://127.0.0.1:11434/v1') {
              setAiUrl(runningAi.baseUrl);
            }
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setLoading(false);
          }
        }, [caddyDirty, mihomoGroup, aiUrl, notify]);

        useEffect(() => {
          loadOverview();
        }, [loadOverview]);

        const refreshPorts = useCallback(async () => {
          setPortBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/ports', 'GET');
            setPortData(res);
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setPortBusy(false);
          }
        }, [notify]);

        useEffect(() => {
          if (tab === 'ports' && !portData) refreshPorts();
        }, [tab, portData, refreshPorts]);

        const refreshMihomo = useCallback(async () => {
          try {
            const q = connFilter ? `?q=${encodeURIComponent(connFilter)}` : '';
            const res = await apiCall(`api/dsh-net-hub/mihomo/live${q}`, 'GET');
            setMihomo(res);
            if (!mihomoGroup && res?.groups?.length) setMihomoGroup(res.groups[0].name);
          } catch {}
        }, [connFilter, mihomoGroup]);

        useEffect(() => {
          if (tab !== 'mihomo') return;
          refreshMihomo();
          if (!mihomoAuto) return;
          const timer = setInterval(refreshMihomo, 2500);
          return () => clearInterval(timer);
        }, [tab, mihomoAuto, refreshMihomo]);

        // --- Action handlers ---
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
          } catch (err) {
            notify(String(err), 'error');
          }
        }, [notify]);

        const saveSettings = useCallback(async () => {
          setBusy(true);
          try {
            const patch = {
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
            };
            const res = await apiCall('api/dsh-net-hub/settings', 'POST', patch);
            if (res.ok) {
              setSettingsOpen(false);
              notify(isZh ? `设置已保存至 ${res.settingsPath}` : `Saved to ${res.settingsPath}`);
              await loadOverview();
            } else {
              notify(res.error || 'Save failed', 'error');
            }
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setBusy(false);
          }
        }, [settingsDraft, isZh, loadOverview, notify]);

        const runXRay = useCallback(async (overrideTarget) => {
          const t = (overrideTarget ?? xrayInput).trim();
          if (!t) return;
          if (overrideTarget) setXrayInput(overrideTarget);
          setXrayBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/xray', 'POST', { target: t });
            setXrayResult(res);
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setXrayBusy(false);
          }
        }, [xrayInput, notify]);

        const syncDevProxy = useCallback(async (mode) => {
          const selected = Object.entries(syncTargets).filter(([, v]) => v).map(([k]) => k);
          if (selected.length === 0) {
            notify(isZh ? '请至少勾选一个工具（Git / npm / pnpm / pip）' : 'Select at least one tool', 'error');
            return;
          }
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/dev-proxy/sync', 'POST', { mode, targets: selected });
            notify(
              res.ok
                ? mode === 'sync'
                  ? (isZh ? `已同步 [${selected.join(', ')}] → ${res.proxyUrl}` : `Synced [${selected.join(', ')}] → ${res.proxyUrl}`)
                  : (isZh ? `已清空 [${selected.join(', ')}] 代理配置` : `Cleared [${selected.join(', ')}] proxy`)
                : res.error || 'Sync failed',
              res.ok ? 'info' : 'error'
            );
            await loadOverview();
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setBusy(false);
          }
        }, [syncTargets, isZh, loadOverview, notify]);

        const createBuiltinShare = useCallback(async (portOverride, labelOverride) => {
          const tPort = Number(portOverride ?? shareTargetPort);
          if (!tPort) return;
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/share/create', 'POST', {
              targetPort: tPort,
              listenPort: Number(shareListenPort || 0),
              label: labelOverride || `Port :${tPort}`,
              requireToken: shareRequireToken,
            });
            if (res.ok) {
              setLatestToken(res.accessToken ? { id: res.share.id, token: res.accessToken } : null);
              notify(
                isZh
                  ? `共享反代已启动：:${res.share.listenPort} → 127.0.0.1:${tPort}`
                  : `Share proxy live on :${res.share.listenPort} → 127.0.0.1:${tPort}`
              );
              await refreshPorts();
              await loadOverview();
            } else {
              notify(res.error || 'Failed to start share proxy', 'error');
            }
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setBusy(false);
          }
        }, [shareTargetPort, shareListenPort, shareRequireToken, isZh, refreshPorts, loadOverview, notify]);

        const stopBuiltinShare = useCallback(async (id) => {
          setBusy(true);
          try {
            await apiCall('api/dsh-net-hub/share/stop', 'POST', { id });
            notify(isZh ? `已停止共享代理 ${id}` : `Stopped share ${id}`);
            await refreshPorts();
            await loadOverview();
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setBusy(false);
          }
        }, [isZh, refreshPorts, loadOverview, notify]);

        const testBuiltinShare = useCallback(async (id) => {
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/share/test', 'POST', { id, path: '/__net_hub_health' });
            setShareTestResult(res);
            await refreshPorts();
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setBusy(false);
          }
        }, [refreshPorts, notify]);

        const startCloudflaredTunnel = useCallback(async ({ shareId, targetPort, label }) => {
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/tunnel/start', 'POST', {
              shareId,
              targetPort,
              label,
              protectWithToken: true,
            });
            if (res.ok) {
              if (res.accessToken) setLatestToken({ id: res.tunnel.id, token: res.accessToken });
              notify(isZh ? `公网 HTTPS 隧道已就绪：${res.tunnel.publicUrl}` : `Public tunnel live: ${res.tunnel.publicUrl}`);
              await refreshPorts();
              await loadOverview();
            } else {
              notify(
                res.installHint ? `${res.error} (${res.installHint})` : res.error || 'Tunnel failed',
                'error'
              );
            }
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setBusy(false);
          }
        }, [isZh, refreshPorts, loadOverview, notify]);

        const stopCloudflaredTunnel = useCallback(async (id) => {
          setBusy(true);
          try {
            await apiCall('api/dsh-net-hub/tunnel/stop', 'POST', { id });
            notify(isZh ? `已关闭公网隧道 ${id}` : `Stopped tunnel ${id}`);
            await refreshPorts();
            await loadOverview();
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setBusy(false);
          }
        }, [isZh, refreshPorts, loadOverview, notify]);

        const runAiProbe = useCallback(async (overrideUrl) => {
          const u = (overrideUrl ?? aiUrl).trim();
          if (!u) return;
          if (overrideUrl) setAiUrl(overrideUrl);
          setAiBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/ai/probe', 'POST', { baseUrl: u, apiKey: aiKey });
            setAiResult(res);
            if (res.models?.length > 0 && !aiModel) setAiModel(res.models[0]);
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setAiBusy(false);
          }
        }, [aiUrl, aiKey, aiModel, notify]);

        const runAiBenchmark = useCallback(async () => {
          if (!aiUrl.trim() || !aiModel.trim()) {
            notify(isZh ? '请先填写端点地址和模型名（或先点实测拉取模型列表）' : 'Enter baseUrl and model first', 'error');
            return;
          }
          setAiBenchBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/ai/benchmark', 'POST', {
              baseUrl: aiUrl.trim(),
              model: aiModel.trim(),
              apiKey: aiKey,
            });
            setAiBench(res);
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setAiBenchBusy(false);
          }
        }, [aiUrl, aiModel, aiKey, isZh, notify]);

        const mihomoOp = useCallback(async (payload, successMsg) => {
          setBusy(true);
          try {
            const res = await apiCall('api/dsh-net-hub/mihomo/control', 'POST', payload);
            if (res.ok) {
              if (successMsg) notify(successMsg);
              if (payload.op === 'test_delay') {
                setNodeDelays((prev) => ({ ...prev, [payload.proxyName]: res.delay }));
              } else {
                await refreshMihomo();
              }
            } else {
              notify(res.error || 'Mihomo action failed', 'error');
            }
          } catch (err) {
            notify(String(err), 'error');
          } finally {
            setBusy(false);
          }
        }, [notify, refreshMihomo]);

        const eco = overview?.ecosystemAvailable || {};
        const hasAnyEcosystem = Boolean(
          eco.tailscale || eco.caddy || eco.v2rayn || eco.antigravity || eco.loomgate || eco.ccSwitch || eco.clashVerge
        );

        const linesStatus = portData?.lines || overview?.lines || null;
        const activeShares = linesStatus?.builtin?.shares || overview?.shares || [];
        const activeTunnels = linesStatus?.cloudflared?.tunnels || [];
        const selectedGroupObj = useMemo(
          () => (mihomo?.groups || []).find((g) => g.name === mihomoGroup) || mihomo?.groups?.[0] || null,
          [mihomo, mihomoGroup]
        );

        const xrayPresets = useMemo(() => {
          const list = [
            ['GitHub API', 'https://api.github.com'],
            ['DeepSeek API', 'https://api.deepseek.com'],
            ['PyPI', 'https://pypi.org'],
            ['npm Registry', 'https://registry.npmjs.org'],
            ['Google', 'https://www.google.com'],
          ];
          const customHost = overview?.settings?.intranetProbeHost;
          const customPort = overview?.settings?.intranetProbePort || 443;
          if (customHost) {
            const url = /^https?:\/\//i.test(customHost)
              ? customHost
              : `https://${customHost}${customPort === 443 ? '' : `:${customPort}`}`;
            list.push([isZh ? `内网目标 (${customHost})` : customHost, url]);
          }
          return list;
        }, [overview?.settings, isZh]);

        const tabs = useMemo(() => {
          const list = [
            { id: 'xray', label: isZh ? 'X 光透视 & 终端代理' : 'X-Ray & Dev Proxy' },
            {
              id: 'ports',
              label: isZh ? '端口雷达 & 多线路共享' : 'Ports & Multi-Line Share',
              pill: activeShares.length + activeTunnels.length > 0 ? `${activeShares.length + activeTunnels.length} LIVE` : null,
            },
            {
              id: 'ailab',
              label: isZh ? 'AI 端点实验室' : 'AI Endpoint Lab',
              pill: overview?.aiLocal?.runningCount ? `${overview.aiLocal.runningCount}` : null,
            },
          ];
          if (eco.mihomoLive) {
            list.push({
              id: 'mihomo',
              label: isZh ? 'Mihomo 驾驶舱' : 'Mihomo Cockpit',
              pill: mihomo?.mode ? String(mihomo.mode).toUpperCase() : 'LIVE',
            });
          }
          if (hasAnyEcosystem) {
            list.push({ id: 'ecosystem', label: isZh ? '生态联动' : 'Ecosystem' });
          }
          return list;
        }, [isZh, activeShares.length, activeTunnels.length, overview?.aiLocal?.runningCount, eco.mihomoLive, mihomo?.mode, hasAnyEcosystem]);

        return h(
          'div',
          { className: 'dnh-root' },
          h('style', null, STYLES),
          h(
            'div',
            { className: 'dnh-wrap' },
            // Header
            h(
              'div',
              { className: 'dnh-header' },
              h(
                'div',
                null,
                h(
                  'div',
                  { className: 'dnh-title-row' },
                  h('h1', { className: 'dnh-title' }, isZh ? '网络中枢 · Net Hub' : 'Net Hub'),
                  h('span', { className: 'dnh-ver' }, 'v2.0')
                ),
                h(
                  'p',
                  { className: 'dnh-sub' },
                  isZh
                    ? '跨平台零依赖网络 X 光机、多线路端口共享（内网/Tailscale/Cloudflare/Caddy）、AI 端点测速与终端代理对齐'
                    : 'Cross-platform zero-dependency network X-Ray, multi-line port sharing, AI TTFT lab & dev proxy sync'
                )
              ),
              h(
                'div',
                { className: 'dnh-actions' },
                overview?.summary?.detectedProxyUrl &&
                  h('span', { className: badgeCls('ok') }, h('span', { className: 'dnh-dot dnh-dot-green' }), `Proxy ${overview.summary.detectedProxyUrl.replace('http://', '')}`),
                overview?.summary?.tailscaleIp &&
                  h('span', { className: badgeCls('accent') }, `Tailscale ${overview.summary.tailscaleIp}`),
                h('button', { className: 'dnh-btn', onClick: openSettings }, isZh ? '⚙ 设置' : '⚙ Settings'),
                h(
                  'button',
                  { className: 'dnh-btn', disabled: loading, onClick: loadOverview },
                  loading ? (isZh ? '刷新中…' : 'Refreshing…') : (isZh ? '刷新' : 'Refresh')
                )
              )
            ),

            // Tabs
            h(
              'div',
              { className: 'dnh-tabs', role: 'tablist' },
              tabs.map((tb) =>
                h(
                  'button',
                  {
                    key: tb.id,
                    role: 'tab',
                    'aria-selected': tab === tb.id,
                    'data-active': String(tab === tb.id),
                    className: 'dnh-tab',
                    onClick: () => setTab(tb.id),
                  },
                  tb.label,
                  tb.pill && h('span', { className: 'dnh-tab-pill' }, tb.pill)
                )
              )
            ),

            toast &&
              h(
                'div',
                { className: 'dnh-toast', 'data-kind': toast.kind },
                h('span', null, toast.msg),
                h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => setToast(null) }, '×')
              ),

            // ==================== TAB 1: X-RAY & DEV PROXY ====================
            tab === 'xray' &&
              h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'dnh-card' },
                  h(
                    'div',
                    { className: 'dnh-card-head' },
                    h('h3', { className: 'dnh-card-title' }, isZh ? '任意网址 / API 连通性 X 光透视' : 'Universal URL / API Connectivity X-Ray'),
                    h('span', { className: 'dnh-muted' }, isZh ? '多路 DNS 对比 · 直连 vs 代理双路竞速 · TLS 证书校验' : 'Multi-DNS · Direct vs Proxy race · TLS handshake')
                  ),
                  h(
                    'div',
                    { className: 'dnh-actions' },
                    h('input', {
                      className: 'dnh-input',
                      style: { flex: '1 1 320px' },
                      value: xrayInput,
                      onChange: (e) => setXrayInput(e.target.value),
                      onKeyDown: (e) => { if (e.key === 'Enter') runXRay(); },
                      placeholder: isZh ? '输入任意网址、域名或 host:port' : 'Enter any URL, domain, or host:port',
                    }),
                    h(
                      'button',
                      { className: 'dnh-btn dnh-btn-primary', disabled: xrayBusy, onClick: () => runXRay() },
                      xrayBusy ? (isZh ? '透视中…' : 'Probing…') : (isZh ? '开始透视' : 'Run X-Ray')
                    )
                  ),
                  h(
                    'div',
                    { className: 'dnh-actions' },
                    xrayPresets.map(([lbl, url]) =>
                      h('button', { key: url, className: 'dnh-chip', onClick: () => runXRay(url) }, lbl)
                    )
                  ),
                  xrayResult &&
                    h(
                      React.Fragment,
                      null,
                      h(
                        'div',
                        { className: 'dnh-toast', 'data-kind': xrayResult.verdict === 'unreachable' ? 'error' : 'info' },
                        h('span', null, xrayResult.recommendation),
                        xrayResult.actions?.length > 0 &&
                          eco.clashVerge &&
                          h(
                            'button',
                            {
                              className: 'dnh-btn dnh-btn-primary dnh-btn-sm',
                              disabled: busy,
                              onClick: () => {
                                const act = xrayResult.actions[0];
                                mihomoOp(
                                  { op: 'add_direct_rule', ruleType: 'DOMAIN-SUFFIX', value: act.domain, campusDns: act.dns },
                                  isZh ? `已将 ${act.domain} 加入 Clash 直连规则（自动备份）` : `Added ${act.domain} DIRECT`
                                );
                              },
                            },
                            isZh ? `一键加直连 (${xrayResult.actions[0].domain})` : `Add DIRECT (${xrayResult.actions[0].domain})`
                          )
                      ),
                      h(
                        'div',
                        { className: 'dnh-grid-3' },
                        h('div', { className: 'dnh-stat' },
                          h('div', { className: 'dnh-card-head' },
                            h('strong', null, isZh ? '1. 多路 DNS 解析对比' : '1. DNS Comparison'),
                            xrayResult.flags?.isSplitHorizon && h('span', { className: badgeCls('warn') }, 'Split-Horizon'),
                            xrayResult.flags?.isFakeIp && h('span', { className: badgeCls('accent') }, 'Fake-IP')
                          ),
                          xrayResult.dns?.length === 0
                            ? h('div', { className: 'dnh-muted' }, isZh ? '直接 IP，跳过 DNS' : 'Literal IP target')
                            : xrayResult.dns.map((d) =>
                                h('div', { key: d.server, style: { display: 'flex', justifyContent: 'space-between', gap: 6, fontSize: 12, marginTop: 4 } },
                                  h('span', { className: 'dnh-muted' }, d.label),
                                  h('span', { className: 'dnh-mono' }, d.ok ? `${d.ips[0]} (${d.latencyMs}ms)` : d.error)
                                )
                              )
                        ),
                        h('div', { className: 'dnh-stat' },
                          h('strong', null, isZh ? '2. 直连 vs 代理双路竞速' : '2. Direct vs Proxy Race'),
                          h('div', { style: { marginTop: 6 } },
                            h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12 } },
                              h('span', null, isZh ? '直连' : 'Direct'),
                              h('span', { className: badgeCls(xrayResult.direct?.tcp?.ok ? 'ok' : 'fail') },
                                xrayResult.direct?.tcp?.ok ? `${xrayResult.direct.tcp.latencyMs}ms` : xrayResult.direct?.tcp?.error
                              )
                            ),
                            h('div', { className: 'dnh-bar-track' },
                              h('div', {
                                className: 'dnh-bar-fill',
                                style: {
                                  width: xrayResult.direct?.tcp?.ok ? `${Math.min(100, Math.max(8, xrayResult.direct.tcp.latencyMs / 8))}%` : '100%',
                                  background: xrayResult.direct?.tcp?.ok ? '#10b981' : '#ef4444',
                                },
                              })
                            )
                          ),
                          xrayResult.proxy &&
                            h('div', { style: { marginTop: 8 } },
                              h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12 } },
                                h('span', null, `${isZh ? '代理' : 'Proxy'} (${xrayResult.proxy.endpoint})`),
                                h('span', { className: badgeCls(xrayResult.proxy.probe?.ok ? 'ok' : 'fail') },
                                  xrayResult.proxy.probe?.ok ? `${xrayResult.proxy.probe.latencyMs}ms` : xrayResult.proxy.probe?.error
                                )
                              ),
                              h('div', { className: 'dnh-bar-track' },
                                h('div', {
                                  className: 'dnh-bar-fill',
                                  style: {
                                    width: xrayResult.proxy.probe?.ok ? `${Math.min(100, Math.max(8, xrayResult.proxy.probe.latencyMs / 10))}%` : '100%',
                                    background: xrayResult.proxy.probe?.ok ? '#2563eb' : '#f59e0b',
                                  },
                                })
                              )
                            )
                        ),
                        h('div', { className: 'dnh-stat' },
                          h('strong', null, isZh ? '3. HTTP & TLS 握手' : '3. HTTP & TLS'),
                          h('div', { className: 'dnh-muted', style: { marginTop: 4 } },
                            `HTTP: ${xrayResult.direct?.http?.statusLine || xrayResult.direct?.http?.error || 'N/A'}`
                          ),
                          xrayResult.direct?.tls &&
                            h('div', { className: 'dnh-muted' },
                              xrayResult.direct.tls.ok
                                ? `TLS: ${xrayResult.direct.tls.protocol || ''} · CN=${xrayResult.direct.tls.subject || '-'} · ${xrayResult.direct.tls.authorized ? 'Valid' : xrayResult.direct.tls.authError}`
                                : `TLS Error: ${xrayResult.direct.tls.error}`
                            )
                        )
                      )
                    )
                ),

                // Dev Proxy Sync (Git / npm / pnpm / pip)
                overview?.devProxy &&
                  h(
                    'div',
                    { className: 'dnh-card' },
                    h(
                      'div',
                      { className: 'dnh-card-head' },
                      h('h3', { className: 'dnh-card-title' }, isZh ? '终端与包管理器代理一键对齐' : 'Dev Tool Proxy Sync (Git / npm / pnpm / pip)'),
                      h(
                        'div',
                        { className: 'dnh-actions' },
                        ['git', 'npm', 'pnpm', 'pip'].map((k) =>
                          h('label', { key: k, style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' } },
                            h('input', {
                              type: 'checkbox',
                              checked: Boolean(syncTargets[k]),
                              onChange: (e) => setSyncTargets((prev) => ({ ...prev, [k]: e.target.checked })),
                            }),
                            k
                          )
                        ),
                        h(
                          'button',
                          { className: 'dnh-btn dnh-btn-primary dnh-btn-sm', disabled: busy || !overview.devProxy.detectedProxyUrl, onClick: () => syncDevProxy('sync') },
                          isZh ? '一键同步勾选' : 'Sync selected'
                        ),
                        h(
                          'button',
                          { className: 'dnh-btn dnh-btn-danger dnh-btn-sm', disabled: busy, onClick: () => syncDevProxy('clear') },
                          isZh ? '清空勾选' : 'Clear selected'
                        )
                      )
                    ),
                    h(
                      'table',
                      { className: 'dnh-table' },
                      h('thead', null, h('tr', null, h('th', null, 'Tool'), h('th', null, 'HTTP Proxy'), h('th', null, 'HTTPS Proxy'), h('th', null, 'Status'))),
                      h(
                        'tbody',
                        null,
                        [
                          ['Git (--global)', overview.devProxy.tools?.git?.httpProxy, overview.devProxy.tools?.git?.httpsProxy],
                          ['npm', overview.devProxy.tools?.npm?.httpProxy, overview.devProxy.tools?.npm?.httpsProxy],
                          ['pnpm', overview.devProxy.tools?.pnpm?.httpProxy, overview.devProxy.tools?.pnpm?.httpsProxy],
                          ['pip (pip.ini/conf)', overview.devProxy.tools?.pip?.httpProxy, overview.devProxy.tools?.pip?.httpsProxy],
                          ['Process Env', overview.devProxy.tools?.env?.httpProxy, overview.devProxy.tools?.env?.httpsProxy],
                          ['OS System Proxy', overview.devProxy.tools?.system?.enabled ? overview.devProxy.tools?.system?.httpProxy : null, null],
                        ].map(([name, hp, hsp]) =>
                          h('tr', { key: name },
                            h('td', { style: { fontWeight: 500 } }, name),
                            h('td', { className: 'dnh-mono' }, hp || '—'),
                            h('td', { className: 'dnh-mono' }, hsp || '—'),
                            h('td', null, h('span', { className: badgeCls(hp || hsp ? 'ok' : 'info') }, hp || hsp ? (isZh ? '已配置' : 'Set') : (isZh ? '直连/未设' : 'Direct')))
                          )
                        )
                      )
                    ),
                    overview.devProxy.shellSnippets &&
                      h('div', { className: 'dnh-actions' },
                        h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText('ps-env', overview.devProxy.shellSnippets.powershell) }, copied === 'ps-env' ? '✓ 已复制' : 'PowerShell'),
                        h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText('sh-env', overview.devProxy.shellSnippets.bash) }, copied === 'sh-env' ? '✓ 已复制' : 'Bash / Zsh'),
                        h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText('fi-env', overview.devProxy.shellSnippets.fish) }, copied === 'fi-env' ? '✓ 已复制' : 'Fish')
                      )
                  )
              ),

            // ==================== TAB 2: PORT RADAR & MULTI-LINE SHARE ====================
            tab === 'ports' &&
              h(
                React.Fragment,
                null,
                // 4-Line Status Strip
                h(
                  'div',
                  { className: 'dnh-grid-4' },
                  h('div', { className: 'dnh-stat' },
                    h('div', { className: 'dnh-card-head' }, h('strong', null, isZh ? '线路 1 · 内置反代' : 'Line 1 · Built-in'), h('span', { className: badgeCls('ok') }, `${activeShares.length} LIVE`)),
                    h('div', { className: 'dnh-muted' }, isZh ? '零依赖 · LAN / Tailscale · Token 保护' : 'Zero-dep · LAN / Tailscale · Bearer token')
                  ),
                  h('div', { className: 'dnh-stat' },
                    h('div', { className: 'dnh-card-head' },
                      h('strong', null, isZh ? '线路 2 · Cloudflare' : 'Line 2 · Cloudflare'),
                      h('span', { className: badgeCls(linesStatus?.cloudflared?.installed ? 'ok' : 'info') },
                        linesStatus?.cloudflared?.installed ? `${activeTunnels.length} LIVE` : (isZh ? '未安装' : 'Optional')
                      )
                    ),
                    h('div', { className: 'dnh-muted' },
                      linesStatus?.cloudflared?.installed
                        ? (isZh ? '一键生成公网 HTTPS（自动串联 Token 鉴权）' : 'Instant public HTTPS with Token guard')
                        : (linesStatus?.cloudflared?.installHint || 'Install cloudflared')
                    )
                  ),
                  h('div', { className: 'dnh-stat' },
                    h('div', { className: 'dnh-card-head' },
                      h('strong', null, isZh ? '线路 3 · Caddy v2' : 'Line 3 · Caddy v2'),
                      h('span', { className: badgeCls(linesStatus?.caddy?.running ? 'ok' : linesStatus?.caddy?.installed ? 'accent' : 'info') },
                        linesStatus?.caddy?.running ? 'RUNNING' : linesStatus?.caddy?.installed ? (linesStatus.caddy.version || 'Ready') : (isZh ? '未安装' : 'Optional')
                      )
                    ),
                    h('div', { className: 'dnh-muted' }, isZh ? '多路由单端口聚合 · 自动 HTTPS' : 'Multi-route gateway · Auto HTTPS')
                  ),
                  h('div', { className: 'dnh-stat' },
                    h('div', { className: 'dnh-card-head' },
                      h('strong', null, isZh ? '线路 4 · SSH 隧道' : 'Line 4 · SSH Tunnel'),
                      h('span', { className: badgeCls(linesStatus?.ssh?.installed ? 'ok' : 'info') }, linesStatus?.ssh?.installed ? 'Ready' : 'N/A')
                    ),
                    h('div', { className: 'dnh-actions', style: { marginTop: 4 } },
                      h('button', {
                        className: 'dnh-btn dnh-btn-sm',
                        onClick: () => copyText('ssh-rev', `ssh -N -o ServerAliveInterval=30 -R 127.0.0.1:1${shareTargetPort}:127.0.0.1:${shareTargetPort} <user>@<vps-host>`),
                      }, copied === 'ssh-rev' ? '✓ 已复制' : (isZh ? '复制反向隧道命令' : 'Copy SSH -R'))
                    )
                  )
                ),

                // Create Share / Tunnel Card
                h(
                  'div',
                  { className: 'dnh-card' },
                  h(
                    'div',
                    { className: 'dnh-card-head' },
                    h('h3', { className: 'dnh-card-title' }, isZh ? '多线路共享启动器' : 'Multi-Line Port Share Launcher'),
                    h('span', { className: 'dnh-muted' }, isZh ? '支持 SSE 零缓冲透传、断流止损、Token 保护、手机扫码二维码与实时请求日志' : 'SSE zero-buffer, disconnect-abort, Bearer token, QR code & live request logs')
                  ),
                  h(
                    'div',
                    { className: 'dnh-actions' },
                    h('span', { className: 'dnh-muted' }, isZh ? '本机端口' : 'Target port'),
                    h('input', { className: 'dnh-input', style: { width: 92 }, value: shareTargetPort, onChange: (e) => setShareTargetPort(e.target.value), placeholder: '8045' }),
                    h('span', { className: 'dnh-muted' }, isZh ? '监听端口(0=自动)' : 'Listen(0=auto)'),
                    h('input', { className: 'dnh-input', style: { width: 88 }, value: shareListenPort, onChange: (e) => setShareListenPort(e.target.value), placeholder: '0' }),
                    h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' } },
                      h('input', { type: 'checkbox', checked: shareRequireToken, onChange: (e) => setShareRequireToken(e.target.checked) }),
                      isZh ? 'Token 保护' : 'Bearer token'
                    ),
                    h('button', { className: 'dnh-btn dnh-btn-primary', disabled: busy, onClick: () => createBuiltinShare() }, isZh ? '启动局域网/Tailscale 共享' : 'Start LAN/Tailscale Share'),
                    h('button', {
                      className: 'dnh-btn',
                      disabled: busy,
                      onClick: () => startCloudflaredTunnel({ targetPort: Number(shareTargetPort), label: `Port :${shareTargetPort}` }),
                    }, isZh ? '启动公网 HTTPS 隧道 (Cloudflare)' : 'Start Public HTTPS Tunnel')
                  ),

                  latestToken &&
                    h('div', { className: 'dnh-toast' },
                      h('span', { className: 'dnh-mono' }, `${isZh ? '访问令牌（一次性展示）' : 'Access Token'}: ${latestToken.token}`),
                      h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText('share-tok', latestToken.token) }, copied === 'share-tok' ? '✓ 已复制' : '复制 Token')
                    ),

                  shareTestResult &&
                    h('div', { className: 'dnh-toast', 'data-kind': shareTestResult.ok ? 'info' : 'error' },
                      h('span', null, shareTestResult.ok ? `Test OK: HTTP ${shareTestResult.status} (${shareTestResult.latencyMs}ms)` : `Test Failed: ${shareTestResult.error}`),
                      h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => setShareTestResult(null) }, '×')
                    ),

                  // Active Cloudflare Tunnels
                  activeTunnels.map((tn) =>
                    h('div', { key: tn.id, className: 'dnh-stat', style: { gap: 6, borderColor: 'rgba(37,99,235,0.4)' } },
                      h('div', { className: 'dnh-card-head' },
                        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                          h('span', { className: 'dnh-dot dnh-dot-green' }),
                          h('strong', null, `Cloudflare HTTPS · ${tn.label}`),
                          h('span', { className: badgeCls('accent') }, tn.publicUrl)
                        ),
                        h('div', { className: 'dnh-actions' },
                          h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText(`cf-${tn.id}`, tn.publicUrl) }, copied === `cf-${tn.id}` ? '✓' : '复制公网 URL'),
                          h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => setQrModal({ title: tn.label, url: tn.publicUrl }) }, '二维码'),
                          h('button', { className: 'dnh-btn dnh-btn-danger dnh-btn-sm', disabled: busy, onClick: () => stopCloudflaredTunnel(tn.id) }, isZh ? '关闭隧道' : 'Stop')
                        )
                      )
                    )
                  ),

                  // Active Built-in Shares
                  activeShares.map((s) => {
                    const bestUrl = s.urls?.tailscale || s.urls?.lan || s.urls?.local;
                    return h('div', { key: s.id, className: 'dnh-stat', style: { gap: 8 } },
                      h('div', { className: 'dnh-card-head' },
                        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                          h('span', { className: 'dnh-dot dnh-dot-green' }),
                          h('strong', null, `${s.label}  :${s.listenPort} → 127.0.0.1:${s.targetPort}`),
                          s.requireToken && h('span', { className: badgeCls('accent') }, `Token ${s.tokenHint}`),
                          h('span', { className: badgeCls('ok') }, `${s.requestCount} reqs`)
                        ),
                        h('div', { className: 'dnh-actions' },
                          s.urls?.tailscale && h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText(`ts-${s.id}`, s.urls.tailscale) }, copied === `ts-${s.id}` ? '✓' : 'Tailscale URL'),
                          s.urls?.lan && h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText(`lan-${s.id}`, s.urls.lan) }, copied === `lan-${s.id}` ? '✓' : 'LAN URL'),
                          bestUrl && h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => setQrModal({ title: s.label, url: bestUrl }) }, isZh ? '扫码 QR' : 'QR'),
                          linesStatus?.cloudflared?.installed &&
                            h('button', { className: 'dnh-btn dnh-btn-sm', disabled: busy, onClick: () => startCloudflaredTunnel({ shareId: s.id, label: s.label }) }, isZh ? '挂公网隧道' : '+ Public Tunnel'),
                          h('button', { className: 'dnh-btn dnh-btn-sm', disabled: busy, onClick: () => testBuiltinShare(s.id) }, isZh ? '实测' : 'Test'),
                          h('button', { className: 'dnh-btn dnh-btn-danger dnh-btn-sm', disabled: busy, onClick: () => stopBuiltinShare(s.id) }, isZh ? '停止' : 'Stop')
                        )
                      ),
                      h('div', { className: 'dnh-muted dnh-mono' },
                        [s.urls?.tailscale && `Tailscale: ${s.urls.tailscale}`, s.urls?.lan && `LAN: ${s.urls.lan}`, `Local: ${s.urls?.local}`].filter(Boolean).join('  |  ')
                      ),
                      s.recentLogs?.length > 0 &&
                        h('pre', { className: 'dnh-code', style: { maxHeight: 110, overflowY: 'auto' } },
                          s.recentLogs.slice().reverse().map((l) => `${l.at.slice(11, 19)} ${l.clientIp} ${l.method} ${l.path} -> ${l.status} (${l.latencyMs}ms)`).join('\n')
                        )
                    );
                  })
                ),

                // Port Radar
                h(
                  'div',
                  { className: 'dnh-card' },
                  h(
                    'div',
                    { className: 'dnh-card-head' },
                    h('h3', { className: 'dnh-card-title' }, isZh ? `跨平台活跃监听端口雷达 (${portData?.total ?? '…'})` : `Listening Port Radar (${portData?.total ?? '…'})`),
                    h('button', { className: 'dnh-btn dnh-btn-sm', disabled: portBusy, onClick: refreshPorts }, portBusy ? (isZh ? '扫描中…' : 'Scanning…') : (isZh ? '重新扫描' : 'Rescan'))
                  ),
                  h(
                    'table',
                    { className: 'dnh-table' },
                    h('thead', null, h('tr', null, h('th', null, 'Port'), h('th', null, 'Service'), h('th', null, 'Process / PID'), h('th', null, 'Scope'), h('th', null, 'Action'))),
                    h(
                      'tbody',
                      null,
                      (portData?.ports || []).map((p) =>
                        h('tr', { key: `${p.port}-${p.pid}` },
                          h('td', { className: 'dnh-mono', style: { fontWeight: 600 } }, `:${p.port}`),
                          h('td', null,
                            h('span', { className: badgeCls(p.category === 'ai' ? 'accent' : p.category === 'proxy' ? 'warn' : 'info'), style: { marginRight: 6 } }, p.category.toUpperCase()),
                            p.tag
                          ),
                          h('td', { className: 'dnh-muted dnh-mono' }, `${p.process} (${p.pid})`),
                          h('td', null, h('span', { className: badgeCls(p.scope === 'lan' ? 'ok' : 'info') }, p.scope === 'lan' ? (isZh ? '局域网可见' : 'LAN') : (isZh ? '仅本机' : 'Loopback'))),
                          h('td', null,
                            h('button', { className: 'dnh-btn dnh-btn-sm', disabled: busy, onClick: () => createBuiltinShare(p.port, p.tag) }, isZh ? '一键共享' : 'Share')
                          )
                        )
                      )
                    )
                  )
                )
              ),

            // ==================== TAB 3: AI ENDPOINT LAB ====================
            tab === 'ailab' &&
              h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'dnh-card' },
                  h('div', { className: 'dnh-card-head' },
                    h('h3', { className: 'dnh-card-title' }, isZh ? '本机 AI 引擎自动发现（Ollama / LM Studio / vLLM / LoomGate / Antigravity）' : 'Auto-Discovered Local AI Engines'),
                    h('button', { className: 'dnh-btn dnh-btn-sm', onClick: loadOverview }, isZh ? '重新探测' : 'Rescan')
                  ),
                  h(
                    'div',
                    { className: 'dnh-grid-4' },
                    (overview?.aiLocal?.endpoints || []).map((ep) =>
                      h('div', { key: ep.id, className: 'dnh-stat' },
                        h('div', { className: 'dnh-card-head' },
                          h('strong', null, ep.name),
                          h('span', { className: badgeCls(ep.running ? 'ok' : 'info') }, ep.running ? `${ep.latencyMs}ms` : (isZh ? '未运行' : 'Off'))
                        ),
                        h('div', { className: 'dnh-muted dnh-mono' }, ep.baseUrl),
                        ep.running &&
                          h('button', { className: 'dnh-btn dnh-btn-sm', style: { marginTop: 6, alignSelf: 'flex-start' }, onClick: () => runAiProbe(ep.baseUrl) }, isZh ? '拉取模型列表' : 'Probe /models')
                      )
                    )
                  )
                ),

                h(
                  'div',
                  { className: 'dnh-card' },
                  h('h3', { className: 'dnh-card-title' }, isZh ? '端点测速 + 真实流式 TTFT / tok/s 基准实验室' : 'Endpoint Probe & Streaming TTFT / tok/s Benchmark'),
                  h('div', { className: 'dnh-actions' },
                    h('input', { className: 'dnh-input', style: { flex: '2 1 260px' }, value: aiUrl, onChange: (e) => setAiUrl(e.target.value), placeholder: 'http://127.0.0.1:11434/v1  or  https://api.deepseek.com/v1' }),
                    h('input', { className: 'dnh-input', type: 'password', style: { flex: '1 1 170px' }, value: aiKey, onChange: (e) => setAiKey(e.target.value), placeholder: isZh ? '可选临时 API Key（不落盘）' : 'Optional ephemeral API Key' }),
                    h('button', { className: 'dnh-btn dnh-btn-primary', disabled: aiBusy, onClick: () => runAiProbe() }, aiBusy ? (isZh ? '拉取中…' : 'Probing…') : (isZh ? '1. 拉取模型' : '1. Probe /models'))
                  ),
                  h('div', { className: 'dnh-actions' },
                    h('input', { className: 'dnh-input', style: { flex: '1 1 240px' }, value: aiModel, onChange: (e) => setAiModel(e.target.value), placeholder: isZh ? '填写或点击下方模型 ID 进行真实流式测速（max_tokens=32）' : 'Model ID for streaming TTFT benchmark (max_tokens=32)' }),
                    h('button', { className: 'dnh-btn', disabled: aiBenchBusy || !aiModel.trim(), onClick: runAiBenchmark }, aiBenchBusy ? (isZh ? '流式测速中…' : 'Benchmarking…') : (isZh ? '2. 流式 TTFT / tok/s 测速' : '2. Run Streaming Benchmark'))
                  ),

                  aiBench &&
                    h('div', { className: 'dnh-grid-4' },
                      h('div', { className: 'dnh-stat' },
                        h('span', { className: 'dnh-stat-lbl' }, 'TTFT (首字延迟)'),
                        h('span', { className: 'dnh-stat-val', style: { color: aiBench.ok ? '#059669' : '#dc2626' } }, aiBench.ok ? `${aiBench.ttftMs} ms` : aiBench.error)
                      ),
                      h('div', { className: 'dnh-stat' },
                        h('span', { className: 'dnh-stat-lbl' }, isZh ? '生成吞吐' : 'Throughput'),
                        h('span', { className: 'dnh-stat-val' }, aiBench.ok ? `${aiBench.tokensPerSec} tok/s` : '—')
                      ),
                      h('div', { className: 'dnh-stat' },
                        h('span', { className: 'dnh-stat-lbl' }, isZh ? '总耗时' : 'Total Time'),
                        h('span', { className: 'dnh-stat-val' }, `${aiBench.totalMs ?? 0} ms`)
                      ),
                      h('div', { className: 'dnh-stat' },
                        h('span', { className: 'dnh-stat-lbl' }, isZh ? '实际响应模型' : 'Actual Model'),
                        h('span', { className: 'dnh-mono', style: { fontWeight: 600, fontSize: 12 } }, aiBench.actualModel || aiBench.model || '—')
                      )
                    ),

                  aiResult &&
                    h(
                      React.Fragment,
                      null,
                      h('div', { className: 'dnh-actions' },
                        h('span', { className: badgeCls(aiResult.ok ? 'ok' : aiResult.status === 401 ? 'warn' : 'fail') }, aiResult.status ? `HTTP ${aiResult.status}` : 'Error'),
                        h('span', { className: badgeCls('accent') }, `${aiResult.latencyMs} ms`),
                        h('span', { className: badgeCls('info') }, `${aiResult.modelCount} ${isZh ? '个模型' : 'models'}`),
                        aiResult.snippets &&
                          [
                            ['openaiEnv', 'OpenAI Env'],
                            ['claudeEnv', 'Claude Code'],
                            ['codexToml', 'Codex TOML'],
                            ['geminiEnv', 'Gemini CLI'],
                            ['curl', 'cURL'],
                          ].map(([k, lbl]) =>
                            h('button', { key: k, className: 'dnh-btn dnh-btn-sm', onClick: () => copyText(`sn-${k}`, aiResult.snippets[k]) }, copied === `sn-${k}` ? `✓ ${lbl}` : `复制 ${lbl}`)
                          )
                      ),
                      aiResult.error && h('div', { className: 'dnh-muted', style: { color: '#dc2626' } }, aiResult.error),
                      aiResult.preview && h('pre', { className: 'dnh-code' }, aiResult.preview),
                      aiResult.models?.length > 0 &&
                        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 160, overflowY: 'auto' } },
                          aiResult.models.map((m) =>
                            h('button', {
                              key: m,
                              className: 'dnh-chip dnh-mono',
                              style: aiModel === m ? { borderColor: '#2563eb', color: '#2563eb' } : undefined,
                              onClick: () => { setAiModel(m); copyText(`mod-${m}`, m); },
                            }, copied === `mod-${m}` ? `✓ ${m}` : m)
                          )
                        )
                    )
                )
              ),

            // ==================== TAB 4: MIHOMO LIVE COCKPIT ====================
            tab === 'mihomo' &&
              mihomo?.available &&
              h(
                React.Fragment,
                null,
                h('div', { className: 'dnh-grid-4' },
                  h('div', { className: 'dnh-stat' },
                    h('span', { className: 'dnh-stat-lbl' }, isZh ? '实时下行 / 上行' : 'Down / Up Speed'),
                    h('span', { className: 'dnh-stat-val', style: { color: '#059669' } }, `↓ ${formatSpeed(mihomo.traffic?.downloadBps)}`),
                    h('span', { className: 'dnh-muted' }, `↑ ${formatSpeed(mihomo.traffic?.uploadBps)}`)
                  ),
                  h('div', { className: 'dnh-stat' },
                    h('span', { className: 'dnh-stat-lbl' }, isZh ? '累计流量' : 'Total Traffic'),
                    h('span', { className: 'dnh-stat-val' }, formatBytes(mihomo.traffic?.downloadTotal)),
                    h('span', { className: 'dnh-muted' }, `↑ ${formatBytes(mihomo.traffic?.uploadTotal)}`)
                  ),
                  h('div', { className: 'dnh-stat' },
                    h('span', { className: 'dnh-stat-lbl' }, isZh ? '活跃连接 & 通道' : 'Active Conns & IPC'),
                    h('span', { className: 'dnh-stat-val' }, `${mihomo.traffic?.activeConnections ?? 0}`),
                    h('span', { className: 'dnh-muted' }, `TUN=${mihomo.tunEnabled ? mihomo.tunDevice || 'ON' : 'OFF'} · ${mihomo.transport}`)
                  ),
                  h('div', { className: 'dnh-stat' },
                    h('span', { className: 'dnh-stat-lbl' }, isZh ? '代理模式（实时切换）' : 'Proxy Mode (Live)'),
                    h('div', { className: 'dnh-actions', style: { marginTop: 4 } },
                      ['rule', 'global', 'direct'].map((m) =>
                        h('button', {
                          key: m,
                          className: mihomo.mode === m ? 'dnh-btn dnh-btn-primary dnh-btn-sm' : 'dnh-btn dnh-btn-sm',
                          disabled: busy,
                          onClick: () => mihomoOp({ op: 'set_mode', mode: m }, `Mihomo → ${m.toUpperCase()}`),
                        }, m === 'rule' ? (isZh ? '规则' : 'Rule') : m === 'global' ? (isZh ? '全局' : 'Global') : (isZh ? '直连' : 'Direct'))
                      )
                    )
                  )
                ),

                selectedGroupObj &&
                  h('div', { className: 'dnh-card' },
                    h('div', { className: 'dnh-card-head' },
                      h('div', { className: 'dnh-actions' },
                        h('h3', { className: 'dnh-card-title' }, isZh ? '节点实时切换' : 'Live Node Switcher'),
                        (mihomo.groups || []).map((g) =>
                          h('button', {
                            key: g.name,
                            className: selectedGroupObj.name === g.name ? 'dnh-btn dnh-btn-primary dnh-btn-sm' : 'dnh-btn dnh-btn-sm',
                            onClick: () => setMihomoGroup(g.name),
                          }, `${g.name} (${g.now})`)
                        )
                      ),
                      h('div', { className: 'dnh-actions' },
                        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' } },
                          h('input', { type: 'checkbox', checked: mihomoAuto, onChange: (e) => setMihomoAuto(e.target.checked) }),
                          isZh ? '2.5s 自动刷新' : 'Auto refresh'
                        ),
                        h('button', { className: 'dnh-btn dnh-btn-sm', onClick: refreshMihomo }, isZh ? '立即刷新' : 'Refresh')
                      )
                    ),
                    h('div', { className: 'dnh-node-grid' },
                      (selectedGroupObj.nodes || []).map((n) => {
                        const liveDelay = nodeDelays[n.name] ?? n.delay;
                        const isSel = selectedGroupObj.now === n.name;
                        return h('div', {
                          key: n.name,
                          className: 'dnh-node',
                          'data-selected': String(isSel),
                          onClick: () => mihomoOp({ op: 'select_proxy', group: selectedGroupObj.name, node: n.name }, `${selectedGroupObj.name} → ${n.name}`),
                        },
                          h('div', { style: { fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: n.name }, n.name),
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
                            h('span', { className: 'dnh-muted', style: { fontSize: 11 } }, n.type),
                            h('button', {
                              className: 'dnh-btn dnh-btn-sm',
                              style: { padding: '1px 6px', fontSize: 10.5 },
                              onClick: (e) => { e.stopPropagation(); mihomoOp({ op: 'test_delay', proxyName: n.name }); },
                            }, liveDelay ? `${liveDelay}ms` : (isZh ? '测速' : 'Ping'))
                          )
                        );
                      })
                    )
                  ),

                h('div', { className: 'dnh-card' },
                  h('div', { className: 'dnh-card-head' },
                    h('h3', { className: 'dnh-card-title' }, `${isZh ? '实时连接追踪' : 'Live Connections'} (${mihomo.filteredConnectionCount ?? 0})`),
                    h('div', { className: 'dnh-actions' },
                      h('input', {
                        className: 'dnh-input',
                        style: { width: 220, padding: '4px 9px', fontSize: 12 },
                        value: connFilter,
                        onChange: (e) => setConnFilter(e.target.value),
                        placeholder: isZh ? '搜索进程/域名（如 Weixin / github）' : 'Filter process / host',
                      }),
                      h('button', {
                        className: 'dnh-btn dnh-btn-danger dnh-btn-sm',
                        disabled: busy,
                        onClick: () => mihomoOp({ op: 'close_connection', connectionId: 'all' }, isZh ? '已断开全部活跃连接' : 'Closed all connections'),
                      }, isZh ? '断开全部' : 'Close all')
                    )
                  ),
                  h('table', { className: 'dnh-table' },
                    h('thead', null, h('tr', null, h('th', null, 'Process'), h('th', null, 'Target Host'), h('th', null, 'Chain / Rule'), h('th', null, 'Traffic'), h('th', null, 'Actions'))),
                    h('tbody', null,
                      (mihomo.connections || []).slice(0, 25).map((c) =>
                        h('tr', { key: c.id },
                          h('td', { className: 'dnh-mono', style: { fontWeight: 500 } }, c.process || '—'),
                          h('td', { className: 'dnh-mono', style: { maxWidth: 230, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: `${c.host}:${c.port}` }, `${c.host}:${c.port}`),
                          h('td', null,
                            h('span', { className: badgeCls(c.chain.includes('DIRECT') ? 'ok' : 'accent') }, c.chain || '—'),
                            h('div', { className: 'dnh-muted', style: { fontSize: 11 } }, c.rule)
                          ),
                          h('td', { className: 'dnh-mono dnh-muted' }, `↓${formatBytes(c.download)}`),
                          h('td', null,
                            h('div', { className: 'dnh-actions' },
                              c.host && !/^\d+\.\d+\.\d+\.\d+$/.test(c.host) &&
                                h('button', {
                                  className: 'dnh-btn dnh-btn-sm',
                                  onClick: () => mihomoOp({ op: 'add_direct_rule', ruleType: 'DOMAIN-SUFFIX', value: c.host }, isZh ? `已添加 ${c.host} 到直连` : `Added ${c.host} DIRECT`),
                                }, isZh ? '加直连' : 'Direct'),
                              h('button', {
                                className: 'dnh-btn dnh-btn-danger dnh-btn-sm',
                                onClick: () => mihomoOp({ op: 'close_connection', connectionId: c.id }),
                              }, isZh ? '断开' : 'Kill')
                            )
                          )
                        )
                      )
                    )
                  )
                )
              ),

            // ==================== TAB 5: AUTO-DISCOVERED ECOSYSTEM ====================
            tab === 'ecosystem' &&
              overview &&
              h(
                React.Fragment,
                null,
                eco.tailscale &&
                  h('div', { className: 'dnh-card' },
                    h('div', { className: 'dnh-card-head' },
                      h('h3', { className: 'dnh-card-title' }, `Tailscale Mesh (${overview.tailscale?.onlinePeersCount || 0}/${overview.tailscale?.totalPeersCount || 0})`),
                      h('span', { className: badgeCls(overview.tailscale?.running ? 'ok' : 'info') }, `${overview.summary?.tailscaleIp || ''} · ${overview.tailscale?.backendState}`)
                    ),
                    h('div', { className: 'dnh-grid-2' },
                      h('div', { className: 'dnh-stat' },
                        h('strong', null, isZh ? '本机跨网共享坐标' : 'This Host Mesh Coordinates'),
                        h('div', { className: 'dnh-muted dnh-mono' }, `Tailscale IP: ${overview.summary?.tailscaleIp || '—'}`),
                        h('div', { className: 'dnh-muted dnh-mono' }, `MagicDNS: ${overview.summary?.tailscaleDns || '—'}`),
                        h('div', { className: 'dnh-actions', style: { marginTop: 6 } },
                          overview.summary?.recommendedAntigravityUrl &&
                            h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText('eco-ag', overview.summary.recommendedAntigravityUrl) }, copied === 'eco-ag' ? '✓ 已复制' : '复制 API URL'),
                          overview.summary?.tailscaleIp &&
                            h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => setQrModal({ title: 'Tailscale API', url: overview.summary.recommendedAntigravityUrl }) }, isZh ? '扫码 QR' : 'QR')
                        )
                      ),
                      overview.summary?.sshJumpSnippet &&
                        h('div', { className: 'dnh-stat' },
                          h('div', { className: 'dnh-card-head' },
                            h('strong', null, isZh ? 'SSH ProxyJump 跳板配置' : 'SSH ProxyJump Template'),
                            h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText('ssh-jump', overview.summary.sshJumpSnippet) }, copied === 'ssh-jump' ? '✓ 已复制' : '复制')
                          ),
                          h('pre', { className: 'dnh-code', style: { fontSize: 11 } }, overview.summary.sshJumpSnippet)
                        )
                    )
                  ),

                (eco.antigravity || eco.loomgate || eco.ccSwitch || eco.v2rayn) &&
                  h('div', { className: 'dnh-grid-3' },
                    eco.antigravity &&
                      h('div', { className: 'dnh-card' },
                        h('div', { className: 'dnh-card-head' },
                          h('h3', { className: 'dnh-card-title' }, 'Antigravity Tools'),
                          h('span', { className: badgeCls(overview.gateways.antigravity.allowLanAccess ? 'ok' : 'warn') }, overview.gateways.antigravity.allowLanAccess ? 'LAN ON' : 'Loopback')
                        ),
                        h('div', { className: 'dnh-muted' }, `:${overview.gateways.antigravity.port} · autoStart=${overview.gateways.antigravity.autoStart}`),
                        h('button', {
                          className: 'dnh-btn dnh-btn-sm',
                          disabled: busy,
                          onClick: async () => {
                            setBusy(true);
                            try {
                              const res = await apiCall('api/dsh-net-hub/antigravity/lan', 'POST', { allowLan: !overview.gateways.antigravity.allowLanAccess });
                              notify(res.ok ? res.note : res.error, res.ok ? 'info' : 'error');
                              await loadOverview();
                            } finally { setBusy(false); }
                          },
                        }, overview.gateways.antigravity.allowLanAccess ? (isZh ? '切换为仅本机' : 'Loopback only') : (isZh ? '开启局域网监听' : 'Enable LAN'))
                      ),
                    eco.loomgate &&
                      h('div', { className: 'dnh-card' },
                        h('div', { className: 'dnh-card-head' },
                          h('h3', { className: 'dnh-card-title' }, 'LoomGate'),
                          h('span', { className: badgeCls('ok') }, `:${overview.gateways.loomgate.port}`)
                        ),
                        h('div', { className: 'dnh-muted dnh-mono' }, overview.gateways.loomgate.baseUrlLocal)
                      ),
                    eco.v2rayn &&
                      h('div', { className: 'dnh-card' },
                        h('div', { className: 'dnh-card-head' },
                          h('h3', { className: 'dnh-card-title' }, 'v2rayN'),
                          h('span', { className: badgeCls(overview.v2rayn.running ? 'ok' : 'info') }, overview.v2rayn.running ? 'Running' : 'Installed')
                        ),
                        h('div', { className: 'dnh-muted dnh-mono' }, `:${overview.v2rayn.primaryPort} · TUN=${overview.v2rayn.tun?.enabled ? 'ON' : 'OFF'}`),
                        h('div', { className: 'dnh-actions' },
                          Object.entries(overview.v2rayn.cores || {}).filter(([, v]) => v).map(([k]) => h('span', { key: k, className: badgeCls('ok') }, k))
                        )
                      ),
                    eco.ccSwitch &&
                      h('div', { className: 'dnh-card' },
                        h('div', { className: 'dnh-card-head' },
                          h('h3', { className: 'dnh-card-title' }, 'CC Switch'),
                          h('span', { className: badgeCls('ok') }, 'Installed')
                        ),
                        h('div', { className: 'dnh-muted' }, `Codex=${overview.gateways.ccSwitch.currentProviderCodex || '—'} · localProxy=${overview.gateways.ccSwitch.enableLocalProxy}`)
                      )
                  ),

                eco.caddy &&
                  h('div', { className: 'dnh-card' },
                    h('div', { className: 'dnh-card-head' },
                      h('h3', { className: 'dnh-card-title' }, `Caddy ${overview.caddy?.version || 'v2'} Studio`),
                      h('span', { className: badgeCls(overview.caddy?.running ? 'ok' : 'info') }, overview.caddy?.running ? `Running (PID ${overview.caddy.managedPid || 'ext'})` : (isZh ? '未运行' : 'Stopped'))
                    ),
                    h('div', { className: 'dnh-actions' },
                      h('input', { className: 'dnh-input', style: { width: 170 }, value: caddyListen, onChange: (e) => setCaddyListen(e.target.value) }),
                      h('button', {
                        className: 'dnh-btn dnh-btn-sm',
                        disabled: busy,
                        onClick: async () => {
                          setBusy(true);
                          try {
                            const res = await apiCall('api/dsh-net-hub/caddy/preview', 'POST', { listenAddr: caddyListen });
                            if (res.caddyfile) { setCaddyText(res.caddyfile); setCaddyDirty(true); }
                            notify(res.ok ? 'Caddyfile Valid!' : res.validation?.stderr || 'Validation failed', res.ok ? 'info' : 'error');
                          } finally { setBusy(false); }
                        },
                      }, isZh ? '生成并校验' : 'Validate'),
                      h('button', {
                        className: 'dnh-btn dnh-btn-primary dnh-btn-sm',
                        disabled: busy,
                        onClick: async () => {
                          setBusy(true);
                          try {
                            const res = await apiCall('api/dsh-net-hub/caddy/control', 'POST', { action: 'start', caddyfile: caddyText });
                            notify(res.ok ? `Caddy started (PID ${res.pid || 'reloaded'})` : res.error || 'Start failed', res.ok ? 'info' : 'error');
                            await loadOverview();
                          } finally { setBusy(false); }
                        },
                      }, isZh ? '启动 / 热重载' : 'Start / Reload'),
                      h('button', {
                        className: 'dnh-btn dnh-btn-danger dnh-btn-sm',
                        disabled: busy || !overview.caddy?.running,
                        onClick: async () => {
                          setBusy(true);
                          try {
                            const res = await apiCall('api/dsh-net-hub/caddy/control', 'POST', { action: 'stop' });
                            notify(res.ok ? 'Caddy stopped' : res.error || 'Stop failed', res.ok ? 'info' : 'error');
                            await loadOverview();
                          } finally { setBusy(false); }
                        },
                      }, isZh ? '停止' : 'Stop')
                    ),
                    h('textarea', {
                      className: 'dnh-textarea',
                      value: caddyText,
                      onChange: (e) => { setCaddyText(e.target.value); setCaddyDirty(true); },
                    })
                  )
              )
          ),

          // Settings Modal
          settingsOpen &&
            h('div', { className: 'dnh-modal-mask', onClick: () => setSettingsOpen(false) },
              h('div', { className: 'dnh-modal', role: 'dialog', 'aria-modal': 'true', onClick: (e) => e.stopPropagation() },
                h('div', { className: 'dnh-card-head' },
                  h('h3', { className: 'dnh-card-title' }, isZh ? '网络中枢设置（~/.dsh/net-hub/settings.json）' : 'Net Hub Settings'),
                  h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => setSettingsOpen(false) }, '×')
                ),
                h('div', { className: 'dnh-field' },
                  h('label', null, isZh ? '自定义内网/校内直连域名（逗号分隔，留空不启用）' : 'Intranet direct domains (comma-separated)'),
                  h('input', { className: 'dnh-input', value: settingsDraft.intranetDomainsText || '', onChange: (e) => setSettingsDraft({ ...settingsDraft, intranetDomainsText: e.target.value }), placeholder: 'example.edu.cn, corp.internal' })
                ),
                h('div', { className: 'dnh-grid-2' },
                  h('div', { className: 'dnh-field' },
                    h('label', null, isZh ? '内网探测主机（可选）' : 'Intranet probe host (optional)'),
                    h('input', { className: 'dnh-input', value: settingsDraft.intranetProbeHost || '', onChange: (e) => setSettingsDraft({ ...settingsDraft, intranetProbeHost: e.target.value }), placeholder: 'hpc.example.edu.cn' })
                  ),
                  h('div', { className: 'dnh-field' },
                    h('label', null, isZh ? '内网探测端口' : 'Intranet probe port'),
                    h('input', { className: 'dnh-input', value: settingsDraft.intranetProbePort || 443, onChange: (e) => setSettingsDraft({ ...settingsDraft, intranetProbePort: e.target.value }) })
                  )
                ),
                h('div', { className: 'dnh-field' },
                  h('label', null, isZh ? 'Caddy 可执行文件路径（留空自动查找 PATH）' : 'Caddy binary path (blank = auto-detect)'),
                  h('input', { className: 'dnh-input', value: settingsDraft.caddyBinary || '', onChange: (e) => setSettingsDraft({ ...settingsDraft, caddyBinary: e.target.value }) })
                ),
                h('div', { className: 'dnh-field' },
                  h('label', null, isZh ? 'cloudflared 可执行文件路径（留空自动查找 PATH）' : 'cloudflared binary path (blank = auto-detect)'),
                  h('input', { className: 'dnh-input', value: settingsDraft.cloudflaredBinary || '', onChange: (e) => setSettingsDraft({ ...settingsDraft, cloudflaredBinary: e.target.value }) })
                ),
                h('div', { className: 'dnh-field' },
                  h('label', null, isZh ? 'v2rayN 目录（可选，留空自动探测）' : 'v2rayN directory (optional)'),
                  h('input', { className: 'dnh-input', value: settingsDraft.v2raynDir || '', onChange: (e) => setSettingsDraft({ ...settingsDraft, v2raynDir: e.target.value }) })
                ),
                h('div', { className: 'dnh-actions', style: { justifyContent: 'flex-end', marginTop: 4 } },
                  h('button', { className: 'dnh-btn', onClick: () => setSettingsOpen(false) }, isZh ? '取消' : 'Cancel'),
                  h('button', { className: 'dnh-btn dnh-btn-primary', disabled: busy, onClick: saveSettings }, isZh ? '保存设置' : 'Save')
                )
              )
            ),

          // QR Code Modal
          qrModal &&
            h('div', { className: 'dnh-modal-mask', onClick: () => setQrModal(null) },
              h('div', { className: 'dnh-modal', style: { width: 320, alignItems: 'center', textAlign: 'center' }, role: 'dialog', 'aria-modal': 'true', onClick: (e) => e.stopPropagation() },
                h('strong', null, qrModal.title),
                h(QrSvg, { text: qrModal.url, size: 210 }),
                h('div', { className: 'dnh-muted dnh-mono', style: { fontSize: 11.5 } }, qrModal.url),
                h('div', { className: 'dnh-actions' },
                  h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => copyText('qr-url', qrModal.url) }, copied === 'qr-url' ? '✓ 已复制' : (isZh ? '复制链接' : 'Copy URL')),
                  h('button', { className: 'dnh-btn dnh-btn-sm', onClick: () => setQrModal(null) }, isZh ? '关闭' : 'Close')
                )
              )
            )
        );
      };
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const Panel = createPanel(ctx);
        const disposeSidebar = ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 65,
              label: () => (getLang(ctx) === 'zh' ? '网络中枢' : 'Net hub'),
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
