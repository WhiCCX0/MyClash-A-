'use strict';
const fs = require('node:fs');
const { patch, parseAnthropicSource } = require('./claude-route.cjs');
const { parseGeminiConfig, patchGemini } = require('./gemini-route.cjs');
const files = ['Script/mihomoScript.js', 'Script/Script.js'];
// 临时回滚：上游 f249621（DNS 处理重构）上线后出现「直连解析失败 / 无法上网」反馈，
// 先钉住最后一个已知可用提交（80c5747）重建产物，定位完成后置空以跟随上游 HEAD。
const PINNED_UPSTREAM_SHA = '80c5747608f2f1a55c5d98009a54606eeb091f81';
// 上游配置模板原样跟随：不注入 fork 头注释与路由，仅做换行归一与结构校验。
const configFiles = ['Config/mihomoConfig.yaml', 'Config/mihomoConfigLite.yaml'];
const RESERVED_NODE_NAMES = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL', '直连'];

function parseClaudeConfig(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw Error('Claude config must be a JSON object');
  }
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== 'node_name' || typeof obj.node_name !== 'string') {
    throw Error('Claude config must contain only string node_name');
  }
  const trimmed = obj.node_name.trim();
  const isReserved = RESERVED_NODE_NAMES.includes(trimmed.toUpperCase());
  if (trimmed.length > 256 || /[\r\n]/.test(obj.node_name) || isReserved) {
    throw Error('Invalid Claude node_name');
  }
  return { node_name: obj.node_name };
}

async function get(url, fetchImpl = fetch) {
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'https:') {
    throw Error('Refusing non-HTTPS URL: ' + url);
  }
  for (let i = 0; i < 3; i++) {
    try {
      const headers = { 'User-Agent': 'MyClash-A-Sync' };
      if (parsedUrl.hostname === 'api.github.com') {
        headers.Accept = 'application/vnd.github+json';
        if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
      }
      const r = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30000) });
      if (!r.ok) {
        const err = Error(url + ' HTTP ' + r.status);
        err.status = r.status;
        throw err;
      }
      return await r.text();
    } catch (e) {
      const status = e && typeof e.status === 'number' ? e.status : 0;
      const nonRetryable = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (i === 2 || nonRetryable) throw e;
      await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
    }
  }
}

// Harden upstream helper edge cases (2-level public suffix DNS policy, strict IPv4/IPv6 check, Lite US regex parity).
function hardenUpstreamSource(source) {
  if (typeof source !== 'string') throw Error('Invalid upstream source');
  let out = source;

  // 1. Align Lite US region regex with Full script so '拉斯维加斯' nodes do not fall into 其他节点.
  const oldUs = '华盛顿|圣何塞|(?<![A-Za-z])USA?';
  const newUs = '华盛顿|拉斯维加斯|圣何塞|(?<![A-Za-z])USA?';
  out = out.replace(oldUs, () => newUs);

  // 2. Tighten isIpAddress to validate 0-255 IPv4 octets and bracketed IPv6 literals.
  const oldIsIp = [
    'function isIpAddress(server) {',
    "  return /^\\d{1,3}(\\.\\d{1,3}){3}$/.test(server) || server.includes(':');",
    '}',
  ].join('\n');
  const newIsIp = [
    'function isIpAddress(server) {',
    "  const host = String(server).replace(/^\\[|\\]$/g, '');",
    '  if (/^(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)$/.test(host)) {',
    '    return true;',
    '  }',
    "  return host.includes(':') && /^[0-9a-fA-F:.%]+$/.test(host);",
    '}',
  ].join('\n');
  if (out.includes(oldIsIp)) {
    out = out.replace(oldIsIp, () => newIsIp);
  }

  // 3. DNS 解析健壮性：去掉 nameserver-policy 的 '*' 系统解析兵底。
  //    TUN + dns-hijack 下 system 会回到 mihomo 自己的 DNS 监听，未命中 cn/private/douyin 的域名
  //    会拿不到 IP（"dns resolve failed: couldn't find ip"）。去掉后按 nameserver（加密 DNS、走默认代理）
  //    解析，与仓库内 Config 模板的长期行为一致。
  const oldCatchAll = "      '*': 'system',\n      'rule-set:private': 'system',";
  const newCatchAll = "      'rule-set:private': 'system',";
  if (out.includes(oldCatchAll)) {
    out = out.replace(oldCatchAll, () => newCatchAll);
  } else if (!out.includes(newCatchAll)) {
    throw Error('Upstream DNS catch-all policy marker not found');
  }

  // 4. 国内 DNS 增加 DoH 并行候选：明文 53 被网络拦时仍能解析（仍为国内解析器，不影响分流结果）。
  const oldChinaDns = "const chinaDNS = ['223.5.5.5#DIRECT', '119.29.29.29#DIRECT'];";
  const newChinaDns =
    "const chinaDNS = ['223.5.5.5#DIRECT', '119.29.29.29#DIRECT', 'https://doh.pub/dns-query#DIRECT', 'https://dns.alidns.com/dns-query#DIRECT'];";
  if (out.includes(oldChinaDns)) {
    out = out.replace(oldChinaDns, () => newChinaDns);
  } else if (!out.includes('https://dns.alidns.com/dns-query#DIRECT')) {
    throw Error('chinaDNS marker not found');
  }

  // 5. Guard simplifyDomainPolicy against collapsing 2-level public suffixes (.co.uk, .com.cn) or trailing dots.
  const oldSimplify = [
    "    const parts = domain.split('.');",
    '',
    '    if (parts.length < 3) {',
    '      groups.set(`keep:${domain}`, [{ domain, dns, dnsKey }]);',
    '      continue;',
    '    }',
    '',
    "    const suffix = parts.slice(-2).join('.');",
  ].join('\n');
  const newSimplify = [
    "    const normalizedDomain = domain.replace(/\\.+$/, '').toLowerCase();",
    "    const parts = normalizedDomain.split('.').filter(Boolean);",
    "    const twoLevelTld = /^(?:co|com|net|org|gov|edu|ac|ne|or)\\.[a-z]{2}$/.test(parts.slice(-2).join('.'));",
    '    const minParts = twoLevelTld ? 4 : 3;',
    '',
    '    if (parts.length < minParts) {',
    '      groups.set(`keep:${domain}`, [{ domain, dns, dnsKey }]);',
    '      continue;',
    '    }',
    '',
    "    const suffix = parts.slice(twoLevelTld ? -3 : -2).join('.');",
  ].join('\n');
  if (out.includes(oldSimplify)) {
    out = out.replace(oldSimplify, () => newSimplify);
  }

  // 6. 直连解析兜底：把订阅自身的 nameserver 追加进 direct-nameserver。
  //    直连拨号前的解析只走 direct-nameserver；若本网络拦掉明文 53，会直接失败
  //    （日志 "dns resolve failed: couldn't find ip"）。订阅里的 DNS 在该用户环境里本来就可用
  //    （可能经代理），作为并列候选不影响已有可用解析器。
  const oldDirectDns = "    'direct-nameserver': chinaDNS,";
  const newDirectDns = [
    "    'direct-nameserver': [",
    '      ...new Set([',
    '        ...chinaDNS,',
    "        ...(Array.isArray(originalDnsConfig['nameserver'])",
    "          ? originalDnsConfig['nameserver']",
    "          : originalDnsConfig['nameserver']",
    "            ? [originalDnsConfig['nameserver']]",
    '            : []),',
    "      ].filter((dns) => String(dns ?? '').trim() !== '')),",
    '    ],',
  ].join('\n');
  if (out.includes(oldDirectDns)) {
    out = out.replace(oldDirectDns, () => newDirectDns);
  } else if (!out.includes("'direct-nameserver': [")) {
    throw Error('Upstream direct-nameserver marker not found');
  }

  return out;
}

// 替换可识别的上游头注释；不认识的保留原样。
function applyForkHeader(source, file, upstreamSha) {
  const versions = {
    'Script/Script.js': ['精简版', 'Script.js'],
    'Script/mihomoScript.js': ['全量版', 'mihomoScript.js'],
  };
  const entry = versions[file];
  if (!entry || !/^[a-f0-9]{40}$/.test(upstreamSha)) throw Error('Invalid fork header build input');
  const [version, filename] = entry;
  const forkLines = [
    ' * 本仓库：https://github.com/WhiCCX0/MyClash-A-',
    ' * 脚本链接：https://raw.githubusercontent.com/WhiCCX0/MyClash-A-/main/Script/' + filename,
    ' * 附加功能：Claude 固定出口、Gemini Web / AI Studio 独立分流（构建时自动注入）',
    ' * 构建基于上游提交：' + upstreamSha,
  ];
  const header = [
    '/**',
    ' * mihomo配置覆写脚本（' + version + '）· MyClash-A- 定制版',
    ' * 原作者：AIsouler（MIT License）',
    ' * 上游仓库：https://github.com/AIsouler/MyClash',
    ...forkLines,
    ' * 友情推荐，非常好用、省电且内存占用低的代理软件：https://github.com/appshubcc/Bettbox',
    ' */',
  ].join('\n');
  const first = source.match(/^\/\*\*[\s\S]*?\*\//);
  if (first && first[0].includes('mihomo配置覆写脚本') && first[0].includes('AIsouler')) {
    return header + source.slice(first[0].length);
  }
  // Unknown upstream layout: retain the original comment, append a separate fork block.
  const originalComment = source.match(/^\/\*[\s\S]*?\*\//) || source.match(/^(?:\/\/[^\r\n]*(?:\r?\n|$))+/);
  const offset = originalComment ? originalComment[0].length : 0;
  const forkBlock = ['/**', ...forkLines, ' */'].join('\n');
  console.warn('WARNING: Unrecognized MyClash upstream header in ' + file + '; preserving original comment');
  return source.slice(0, offset) + (offset ? '\n\n' : '') + forkBlock + '\n' + source.slice(offset);
}

// 配置模板同步：上游原文件即为交付内容，只统一换行并拒绝 HTML/残缺内容。
function normalizeConfigSource(source, file) {
  if (typeof source !== 'string' || source.trim() === '') {
    throw Error('Invalid upstream config: ' + file);
  }
  const normalized = source.replace(/\r\n?/g, '\n');
  if (/^\s*</.test(normalized)) throw Error('Upstream config is not YAML: ' + file);
  for (const marker of ['proxy-groups:', 'rules:']) {
    if (!new RegExp('^' + marker, 'm').test(normalized)) {
      throw Error('Upstream config missing top-level ' + marker + ': ' + file);
    }
  }
  // 国内 DNS 增加 DoH 并行候选（与脚本同源加固）：明文 53 被网络拦时仍能解析。
  const oldChinaDns = "&chinaDNS ['223.5.5.5#DIRECT', '119.29.29.29#DIRECT']";
  const newChinaDns =
    "&chinaDNS ['223.5.5.5#DIRECT', '119.29.29.29#DIRECT', 'https://doh.pub/dns-query#DIRECT', 'https://dns.alidns.com/dns-query#DIRECT']";
  if (normalized.includes(oldChinaDns)) return normalized.replace(oldChinaDns, () => newChinaDns);
  if (!normalized.includes('https://dns.alidns.com/dns-query#DIRECT')) {
    throw Error('Upstream config chinaDNS marker not found: ' + file);
  }
  return normalized;
}

async function main() {
  const cfg = parseClaudeConfig(JSON.parse(fs.readFileSync('claude-route.json', 'utf8')));
  const geminiCfg = parseGeminiConfig(JSON.parse(fs.readFileSync('gemini-route.json', 'utf8')));
  // Fetch upstream commit metadata and Anthropic canonical domain list concurrently.
  const [metaText, anthropicSource] = await Promise.all([
    get('https://api.github.com/repos/AIsouler/MyClash/commits/main'),
    get('https://raw.githubusercontent.com/v2fly/domain-list-community/master/data/anthropic'),
  ]);
  const meta = JSON.parse(metaText);
  if (!meta || typeof meta !== 'object' || !/^[a-f0-9]{40}$/.test(meta.sha)) {
    throw Error('Invalid upstream SHA');
  }
  const upstreamSha = PINNED_UPSTREAM_SHA || meta.sha;
  const anthropicRules = parseAnthropicSource(anthropicSource);
  console.log('Anthropic canonical rules: ' + anthropicRules.length);

  // Fetch and build both upstream scripts concurrently.
  const buildTasks = files.map(async (file) => {
    const rawSource = await get('https://raw.githubusercontent.com/AIsouler/MyClash/' + upstreamSha + '/' + file);
    const hardened = hardenUpstreamSource(rawSource);
    const patched = patchGemini(patch(hardened, cfg.node_name, anthropicRules), geminiCfg);
    const built = applyForkHeader(patched, file, upstreamSha);
    return [file, built];
  });
  const builtEntries = await Promise.all(buildTasks);

  for (const [file, content] of builtEntries) {
    fs.writeFileSync(file, content);
    console.log(file + ' built at ' + upstreamSha);
  }

  // 配置模板单独取用，与脚本共用同一上游 SHA。
  const configEntries = await Promise.all(
    configFiles.map(async (file) => {
      const rawSource = await get('https://raw.githubusercontent.com/AIsouler/MyClash/' + upstreamSha + '/' + file);
      return [file, normalizeConfigSource(rawSource, file)];
    }),
  );

  for (const [file, content] of configEntries) {
    fs.writeFileSync(file, content);
    console.log(file + ' synced at ' + upstreamSha);
  }
}

module.exports = {
  applyForkHeader,
  configFiles,
  hardenUpstreamSource,
  normalizeConfigSource,
  parseClaudeConfig,
  get,
};
if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
