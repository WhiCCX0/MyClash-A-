'use strict';
const fs = require('node:fs');
const { patch, parseAnthropicSource } = require('./claude-route.cjs');
const { patchNodeDnsFallback } = require('./dns-fallback.cjs');
const { stripForkAddons } = require('./fork-addons.cjs');
const { parseGeminiConfig, patchGemini } = require('./gemini-route.cjs');
const files = ['Script/mihomoScript.js', 'Script/Script.js'];
// 本仓库发布文件名 → 上游源文件名。上游 2026-12-20（9fbf8ce）把精简版 Script.js 改名为 mihomoScriptLite.js；
// 本仓库继续发布为 Script/Script.js，已有订阅链接不变。
const upstreamSourceOf = {
  'Script/mihomoScript.js': 'Script/mihomoScript.js',
  'Script/Script.js': 'Script/mihomoScriptLite.js',
};
// 上游配置模板原样跟随：不注入 fork 头注释与路由，仅做换行归一与结构校验。
// 上游 26bd52c（2026-12-30）已删除精简版静态配置 Config/mihomoConfigLite.yaml，仅保留全量模板。
const configFiles = ['Config/mihomoConfig.yaml'];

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

// 依次附加本仓库定制，并确认除换行归一外上游源码一字未改：定制只允许附加，不允许改写。
function buildScript(rawSource, nodeName, anthropicRules, geminiCfg) {
  const upstream = rawSource.replace(/\r\n?/g, '\n');
  const withDnsFallback = patchNodeDnsFallback(upstream);
  const built = patchGemini(patch(withDnsFallback, nodeName, anthropicRules), geminiCfg);
  if (stripForkAddons(built) !== upstream) throw Error('Fork add-ons must not alter upstream source');
  return built;
}

// 路由注入通过逐字校验后，再为 ES2020 编译上游的 Unicode 集合差。
// 仅处理「默认可忽略字符减去一组码点区间」，其他新语法仍由 ES2020 检查拦截。
function compileInvisibleChars(source) {
  const espree = require(require.resolve('espree', { paths: [__dirname + '/../Test'] }));
  const { tokens } = espree.parse(source, { ecmaVersion: 2024, tokens: true });
  const prefix = String.raw`[\p{Default_Ignorable_Code_Point}--`;
  for (const { regex, start, end } of tokens.reverse()) {
    if (regex?.flags !== 'gv' || !regex.pattern.startsWith(prefix)) continue;
    const excluded = regex.pattern.slice(prefix.length, -1);
    if (!/^\[(?:\\u(?:[0-9a-f]{4}|\{[0-9a-f]+\})-?)+\]$/i.test(excluded)) continue;
    // 先排除有语义的字符，再匹配同一码点。u 保证补充平面字符不会被拆开。
    const literal = String.raw`/(?!${excluded})\p{Default_Ignorable_Code_Point}/gu`;
    source = source.slice(0, start) + literal + source.slice(end);
  }
  return source;
}

async function main({
  fetchImpl = fetch,
  readFileSync = fs.readFileSync,
  writeFileSync = fs.writeFileSync,
  log = console.log,
} = {}) {
  const cfg = parseClaudeConfig(JSON.parse(readFileSync('claude-route.json', 'utf8')));
  const geminiCfg = parseGeminiConfig(JSON.parse(readFileSync('gemini-route.json', 'utf8')));
  // Fetch upstream commit metadata and Anthropic canonical domain list concurrently.
  const [metaText, anthropicSource] = await Promise.all([
    get('https://api.github.com/repos/AIsouler/MyClash/commits/main', fetchImpl),
    get('https://raw.githubusercontent.com/v2fly/domain-list-community/master/data/anthropic', fetchImpl),
  ]);
  const meta = JSON.parse(metaText);
  if (!meta || typeof meta !== 'object' || !/^[a-f0-9]{40}$/.test(meta.sha)) {
    throw Error('Invalid upstream SHA');
  }
  const anthropicRules = parseAnthropicSource(anthropicSource);
  log('Anthropic canonical rules: ' + anthropicRules.length);

  // Fetch and transform all SHA-pinned upstream scripts and config templates in one parallel wave.
  const [builtEntries, configEntries] = await Promise.all([
    Promise.all(
      files.map(async (file) => {
        const rawSource = await get(
          'https://raw.githubusercontent.com/AIsouler/MyClash/' + meta.sha + '/' + upstreamSourceOf[file],
          fetchImpl,
        );
        const built = buildScript(rawSource, cfg.node_name, anthropicRules, geminiCfg);
        return [file, applyForkHeader(compileInvisibleChars(built), file, meta.sha)];
      }),
    ),
    Promise.all(
      configFiles.map(async (file) => {
        const rawSource = await get(
          'https://raw.githubusercontent.com/AIsouler/MyClash/' + meta.sha + '/' + file,
          fetchImpl,
        );
        return [file, normalizeConfigSource(rawSource, file)];
      }),
    ),
  ]);

  // Defer all disk writes until every fetch and in-memory transform succeeds.
  for (const [file, content] of builtEntries) {
    writeFileSync(file, content);
    log(file + ' built at ' + meta.sha);
  }

  for (const [file, content] of configEntries) {
    writeFileSync(file, content);
    log(file + ' synced at ' + meta.sha);
  }
}

module.exports = {
  applyForkHeader,
  buildScript,
  configFiles,
  normalizeConfigSource,
  parseClaudeConfig,
  get,
  main,
};
if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
