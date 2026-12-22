'use strict';
const fs = require('node:fs');
const { patch, parseAnthropicSource } = require('./claude-route.cjs');
const { parseGeminiConfig, patchGemini } = require('./gemini-route.cjs');
const files = ['Script/mihomoScript.js', 'Script/Script.js'];
// 本仓库发布文件名 → 上游源文件名。上游 2026-12-20（9fbf8ce）把精简版 Script.js 改名为 mihomoScriptLite.js；
// 本仓库继续发布为 Script/Script.js，已有订阅链接不变。
const upstreamSourceOf = {
  'Script/mihomoScript.js': 'Script/mihomoScript.js',
  'Script/Script.js': 'Script/mihomoScriptLite.js',
};
// 上游配置模板原样跟随：不注入 fork 头注释与路由，仅做换行归一与结构校验。
const configFiles = ['Config/mihomoConfig.yaml', 'Config/mihomoConfigLite.yaml'];

// 测试套件跟随上游：上游文件直接同步，本仓库差异用带守卫的替换叠加。
// 本仓库自有文件（不同步）：Test/package.json、Test/package-lock.json、
// Test/lib/es2020-check.js、Test/fork/assertions.js
const testFiles = [
  'Test/run-tests.js',
  'Test/lib/fixtures.js',
  'Test/lib/harness.js',
  'Test/lib/loader.js',
  'Test/lib/options.js',
  'Test/lib/quickjs-check.js',
  'Test/lib/scripts.js',
  'Test/suites/integration.js',
  'Test/suites/unit.js',
  'Test/README.md',
];

const FORK_README_NOTE = `
## 本仓库相对上游的差异

- 本目录的通用文件由 \`tools/sync-upstream.cjs\` 按上游同一 SHA 自动同步，请勿手工编辑；
  手工改动会在下次构建被覆盖。
- 本仓库自有（不同步）：
  - \`lib/es2020-check.js\`：ES2020 语法与内置 API 静态扫描（mihomo 的 QuickJS 为 ES2020 级别）。
  - \`fork/assertions.js\`：本仓库守护断言（固定 DNS 列表与 fake-ip-filter 头部顺序、拉斯维加斯归属、
    \`isIpAddress\` 严格校验）。
  - \`package.json\` / \`package-lock.json\`：含 \`espree\` 依赖与 \`--es2020\` 脚本。
- 同步时叠加的差异（由同步工具用 marker 守卫）：
  - \`run-tests.js\`：接入 ES2020 检查与本仓库守护断言。
  - \`lib/scripts.js\`：测试名单只保留本仓库构建的 \`Script/Script.js\`（来自上游 \`mihomoScriptLite.js\`）与 \`Script/mihomoScript.js\`（上游 Concord 脚本不同步）。
  - \`lib/loader.js\`：额外导出 \`defaultDns\` / \`proxyServerDns\`（上游未导出 \`isIpAddress\` 时一并补上）。
  - \`suites/integration.js\`：极简模式策略组断言剔除本仓库注入的 \`Claude固定出口\` / \`Gemini Web\`；
    混合私有 + 公共 DNS 池（含 dns_test 场景三）的期望值按本仓库公共兜底改写。
`;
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

// 幂等标记：只有加固后的源码才会出现的**整条核心语句**（含前缀关键字与结尾分号），
// 而不是裸标识符或正则内部片段 —— 上游日后在别处引入同名变量或同段正则文本时，不会被误判为「已加固」。
// 这三条语句各自都短于 printWidth（120），Prettier 只会重排外层赋值换行、不会拆开语句本身。
const HARDENED_IS_IP_MARKER =
  'if (/^(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)$/.test(host))';
const HARDENED_SIMPLIFY_MARKER =
  "const twoLevelTld = /^(?:co|com|net|org|gov|edu|ac|ne|or)\\.[a-z]{2}$/.test(parts.slice(-2).join('.'));";
const HARDENED_NODE_DNS_MARKER =
  'const fallbackNodeDns = hasPublicProxyDns ? [...new Set([...privateDNS, ...proxyServerDNS])] : privateDNS;';
// 上游 2026-12-18/19 重构后（privateDns / proxyServerDns / toNonEmptyList / isLocalListenTarget 命名）的同一加固。
const HARDENED_NODE_DNS_MARKER_V2 =
  'const fallbackNodeDns = hasPublicProxyDns ? [...new Set([...privateDns, ...proxyServerDns])] : privateDns;';
// 上游 2026-12-18 起自带严格的 isIpAddress（IPv4 每段 0-255、IPv6 完整校验），无需再替换。
const UPSTREAM_STRICT_IS_IP_MARKER =
  'return octets.length === 4 && octets.every((octet) => /^(?:0|[1-9]\\d{0,2})$/.test(octet) && Number(octet) <= 255);';

// Harden upstream helper edge cases (strict IPv4/IPv6 check, 2-level public suffix DNS policy,
// mixed private/public node DNS pool keeps a public fallback).
// 每项加固都幂等：已加固（命中上面的标记）则跳过；未加固时必须命中上游锚点，
// 锚点缺失（或替换后标记仍不出现）一律抛错，禁止静默跳过导致加固悄悄失效。
function hardenUpstreamSource(source) {
  if (typeof source !== 'string') throw Error('Invalid upstream source');
  let out = source;

  // 1. Tighten isIpAddress to validate 0-255 IPv4 octets and bracketed IPv6 literals.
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
  // 上游已改为严格校验时直接沿用上游实现（比本仓库旧加固更严格）。
  if (!out.includes(HARDENED_IS_IP_MARKER) && !out.includes(UPSTREAM_STRICT_IS_IP_MARKER)) {
    if (!out.includes(oldIsIp)) throw Error('Upstream anchor missing: isIpAddress');
    out = out.replace(oldIsIp, () => newIsIp);
    if (!out.includes(HARDENED_IS_IP_MARKER)) throw Error('Hardening not applied: isIpAddress');
  }

  // 2. Guard simplifyDomainPolicy against collapsing 2-level public suffixes (.co.uk, .com.cn) or trailing dots.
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
  if (!out.includes(HARDENED_SIMPLIFY_MARKER)) {
    if (!out.includes(oldSimplify)) throw Error('Upstream anchor missing: simplifyDomainPolicy');
    out = out.replace(oldSimplify, () => newSimplify);
    if (!out.includes(HARDENED_SIMPLIFY_MARKER)) throw Error('Hardening not applied: simplifyDomainPolicy');
  }

  // 3. Keep a public fallback for node domains when the subscription's node DNS pool mixes private and public DNS.
  // 命中 proxy-server-nameserver-policy 的节点域名不会回退到 proxy-server-nameserver；
  // 若原池是「限定作用域的私有 DoH + 公共 DNS」，只写私有 DNS 会让常规节点解析全部失败（私有 DoH 返回 REFUSED）。
  const oldNodeDns = [
    '  if (privateDNS.length > 0) {',
    '    const coveredPatterns = Object.keys(nodeDomainPolicies);',
    '    for (const domain of proxyDomains) {',
    '      if (!coveredPatterns.some((pattern) => matchDomainPattern(pattern, domain))) {',
    '        nodeDomainPolicies[domain] = privateDNS;',
    '      }',
    '    }',
    '  }',
  ].join('\n');
  const newNodeDns = [
    '  if (privateDNS.length > 0) {',
    '    // 本仓库加固：原订阅的节点解析池混配「限定作用域私有 DoH + 公共 DNS」时，',
    '    // 命中 policy 的节点域名不会回退到 proxy-server-nameserver，故补齐公共兜底 DNS。',
    '    // psn 只由本地监听条目构成时，真实解析链是 listen → nameserver，故先剔除本地监听再回退 nameserver。',
    '    const nonLocalPsn = proxyServerNameservers.filter((dns) => !isLocalListenDns(stripDnsSuffix(dns), listen));',
    '    const effectiveProxyDnsPool =',
    "      nonLocalPsn.length > 0 ? nonLocalPsn : toDnsList(originalDnsConfig['nameserver']);",
    '    const hasPublicProxyDns = effectiveProxyDnsPool.some((dns) => {',
    '      const normalized = stripDnsSuffix(dns);',
    '      return normalized.length > 0 && !isLocalListenDns(normalized, listen) && isCommonDns(normalized);',
    '    });',
    '    const fallbackNodeDns = hasPublicProxyDns ? [...new Set([...privateDNS, ...proxyServerDNS])] : privateDNS;',
    '    const coveredPatterns = Object.keys(nodeDomainPolicies);',
    '    for (const domain of proxyDomains) {',
    '      if (!coveredPatterns.some((pattern) => matchDomainPattern(pattern, domain))) {',
    '        nodeDomainPolicies[domain] = fallbackNodeDns;',
    '      }',
    '    }',
    '  }',
  ].join('\n');
  // 上游 2026-12-18/19 重构后的同一代码块：变量改名为 privateDns / proxyServerDns，
  // 列表归一化改用 toNonEmptyList，本地监听判定改用 isLocalListenTarget(parseDnsAddress(..), listen)。
  // 上游 2026-12-22 起 isCommonDns 把本地回环也算作「应过滤」，但回环不是公共 DNS：
  // 这里一并当作本地地址剔除，避免「回环 + 纯私有 DNS」被误判为混合池而掺入公共兜底。
  const oldNodeDnsV2 = oldNodeDns.split('privateDNS').join('privateDns');
  const newNodeDnsV2 = [
    '  if (privateDns.length > 0) {',
    '    // 本仓库加固：原订阅的节点解析池混配「限定作用域私有 DoH + 公共 DNS」时，',
    '    // 命中 policy 的节点域名不会回退到 proxy-server-nameserver，故补齐公共兜底 DNS。',
    '    // psn 只由本地监听条目构成时，真实解析链是 listen → nameserver，故先剔除本地监听再回退 nameserver。',
    '    const isLocalDns = (dns) => {',
    '      const target = parseDnsAddress(dns);',
    '      return isLoopbackHost(target.host) || isLocalListenTarget(target, listen);',
    '    };',
    '    const nonLocalPsn = proxyServerNameservers.filter((dns) => !isLocalDns(dns));',
    '    const effectiveProxyDnsPool =',
    "      nonLocalPsn.length > 0 ? nonLocalPsn : toNonEmptyList(originalDnsConfig['nameserver']);",
    '    const hasPublicProxyDns = effectiveProxyDnsPool.some((dns) => {',
    '      const normalized = stripDnsSuffix(dns);',
    '      return normalized.length > 0 && !isLocalDns(normalized) && isCommonDns(normalized, listen);',
    '    });',
    '    const fallbackNodeDns = hasPublicProxyDns ? [...new Set([...privateDns, ...proxyServerDns])] : privateDns;',
    '    const coveredPatterns = Object.keys(nodeDomainPolicies);',
    '    for (const domain of proxyDomains) {',
    '      if (!coveredPatterns.some((pattern) => matchDomainPattern(pattern, domain))) {',
    '        nodeDomainPolicies[domain] = fallbackNodeDns;',
    '      }',
    '    }',
    '  }',
  ].join('\n');
  if (!out.includes(HARDENED_NODE_DNS_MARKER) && !out.includes(HARDENED_NODE_DNS_MARKER_V2)) {
    if (out.includes(oldNodeDns)) {
      out = out.replace(oldNodeDns, () => newNodeDns);
      if (!out.includes(HARDENED_NODE_DNS_MARKER)) throw Error('Hardening not applied: node DNS fallback block');
    } else if (out.includes(oldNodeDnsV2)) {
      out = out.replace(oldNodeDnsV2, () => newNodeDnsV2);
      if (!out.includes(HARDENED_NODE_DNS_MARKER_V2)) throw Error('Hardening not applied: node DNS fallback block');
    } else {
      throw Error('Upstream anchor missing: node DNS fallback block');
    }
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
  return normalized;
}

const ES2020_SECTION = `  // ES2020 兼容性检查（语法 + 内置 API 静态扫描；mihomo 的 QuickJS 为 ES2020 级别）
  if (shouldRunES2020) {
    const hES2020 = new Harness('ES2020 兼容性检查');
    runES2020Checks({ harness: hES2020 });
    const se = hES2020.summary();
    totalPassed += se.passed;
    totalFailed += se.failed;
  }

`;

const FORK_MINIMAL_ASSERTION = `      // 本仓库注入了 Claude/Gemini 分流组，比较时排除，其余应与上游一致
      const forkGroups = new Set(['Claude固定出口', 'Gemini Web']);
      h.assertDeep(
        groups.map((g) => g.name).filter((name) => !forkGroups.has(name)),
        expectedNames,
        \`极简国内外分流模式策略组应仅保留 \${expectedNames.join('、')}（剔除本仓库注入的 Claude/Gemini 组）\`,
      );`;

// 本仓库加固（hardenUpstreamSource 第 3 项）：原订阅的节点解析池混配「限定作用域私有 DoH + 公共 DNS」时，
// 未被 policy 覆盖的节点域名会补齐 proxyServerDns 公共兜底。上游这两处断言按「纯私有 DNS」书写，
// 与本仓库行为冲突，这里按本仓库行为改写并保留原断言语图：
// 订阅自带的公共 DNS 不进 policy、私有 DNS 不带 # 后缀、压缩与覆盖判定不变。
const FORK_MIXED_POOL_PSN_ASSERTION = `    // 相同 DNS 的节点域名按后缀压缩为一条规则；两侧的私有 DNS 都参与，并统一剥离 # 后缀
    const policy = out.dns['proxy-server-nameserver-policy'];
    // forkMixedPoolFallbackPsn：混合池下未被 policy 覆盖的节点域名补齐 proxyServerDns 公共兜底
    h.assertDeep(policy['.example.com'], [
      'https://private.example-dns.com/dns-query',
      'https://private-proxy.example-dns.com/dns-query',
      ...api.proxyServerDns,
    ]);
    h.assert(!('hk1.example.com' in policy), '压缩后不应保留冗余的精确子域规则');
    // 订阅自带的公共 DNS 不进入 policy；公共兜底只来自本仓库固定的 proxyServerDns
    const policyText = JSON.stringify(policy);
    h.assert(!policyText.includes('8.8.8.8'), 'nameserver 公共 DNS 应被过滤');
    h.assert(!policy['.example.com'].includes('223.5.5.5'), 'proxy-server-nameserver 公共 DNS 应被过滤');
    const privateOnly = policy['.example.com'].filter((dns) => !api.proxyServerDns.includes(dns));
    h.assertDeep(privateOnly, [
      'https://private.example-dns.com/dns-query',
      'https://private-proxy.example-dns.com/dns-query',
    ]);
    h.assert(!privateOnly.some((dns) => dns.includes('#')), '私有 DNS 不应含 # 后缀');`;

const FORK_MIXED_POOL_NS_ASSERTION = `    const policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    // 两个私有 DoH 被保留（host 不含公共 DNS 关键字），展开写法的 IPv6 公共 DNS 被过滤
    // forkMixedPoolFallbackNs：nameserver 混配私有 + 公共 DNS 时同样补齐 proxyServerDns 公共兜底
    h.assertDeep(policy['.example.com'], [
      'https://private.example.org/alidns/dns-query',
      'https://private.example.org/dns-query?tag=doh.pub',
      ...api.proxyServerDns,
    ]);`;

// 上游 dns_test 场景三：psn 只有本地监听，真实解析链退到 nameserver，而 nameserver 混配公共 223.5.5.5 与私有 DoH。
// 按本仓库加固第 3 项，改写后的节点域名会补齐 proxyServerDns 公共兜底，这里按本仓库行为改写期望值。
const FORK_DNS_TEST_CASE3_ASSERTION = `    // forkMixedPoolFallbackCase3：nameserver 混配公共 + 私有 DNS，补齐 proxyServerDns 公共兜底
    const fallbackCase3 = [private1, private2, ...api.proxyServerDns];
    h.assertDeep(out.dns['proxy-server-nameserver-policy'], {
      'real.example_1.com': fallbackCase3,
      'real.example_2.com': fallbackCase3,
      'real.example_3.com': fallbackCase3,
    });`;

// 测试文件同步：统一换行 + 叠加本仓库差异；锚点消失直接抛错，避免静默漂移。
function applyTestDeltas(file, source) {
  if (typeof source !== 'string' || source.trim() === '') {
    throw Error('Invalid upstream test file: ' + file);
  }
  let out = source.replace(/\r\n?/g, '\n');

  // 本仓库守护断言要用的额外导出；上游已导出的（如 2026-12-18 起的 isIpAddress）不再重复追加。
  const loaderExtraExports = ['isIpAddress', 'defaultDns', 'proxyServerDns'];
  const hasLoaderExport = (name) => new RegExp('\\n {2}' + name + ',?\\n').test(out);
  if (file === 'Test/lib/loader.js' && !loaderExtraExports.every(hasLoaderExport)) {
    // 导出对象以 Compatible_With_Bettbox 那一行收尾；上游会改写这一行（如 concord 版改成 typeof 守卫），
    // 只锚定「该行 + 对象结尾」，整行原样保留，在其后追加本仓库导出。
    const anchor = /\n {2}Compatible_With_Bettbox\b[^\n]*\n\};/g;
    const hits = out.match(anchor) || [];
    if (hits.length !== 1) throw Error('Test delta anchor missing: loader exports');
    const missing = loaderExtraExports.filter((name) => !hasLoaderExport(name));
    out = out.replace(anchor, (m) => m.slice(0, -3) + ',\n  ' + missing.join(',\n  ') + '\n};');
    if (!loaderExtraExports.every(hasLoaderExport)) throw Error('Test delta not applied: loader exports');
  }

  if (file === 'Test/run-tests.js' && !out.includes("require('./fork/assertions')")) {
    const importAnchor = "const { runQuickJSChecks } = require('./lib/quickjs-check');";
    if (!out.includes(importAnchor)) throw Error('Test delta anchor missing: run-tests imports');
    out = out.replace(
      importAnchor,
      "const { runES2020Checks } = require('./lib/es2020-check');\n" +
        importAnchor +
        "\nconst { runForkChecks } = require('./fork/assertions');",
    );
    const rangeComment = '// 运行范围筛选：--node / --quickjs；不传参数则全部运行';
    if (!out.includes(rangeComment)) throw Error('Test delta anchor missing: run-tests range comment');
    out = out.replace(rangeComment, '// 运行范围筛选：--node / --es2020 / --quickjs；不传参数则全部运行');
    const runAllAnchor = "const runAll = !ARGS.has('--node') && !ARGS.has('--quickjs');";
    if (!out.includes(runAllAnchor)) throw Error('Test delta anchor missing: run-tests runAll');
    out = out.replace(
      runAllAnchor,
      "const runAll = !ARGS.has('--node') && !ARGS.has('--es2020') && !ARGS.has('--quickjs');",
    );
    const quickFlag = "const shouldRunQuickJS = runAll || ARGS.has('--quickjs');";
    if (!out.includes(quickFlag)) throw Error('Test delta anchor missing: run-tests shouldRunQuickJS');
    out = out.replace(quickFlag, "const shouldRunES2020 = runAll || ARGS.has('--es2020');\n" + quickFlag);
    // 上游第 5 个参数曾为 script.file，现为 script；只锚定调用本身，在其后追加本仓库守护断言
    const callAnchor = /\n( +)runIntegrationTests\(h, api, fx, loadScript, [^)\n]*\);/g;
    const callHits = out.match(callAnchor) || [];
    if (callHits.length !== 1) throw Error('Test delta anchor missing: run-tests integration call');
    out = out.replace(callAnchor, (m, indent) => m + '\n' + indent + 'runForkChecks(h, api);');
    const quickSection = '  // QuickJS 引擎兼容性验证';
    if (!out.includes(quickSection)) throw Error('Test delta anchor missing: run-tests quickjs section');
    out = out.replace(quickSection, ES2020_SECTION + quickSection);
    for (const need of ['runES2020Checks', 'shouldRunES2020', 'runForkChecks']) {
      if (!out.includes(need)) throw Error('Test delta not applied: run-tests ' + need);
    }
  }

  if (file === 'Test/suites/integration.js' && !out.includes('forkGroups')) {
    const anchor = [
      '      h.assertDeep(',
      '        groups.map((g) => g.name),',
      '        expectedNames,',
      "        `极简国内外分流模式策略组应仅保留 ${expectedNames.join('、')}`,",
      '      );',
    ].join('\n');
    if (!out.includes(anchor)) throw Error('Test delta anchor missing: minimal-mode group assertion');
    out = out.replace(anchor, () => FORK_MINIMAL_ASSERTION);
  }

  if (file === 'Test/suites/integration.js' && !out.includes('forkMixedPoolFallbackPsn')) {
    const anchor = [
      '    // 相同 DNS 的节点域名按后缀压缩为一条规则；两侧的私有 DNS 都参与，并统一剥离 # 后缀',
      "    const policy = out.dns['proxy-server-nameserver-policy'];",
      "    h.assertDeep(policy['.example.com'], [",
      "      'https://private.example-dns.com/dns-query',",
      "      'https://private-proxy.example-dns.com/dns-query',",
      '    ]);',
      "    h.assert(!('hk1.example.com' in policy), '压缩后不应保留冗余的精确子域规则');",
      '    // 公共 DNS 不进入 policy',
      '    const policyText = JSON.stringify(policy);',
      "    h.assert(!policyText.includes('8.8.8.8'), 'nameserver 公共 DNS 应被过滤');",
      "    h.assert(!policyText.includes('223.5.5.5'), 'proxy-server-nameserver 公共 DNS 应被过滤');",
      "    h.assert(!policyText.includes('#'), '私有 DNS 不应含 # 后缀');",
    ].join('\n');
    if (!out.includes(anchor)) throw Error('Test delta anchor missing: mixed private/public DNS pool assertion');
    out = out.replace(anchor, () => FORK_MIXED_POOL_PSN_ASSERTION);
    if (!out.includes('forkMixedPoolFallbackPsn')) throw Error('Test delta not applied: mixed DNS pool assertion');
  }

  if (file === 'Test/suites/integration.js' && !out.includes('forkMixedPoolFallbackNs')) {
    const anchor = [
      "    const policy = api.main(cfg).dns['proxy-server-nameserver-policy'];",
      '    // 两个私有 DoH 被保留（host 不含公共 DNS 关键字），展开写法的 IPv6 公共 DNS 被过滤',
      "    h.assertDeep(policy['.example.com'], [",
      "      'https://private.example.org/alidns/dns-query',",
      "      'https://private.example.org/dns-query?tag=doh.pub',",
      '    ]);',
    ].join('\n');
    if (!out.includes(anchor)) throw Error('Test delta anchor missing: mixed nameserver DNS pool assertion');
    out = out.replace(anchor, () => FORK_MIXED_POOL_NS_ASSERTION);
    if (!out.includes('forkMixedPoolFallbackNs')) throw Error('Test delta not applied: mixed nameserver assertion');
  }

  if (file === 'Test/suites/integration.js' && !out.includes('forkMixedPoolFallbackCase3')) {
    const anchor = [
      '    const out = api.main(fx.dnsHostsTestSubscriptions().case3);',
      "    h.assertEqual(dnsTestServer(out, 'node_1'), 'real.example_1.com');",
      "    h.assertEqual(dnsTestServer(out, 'node_2'), 'real.example_2.com');",
      "    h.assertEqual(dnsTestServer(out, 'node_3'), 'real.example_3.com');",
      "    h.assertDeep(out.dns['proxy-server-nameserver-policy'], {",
      "      'real.example_1.com': [private1, private2],",
      "      'real.example_2.com': [private1, private2],",
      "      'real.example_3.com': [private1, private2],",
      '    });',
    ].join('\n');
    if (out.split(anchor).length !== 2) throw Error('Test delta anchor missing: dns_test case3 assertion');
    const head = anchor.split('\n').slice(0, 4).join('\n');
    out = out.replace(anchor, () => head + '\n' + FORK_DNS_TEST_CASE3_ASSERTION);
    if (!out.includes('forkMixedPoolFallbackCase3')) throw Error('Test delta not applied: dns_test case3 assertion');
  }

  // 上游测试名单含 Concord 脚本，本仓库只构建 mihomo 套件（见 files），按 files 过滤名单；
  // 上游名单缺任一本仓库脚本时直接抛错，避免测试悄悄漏掉被发布的脚本。
  if (file === 'Test/lib/scripts.js' && !out.includes('FORK_SCRIPT_FILES')) {
    const declAnchor = '\nconst SCRIPTS = [\n';
    if (out.split(declAnchor).length !== 2) throw Error('Test delta anchor missing: scripts list');
    const declAt = out.indexOf(declAnchor);
    const closeAt = out.indexOf('\n];\n', declAt);
    if (closeAt < 0) throw Error('Test delta anchor missing: scripts list end');
    for (const f of files) {
      if (!out.slice(declAt, closeAt).includes("file: '" + upstreamSourceOf[f] + "',")) {
        throw Error('Test delta anchor missing: scripts list lacks ' + upstreamSourceOf[f]);
      }
    }
    const filter = [
      '',
      '// 本仓库只构建并发布 mihomo 套件，测试名单按本仓库实际产物过滤，并换成本仓库的发布文件名（同步工具叠加）',
      'const FORK_SCRIPT_FILES = new Map([',
      ...files.map((f) => "  ['" + upstreamSourceOf[f] + "', '" + f + "'],"),
      ']);',
      'const SCRIPTS = UPSTREAM_SCRIPTS.filter((s) => FORK_SCRIPT_FILES.has(s.file)).map((s) => ({',
      '  ...s,',
      '  file: FORK_SCRIPT_FILES.get(s.file),',
      '}));',
      '',
    ].join('\n');
    out =
      out.slice(0, declAt) +
      '\nconst UPSTREAM_SCRIPTS = [\n' +
      out.slice(declAt + declAnchor.length, closeAt + 4) +
      filter +
      out.slice(closeAt + 4);
    if (!out.includes('UPSTREAM_SCRIPTS.filter')) throw Error('Test delta not applied: scripts list');
  }

  if (file === 'Test/README.md' && !out.includes('## 本仓库相对上游的差异')) {
    out = out.replace(/\s*$/, '\n') + FORK_README_NOTE;
  }

  return out;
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
  const anthropicRules = parseAnthropicSource(anthropicSource);
  console.log('Anthropic canonical rules: ' + anthropicRules.length);

  // Fetch and build both upstream scripts concurrently.
  const buildTasks = files.map(async (file) => {
    const rawSource = await get(
      'https://raw.githubusercontent.com/AIsouler/MyClash/' + meta.sha + '/' + upstreamSourceOf[file],
    );
    const hardened = hardenUpstreamSource(rawSource);
    const patched = patchGemini(patch(hardened, cfg.node_name, anthropicRules), geminiCfg);
    const built = applyForkHeader(patched, file, meta.sha);
    return [file, built];
  });
  const builtEntries = await Promise.all(buildTasks);

  for (const [file, content] of builtEntries) {
    fs.writeFileSync(file, content);
    console.log(file + ' built at ' + meta.sha);
  }

  // 配置模板单独取用，与脚本共用同一上游 SHA。
  const configEntries = await Promise.all(
    configFiles.map(async (file) => {
      const rawSource = await get('https://raw.githubusercontent.com/AIsouler/MyClash/' + meta.sha + '/' + file);
      return [file, normalizeConfigSource(rawSource, file)];
    }),
  );

  for (const [file, content] of configEntries) {
    fs.writeFileSync(file, content);
    console.log(file + ' synced at ' + meta.sha);
  }

  const testEntries = await Promise.all(
    testFiles.map(async (file) => {
      const rawSource = await get('https://raw.githubusercontent.com/AIsouler/MyClash/' + meta.sha + '/' + file);
      return [file, applyTestDeltas(file, rawSource)];
    }),
  );

  for (const [file, content] of testEntries) {
    fs.writeFileSync(file, content);
    console.log(file + ' synced at ' + meta.sha);
  }
}

module.exports = {
  applyForkHeader,
  applyTestDeltas,
  testFiles,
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
