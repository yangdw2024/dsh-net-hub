import path from 'node:path';
import { fileExists, probeTcp, readTextSafe, writeFileAtomicWithBackup } from '../utils.js';

function normalizeDomains(domains) {
  const seen = new Set();
  const list = [];
  for (const raw of domains ?? []) {
    const cleaned = String(raw ?? '').trim().replace(/^\*\./, '').replace(/^\+\./, '').toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    if (/[\r\n\0,:`#\s"\\]/.test(cleaned)) {
      throw new Error(`Invalid domain entry: ${cleaned}`);
    }
    seen.add(cleaned);
    list.push(cleaned);
  }
  return list;
}

export function buildClashMergeYaml({
  domains = [],
  campusDns = 'system',
  existingText = '',
} = {}) {
  const safeDns = String(campusDns ?? 'system').trim();
  if (/[\r\n\0"\\]/.test(safeDns)) {
    throw new Error('Invalid campusDns value');
  }
  const cleanDomains = normalizeDomains(domains);
  const directDomains = normalizeDomains([...cleanDomains, 'ts.net']);
  const requiredRules = directDomains.map((d) => `  - DOMAIN-SUFFIX,${d},DIRECT`);

  // Preserve custom user rules (such as WeChat direct rules) already present in prepend-rules
  const extraRules = [];
  if (typeof existingText === 'string' && existingText.trim()) {
    const requiredSet = new Set(requiredRules.map((l) => l.trim().toLowerCase()));
    const lines = existingText.split(/\r?\n/);
    let inPrepend = false;
    for (const rawLine of lines) {
      if (/^prepend-rules:\s*$/.test(rawLine)) {
        inPrepend = true;
        continue;
      }
      if (inPrepend) {
        if (/^\S/.test(rawLine)) break;
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        if (trimmed.startsWith('-') && !requiredSet.has(trimmed.toLowerCase())) {
          extraRules.push(`  ${trimmed}`);
        }
      }
    }
  }

  const dnsLines = cleanDomains.map((d) => `    "+.${d}": "${safeDns}"`);

  return [
    'prepend-rules:',
    ...requiredRules,
    ...extraRules,
    '',
    'dns:',
    '  nameserver-policy:',
    ...dnsLines,
    '',
    'profile:',
    '  store-selected: true',
    '',
  ].join('\n');
}

export function ensureTunExclusionsInConfigYaml(cfgText, excludeCidrs = ['10.0.0.0/8', '100.64.0.0/10']) {
  const missing = excludeCidrs.filter((cidr) => !cfgText.includes(cidr));
  if (missing.length === 0) {
    return { changed: false, missing: [], nextText: cfgText };
  }
  let nextText = cfgText;
  if (/^  route-exclude-address:\s*$/m.test(nextText)) {
    const insertLines = missing.map((c) => `  - ${c}`).join('\n');
    nextText = nextText.replace(/^(  route-exclude-address:\s*)$/m, `$1\n${insertLines}`);
  } else if (/^tun:\s*$/m.test(nextText)) {
    const block = `  route-exclude-address:\n${excludeCidrs.map((c) => `  - ${c}`).join('\n')}`;
    nextText = nextText.replace(/^(tun:\s*)$/m, `$1\n${block}`);
  } else {
    const block = `\ntun:\n  route-exclude-address:\n${excludeCidrs.map((c) => `  - ${c}`).join('\n')}\n`;
    nextText = `${nextText.trimEnd()}\n${block}`;
  }
  return { changed: true, missing, nextText };
}

function parseSimpleFields(text) {
  if (!text) return {};
  const mixedPort = text.match(/^mixed-port:\s*(\d+)/m)?.[1];
  const mode = text.match(/^mode:\s*(\S+)/m)?.[1];
  const tunEnable = text.match(/^tun:[\s\S]*?^\s+enable:\s*(true|false)/m)?.[1];
  const stack = text.match(/^tun:[\s\S]*?^\s+stack:\s*(\S+)/m)?.[1];
  const device = text.match(/^tun:[\s\S]*?^\s+device:\s*(\S+)/m)?.[1];
  const exclMatch = text.match(/route-exclude-address:\s*\r?\n((?:\s*-\s*\S+\r?\n?)+)/m);
  const excludeAddresses = exclMatch
    ? exclMatch[1]
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*-\s*/, '').trim())
        .filter(Boolean)
    : [];
  return {
    mixedPort: mixedPort ? Number(mixedPort) : 7897,
    mode: mode || 'rule',
    tunEnable: tunEnable === 'true',
    stack: stack || null,
    device: device || null,
    excludeAddresses,
  };
}

export async function getClashVergeStatus(clashDir) {
  const dirExists = await fileExists(clashDir);
  if (!dirExists) {
    return { installed: false, configDir: clashDir, error: 'Clash Verge config directory not found' };
  }
  const mergePath = path.join(clashDir, 'profiles', 'Merge.yaml');
  const configPath = path.join(clashDir, 'config.yaml');
  const vergePath = path.join(clashDir, 'verge.yaml');

  const [mergeText, configText, vergeText] = await Promise.all([
    readTextSafe(mergePath),
    readTextSafe(configPath),
    readTextSafe(vergePath),
  ]);

  const parsed = parseSimpleFields(configText || '');
  const enableTunVerge = vergeText?.match(/^enable_tun_mode:\s*(true|false)/m)?.[1] === 'true';
  const enableSysProxyVerge = vergeText?.match(/^enable_system_proxy:\s*(true|false)/m)?.[1] === 'true';
  const port = parsed.mixedPort || 7897;
  const portProbe = await probeTcp('127.0.0.1', port, 1200);

  return {
    installed: true,
    configDir: clashDir,
    running: portProbe.ok,
    mixedPort: port,
    mode: parsed.mode,
    tunEnabled: enableTunVerge || parsed.tunEnable,
    systemProxyEnabled: enableSysProxyVerge,
    tunStack: parsed.stack,
    tunDevice: parsed.device,
    routeExcludeAddress: parsed.excludeAddresses,
    hasFakeIpFilterOverride: Boolean(mergeText && /^\s*fake-ip-filter:/m.test(mergeText)),
    mergeYamlPath: mergePath,
    mergeYamlPreview: mergeText ? mergeText.trim() : '',
    configYamlPath: configPath,
  };
}

export async function fixCampusClashConfig({
  clashDir,
  domains = [],
  campusDns = 'system',
  excludeCidrs = ['10.0.0.0/8', '100.64.0.0/10'],
  dryRun = false,
}) {
  if (!(await fileExists(clashDir))) {
    return { ok: false, error: `Clash Verge directory not found: ${clashDir}` };
  }
  const mergePath = path.join(clashDir, 'profiles', 'Merge.yaml');
  const configPath = path.join(clashDir, 'config.yaml');

  const currentMergeText = (await readTextSafe(mergePath)) ?? '';
  const nextMergeYaml = buildClashMergeYaml({ domains, campusDns, existingText: currentMergeText });
  const currentConfigText = (await readTextSafe(configPath)) ?? '';
  const exclResult = ensureTunExclusionsInConfigYaml(currentConfigText, excludeCidrs);

  const result = {
    ok: true,
    dryRun: Boolean(dryRun),
    campusDns,
    domains: normalizeDomains(domains),
    mergePath,
    nextMergeYaml,
    configPath,
    tunExclusionsChanged: exclResult.changed,
    addedExclusions: exclResult.missing,
    backups: [],
    note: dryRun
      ? 'Dry-run preview only; no files modified.'
      : 'Updated Merge.yaml and config.yaml with backups. Wait 3 seconds or toggle TUN once in Clash Verge so Mihomo reloads cleanly.',
  };

  if (!dryRun) {
    const mergeWrite = await writeFileAtomicWithBackup(mergePath, nextMergeYaml);
    if (mergeWrite.backupPath) result.backups.push(mergeWrite.backupPath);
    if (exclResult.changed && currentConfigText) {
      const cfgWrite = await writeFileAtomicWithBackup(configPath, exclResult.nextText);
      if (cfgWrite.backupPath) result.backups.push(cfgWrite.backupPath);
    }
  }
  return result;
}

export async function addDirectRuleToClash({
  clashDir,
  ruleType = 'DOMAIN-SUFFIX',
  value,
  campusDns = null,
  dryRun = false,
} = {}) {
  const cleanVal = String(value ?? '').trim().replace(/^\*\./, '').replace(/^\+\./, '');
  if (!cleanVal || /[\r\n\0,:`#]/.test(cleanVal)) {
    return { ok: false, error: 'Invalid rule value: contains disallowed characters or control chars' };
  }
  if (campusDns && (/[\r\n\0"\\]/.test(String(campusDns)))) {
    return { ok: false, error: 'Invalid campusDns: contains disallowed characters' };
  }
  const allowedTypes = new Set(['DOMAIN-SUFFIX', 'DOMAIN', 'PROCESS-NAME', 'IP-CIDR']);
  const type = allowedTypes.has(ruleType) ? ruleType : 'DOMAIN-SUFFIX';
  if (!(await fileExists(clashDir))) {
    return { ok: false, error: `Clash Verge directory not found: ${clashDir}` };
  }

  const mergePath = path.join(clashDir, 'profiles', 'Merge.yaml');
  const currentText = (await readTextSafe(mergePath)) ?? 'profile:\n  store-selected: true\n';
  const ruleLine = `  - ${type},${cleanVal},DIRECT`;

  let nextText = currentText;
  const alreadyHasRule = currentText
    .split(/\r?\n/)
    .some((l) => l.trim().toLowerCase() === ruleLine.trim().toLowerCase());

  if (!alreadyHasRule) {
    if (/^prepend-rules:\s*$/m.test(nextText)) {
      nextText = nextText.replace(/^(prepend-rules:\s*)$/m, `$1\n${ruleLine}`);
    } else {
      nextText = `prepend-rules:\n${ruleLine}\n\n${nextText}`;
    }
  }

  // Optionally add campus DNS nameserver-policy for domains
  if (campusDns && (type === 'DOMAIN-SUFFIX' || type === 'DOMAIN')) {
    const dnsKey = type === 'DOMAIN-SUFFIX' ? `"+.${cleanVal}"` : `"${cleanVal}"`;
    if (!nextText.includes(dnsKey)) {
      const policyLine = `    ${dnsKey}: "${campusDns}"`;
      if (/^  nameserver-policy:\s*$/m.test(nextText)) {
        nextText = nextText.replace(/^(  nameserver-policy:\s*)$/m, `$1\n${policyLine}`);
      } else if (/^dns:\s*$/m.test(nextText)) {
        nextText = nextText.replace(/^(dns:\s*)$/m, `$1\n  nameserver-policy:\n${policyLine}`);
      } else {
        nextText = `${nextText.trimEnd()}\n\ndns:\n  nameserver-policy:\n${policyLine}\n`;
      }
    }
  }

  if (dryRun) {
    return { ok: true, dryRun: true, addedRule: ruleLine.trim(), alreadyPresent: alreadyHasRule, nextText };
  }
  const { backupPath } = await writeFileAtomicWithBackup(mergePath, nextText);
  return {
    ok: true,
    dryRun: false,
    addedRule: ruleLine.trim(),
    alreadyPresent: alreadyHasRule,
    mergePath,
    backupPath,
    note: 'Rule added to Merge.yaml (with .bak backup). Switch/reload profile once in Clash Verge to apply.',
  };
}
