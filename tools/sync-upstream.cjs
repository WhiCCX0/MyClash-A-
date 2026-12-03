'use strict';
const fs = require('node:fs');
const { patch, parseAnthropicSource } = require('./claude-route.cjs');
const { parseGeminiConfig, patchGemini } = require('./gemini-route.cjs');
const files = ['Script/mihomoScript.js', 'Script/Script.js'];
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
  - \`lib/loader.js\`：额外导出 \`isIpAddress\` / \`defaultDNS\` / \`proxyServerDNS\`。
  - \`suites/integration.js\`：极简模式策略组断言剔除本仓库注入的 \`Claude固定出口\` / \`Gemini Web\`。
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

  // 3. Guard simplifyDomainPolicy against collapsing 2-level public suffixes (.co.uk, .com.cn) or trailing dots.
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
        ['GLOBAL', '默认代理', '自动选择', '直连'],
        '极简国内外分流模式策略组应仅保留 GLOBAL、默认代理、自动选择和直连（剔除本仓库注入的 Claude/Gemini 组）',
      );`;

// 测试文件同步：统一换行 + 叠加本仓库差异；锚点消失直接抛错，避免静默漂移。
function applyTestDeltas(file, source) {
  if (typeof source !== 'string' || source.trim() === '') {
    throw Error('Invalid upstream test file: ' + file);
  }
  let out = source.replace(/\r\n?/g, '\n');

  if (file === 'Test/lib/loader.js' && !out.includes('  isIpAddress,')) {
    const anchor = '  ruleOptionsEnable,\n  Compatible_With_Bettbox\n};';
    if (!out.includes(anchor)) throw Error('Test delta anchor missing: loader exports');
    out = out.replace(
      anchor,
      '  ruleOptionsEnable,\n  Compatible_With_Bettbox,\n  isIpAddress,\n  defaultDNS,\n  proxyServerDNS\n};',
    );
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
    const callAnchor = '      runIntegrationTests(h, api, fx, loadScript, script.file);';
    if (!out.includes(callAnchor)) throw Error('Test delta anchor missing: run-tests integration call');
    out = out.replace(callAnchor, callAnchor + '\n      runForkChecks(h, api);');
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
      "        ['GLOBAL', '默认代理', '自动选择', '直连'],",
      "        '极简国内外分流模式策略组应仅保留 GLOBAL、默认代理、自动选择和直连',",
      '      );',
    ].join('\n');
    if (!out.includes(anchor)) throw Error('Test delta anchor missing: minimal-mode group assertion');
    out = out.replace(anchor, FORK_MINIMAL_ASSERTION);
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
    const rawSource = await get('https://raw.githubusercontent.com/AIsouler/MyClash/' + meta.sha + '/' + file);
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
