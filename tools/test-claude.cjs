'use strict';
const fs = require('node:fs'),
  vm = require('node:vm'),
  assert = require('node:assert/strict');
const { patch, parseAnthropicSource, BLOCK } = require('./claude-route.cjs');
const { patchNodeDnsFallback } = require('./dns-fallback.cjs');
const { stripForkAddons } = require('./fork-addons.cjs');
const {
  applyForkHeader,
  configFiles,
  normalizeConfigSource,
  parseClaudeConfig,
  buildScript,
  get,
  main: syncUpstreamMain,
} = require('./sync-upstream.cjs');

function matchesDomainRule(rule, host) {
  const parts = rule.split(',');
  if (parts.length < 3) return false;
  const kind = parts[0];
  const pattern = parts[1].toLowerCase();
  const targetHost = host.toLowerCase();
  if (kind === 'DOMAIN') return targetHost === pattern;
  if (kind === 'DOMAIN-SUFFIX') return targetHost === pattern || targetHost.endsWith('.' + pattern);
  if (kind === 'DOMAIN-KEYWORD') return targetHost.includes(pattern);
  if (kind === 'DOMAIN-WILDCARD') {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^.]*');
    return new RegExp('^' + escaped + '$', 'i').test(targetHost);
  }
  return false;
}

function firstMatchingRule(rules, host) {
  return rules.find((rule) => matchesDomainRule(rule, host)) || null;
}

const anthropicFixture = [
  '# canonical list',
  'anthropic.com',
  'claude.ai @!ads',
  'claude.com',
  'clau.de',
  'domain:anthropic.com @!cn',
  'full:api.anthropic.com @!cn',
  'full:http-intake.logs.us5.datadoghq.com @telemetry',
  'full:o1158394.ingest.us.sentry.io @telemetry',
  'keyword:claude',
  'example.org @ads @!cn # ad entry should be skipped',
  'clean.example.org @!cn # non-ads entry retained',
  'alpha.example',
  'beta.example',
  'gamma.example',
  'delta.example',
  'epsilon.example',
  'zeta.example',
  'eta.example',
  'theta.example',
  'iota.example',
  'kappa.example',
  'lambda.example',
].join('\n');
const parsed = parseAnthropicSource(anthropicFixture);
for (const expected of [
  'DOMAIN-SUFFIX,anthropic.com,Claude固定出口',
  'DOMAIN-SUFFIX,claude.ai,Claude固定出口',
  'DOMAIN,api.anthropic.com,Claude固定出口',
  'DOMAIN,http-intake.logs.us5.datadoghq.com,Claude固定出口',
  'DOMAIN-KEYWORD,claude,Claude固定出口',
  'DOMAIN-SUFFIX,clean.example.org,Claude固定出口',
])
  assert.ok(parsed.includes(expected), 'parse missing ' + expected);
assert.ok(!parsed.includes('DOMAIN-SUFFIX,example.org,Claude固定出口'), 'parse leaked @ads entry');
assert.equal(parsed.filter((x) => x === 'DOMAIN-SUFFIX,anthropic.com,Claude固定出口').length, 1);
for (const directive of ['regexp:foo', 'include:foo', 'unknown:foo', 'bad..domain.com']) {
  assert.throws(
    () => parseAnthropicSource(anthropicFixture + '\n' + directive),
    /Unsupported|Invalid/,
    'Expected parser rejection: ' + directive,
  );
}

// Validate parseClaudeConfig schema hardening
assert.deepEqual(parseClaudeConfig({ node_name: '' }), { node_name: '' });
assert.deepEqual(parseClaudeConfig({ node_name: '🇹🇼 台湾 01' }), { node_name: '🇹🇼 台湾 01' });
for (const badCfg of [
  null,
  [],
  {},
  { node_name: '', extra: 1 },
  { node_name: 123 },
  { node_name: 'DIRECT' },
  { node_name: 'REJECT-DROP' },
  { node_name: 'GLOBAL' },
  { node_name: '直连' },
  { node_name: 'line1\nline2' },
]) {
  assert.throws(() => parseClaudeConfig(badCfg), /Claude config|Invalid Claude node_name/);
}
function originalUpstreamScript(source) {
  const addon = '// Shared add-on: upstream MyClash code is otherwise unchanged.';
  const gemini = '// Gemini Web P0 add-on (generated)';
  assert.ok(source.includes(addon) && source.includes(gemini));
  let upstream = source.slice(0, source.indexOf(addon));
  const claudeBlock =
    /^  \/\/ BEGIN MyClash-A- Claude routing \(generated\)\r?\n[\s\S]*?^  \/\/ END MyClash-A- Claude routing\r?\n/gm;
  const geminiBlock =
    /^  \/\/ BEGIN MyClash-A- Gemini routing \(generated\)\r?\n[\s\S]*?^  \/\/ END MyClash-A- Gemini routing\r?\n/gm;
  assert.equal((upstream.match(claudeBlock) || []).length, 1);
  assert.equal((upstream.match(geminiBlock) || []).length, 1);
  upstream = upstream.replace(claudeBlock, () => '').replace(geminiBlock, () => '');
  return upstream;
}

const sample = {
  proxies: [
    ...['🇹🇼 台湾 01', '🇹🇼 TW 02', '🇭🇰 香港 01', '🇯🇵 日本 01', '🇺🇸 美国 01', '🇸🇬 新加坡 01'].map((name, i) => ({
      name,
      type: 'ss',
      server: 'node' + i + '.example.net',
      port: 443,
      cipher: 'aes-128-gcm',
      password: 'test',
    })),
  ],
  dns: {},
};
const pinned = parseClaudeConfig(JSON.parse(fs.readFileSync('claude-route.json', 'utf8'))).node_name;
const fallbackSha = '0123456789abcdef0123456789abcdef01234567';
const unusualHeader = '/**\n * Unexpected upstream header\n */';
const preservedSource = unusualHeader + '\nconst originalCode = 1;\n';
const fallback = applyForkHeader(preservedSource, 'Script/Script.js', fallbackSha);
assert.ok(fallback.startsWith(unusualHeader + '\n\n/**\n'), 'Must preserve an unrecognized upstream comment');
assert.ok(fallback.endsWith('\nconst originalCode = 1;\n'), 'Must preserve original source code');
for (const expected of [
  ' * 本仓库：https://github.com/WhiCCX0/MyClash-A-',
  ' * 脚本链接：https://raw.githubusercontent.com/WhiCCX0/MyClash-A-/main/Script/Script.js',
  ' * 附加功能：Claude 固定出口、Gemini Web / AI Studio 独立分流（构建时自动注入）',
  ' * 构建基于上游提交：' + fallbackSha,
])
  assert.ok(fallback.includes(expected), 'Fallback missing: ' + expected);

for (const file of ['Script/mihomoScript.js', 'Script/Script.js']) {
  const source = fs.readFileSync(file, 'utf8');
  const firstComment = source.match(/^\/\*\*[\s\S]*?\*\//);
  assert.ok(firstComment, file + ': missing generated file header');
  const banner = firstComment[0];
  const lite = file === 'Script/Script.js';
  const version = lite ? '精简版' : '全量版';
  const filename = lite ? 'Script.js' : 'mihomoScript.js';
  assert.ok(banner.includes('mihomo配置覆写脚本（' + version + '）· MyClash-A- 定制版'));
  assert.ok(banner.includes('原作者：AIsouler（MIT License）'));
  assert.ok(banner.includes('本仓库：https://github.com/WhiCCX0/MyClash-A-'));
  assert.ok(banner.includes('脚本链接：https://raw.githubusercontent.com/WhiCCX0/MyClash-A-/main/Script/' + filename));
  assert.match(banner, /构建基于上游提交：[a-f0-9]{40}/);
  assert.ok(!source.includes('raw.githubusercontent.com/AIsouler/MyClash'), file + ': stale upstream Raw link');
  const main = vm.runInNewContext(source + '\nmain', {}, { timeout: 5000 });
  const cfg = main(structuredClone(sample));
  const g = cfg['proxy-groups'].find((x) => x.name === 'Claude固定出口');
  assert.ok(g);
  assert.equal(g.type, 'select');
  assert.equal(g.timeout, 5000, file + ': Claude selector should inherit selectBaseOption timeout');
  assert.equal(g['empty-fallback'], 'REJECT', file + ': Claude selector should inherit empty-fallback');
  assert.ok(g.proxies.includes('REJECT'));
  assert.ok(!g.proxies.includes('DIRECT'));
  assert.ok(!g.proxies.includes('自动选择'));
  assert.equal(cfg.rules.length, new Set(cfg.rules).size, file + ': duplicate rules emitted');
  const taiwanNames = new Set(['🇹🇼 台湾 01', '🇹🇼 TW 02']);
  const expectedTaiwan = ['REJECT', ...taiwanNames];
  const allowedTaiwan = new Set(expectedTaiwan);
  assert.ok(
    g.proxies.every((name) => allowedTaiwan.has(name)),
    file + ': non-Taiwan in Claude',
  );
  const byName = new Map(cfg['proxy-groups'].map((group) => [group.name, group]));
  for (const region of ['香港', '日本', '美国', '新加坡', '台湾']) {
    const manual = byName.get(region);
    const auto = byName.get(region + '-自动选择');
    assert.ok(manual && auto && auto.type === 'url-test', file + ': existing ' + region + ' groups must be preserved');
  }
  assert.ok(
    !cfg['proxy-groups'].some((group) => group.type === 'fallback' || group.name.endsWith('-故障转移')),
    file + ': unwanted fallback group',
  );
  assert.deepEqual(
    Array.from(g.proxies).sort(),
    (pinned ? (taiwanNames.has(pinned) ? [pinned, 'REJECT'] : ['REJECT']) : expectedTaiwan).sort(),
  );

  assert.equal(cfg.rules[0], 'DOMAIN-SUFFIX,sentry.io,REJECT');
  assert.ok(cfg.rules.includes('DOMAIN-SUFFIX,datadoghq.eu,REJECT'));
  // The fork's REJECT exceptions must survive regeneration of both scripts.
  // Keep the narrower ChatGPT experiment host instead of rejecting chatgpt.com.
  const forkRejects = ['DOMAIN-SUFFIX,ab.chatgpt.com,REJECT', 'DOMAIN-SUFFIX,oaistatsig.com,REJECT'];
  assert.deepEqual(Array.from(cfg.rules.slice(0, BLOCK.length)), Array.from(BLOCK), file + ': fork REJECT ordering');
  // Bilibili PCDN: preserve the narrow wildcard, not the entire biliapi.net suffix.
  const biliRejects = [
    'DOMAIN-WILDCARD,*pcdn*.biliapi.net,REJECT',
    'DOMAIN-SUFFIX,mcdn.bilivideo.cn,REJECT',
    'DOMAIN-SUFFIX,mcdn.bilivideo.com,REJECT',
    'DOMAIN-SUFFIX,szbdyd.com,REJECT',
    'DOMAIN-SUFFIX,mountaintoys.cn,REJECT',
  ];
  assert.ok(!BLOCK.includes('DOMAIN-SUFFIX,biliapi.net,REJECT'), 'Do not reject all Bilibili API domains');
  assert.ok(!BLOCK.includes('DOMAIN-SUFFIX,bilivideo.com,REJECT'), 'Do not reject all Bilibili video domains');
  for (const rule of biliRejects) {
    assert.ok(BLOCK.includes(rule), file + ': missing maintained Bilibili REJECT rule ' + rule);
    assert.equal(
      cfg.rules.filter((entry) => entry === rule).length,
      1,
      file + ': duplicated or missing Bilibili REJECT ' + rule,
    );
    const claudeAt = cfg.rules.indexOf('DOMAIN-SUFFIX,anthropic.com,Claude固定出口');
    const aiAt = cfg.rules.indexOf('RULE-SET,ai,AI');
    assert.ok(claudeAt < 0 || cfg.rules.indexOf(rule) < claudeAt, file + ': REJECT must precede Claude ' + rule);
    assert.ok(aiAt < 0 || cfg.rules.indexOf(rule) < aiAt, file + ': REJECT must precede AI ' + rule);
  }
  // Targeted Douyin candidates: no blanket Douyin CDN or Douyu block.
  const douyinRejects = ['DOMAIN-SUFFIX,xycdn.com,REJECT', 'DOMAIN,pull-hs-f5-hot.flive.douyincdn.com,REJECT'];
  for (const rule of douyinRejects) {
    assert.ok(BLOCK.includes(rule), file + ': missing maintained Douyin REJECT rule ' + rule);
    assert.equal(
      cfg.rules.filter((item) => item === rule).length,
      1,
      file + ': absent or duplicate Douyin REJECT ' + rule,
    );
    const claudeAt = cfg.rules.indexOf('DOMAIN-SUFFIX,anthropic.com,Claude固定出口');
    const geminiAt = cfg.rules.indexOf('DOMAIN,gemini.google.com,Gemini Web');
    assert.ok(claudeAt < 0 || cfg.rules.indexOf(rule) < claudeAt, file + ': Douyin REJECT must precede Claude');
    assert.ok(geminiAt < 0 || cfg.rules.indexOf(rule) < geminiAt, file + ': Douyin REJECT must precede Gemini');
  }
  for (const tooBroad of [
    'DOMAIN-SUFFIX,douyincdn.com,REJECT',
    'DOMAIN-SUFFIX,douyinvod.com,REJECT',
    'DOMAIN-SUFFIX,douyucdn.cn,REJECT',
  ])
    assert.ok(!BLOCK.includes(tooBroad), file + ': too broad Douyin/Douyu block ' + tooBroad);
  for (const rule of forkRejects) {
    assert.ok(BLOCK.includes(rule), file + ': missing maintained reject rule ' + rule);
    assert.ok(cfg.rules.includes(rule), file + ': missing generated reject rule ' + rule);
    const claudeAt = cfg.rules.indexOf('DOMAIN-SUFFIX,anthropic.com,Claude固定出口');
    assert.ok(cfg.rules.indexOf(rule) < claudeAt, file + ': REJECT rule must precede Claude ' + rule);
    const geminiAt = cfg.rules.indexOf('DOMAIN,gemini.google.com,Gemini Web');
    assert.ok(geminiAt < 0 || cfg.rules.indexOf(rule) < geminiAt, file + ': REJECT rule must precede Gemini ' + rule);
  }
  assert.ok(!BLOCK.includes('DOMAIN-SUFFIX,chatgpt.com,REJECT'), 'Do not reject all ChatGPT');
  assert.ok(!BLOCK.includes('DOMAIN-SUFFIX,statsigapi.net,REJECT'), 'Do not reject shared Statsig');
  // Keep Datadog shared domains routed while blocking only the specific US intakes.
  for (const domain of ['anthropic.com', 'claude.ai', 'claudeusercontent.com', 'datadoghq.com']) {
    const rule = 'DOMAIN-SUFFIX,' + domain + ',Claude固定出口';
    assert.ok(cfg.rules.includes(rule), file + ': missing suffix ' + domain);
  }
  assert.ok(!cfg.rules.includes('DOMAIN-SUFFIX,datadoghq.com,REJECT'));
  assert.ok(!cfg.rules.includes('DOMAIN-KEYWORD,datadoghq,REJECT'));
  for (const domain of ['siftscience.com', 'sift.com', 'hexagon-analytics.com']) {
    const rule = 'DOMAIN-SUFFIX,' + domain + ',REJECT';
    assert.ok(BLOCK.includes(rule), file + ': missing Sift block ' + domain);
    assert.equal(firstMatchingRule(cfg.rules, domain), rule);
    assert.equal(firstMatchingRule(cfg.rules, 'api3.' + domain), rule);
    assert.ok(!cfg.rules.includes('DOMAIN-SUFFIX,' + domain + ',Claude固定出口'), file + ': stale Sift route');
  }
  assert.equal(firstMatchingRule(cfg.rules, 'cdn.growthbook.io'), 'DOMAIN-SUFFIX,growthbook.io,Claude固定出口');
  for (const host of [
    'api.anthropic.com',
    'test.a-api.anthropic.com',
    'test.a-cdn.anthropic.com',
    'test.s-cdn.anthropic.com',
  ]) {
    assert.ok(firstMatchingRule(cfg.rules, host)?.endsWith(',Claude固定出口'), file + ': unexpected block for ' + host);
  }
  for (const host of [
    'hexagon-cdn.com',
    'b-1.hexagon-cdn.com',
    'test.b-0.hexagon-cdn.com',
    'nothexagon-analytics.com',
  ]) {
    assert.ok(!firstMatchingRule(BLOCK, host), file + ': overbroad Sift block for ' + host);
  }
  // Exact third-party web endpoints; telemetry collection is blocked separately.
  const thirdPartyExact = ['api-iam.intercom.io', 'nexus-websocket-a.intercom.io'];
  const intercomAt = cfg.rules.indexOf('DOMAIN-SUFFIX,intercom.io,AI');
  const genericAiAt = cfg.rules.indexOf('RULE-SET,ai,AI');
  for (const host of thirdPartyExact) {
    const rule = 'DOMAIN,' + host + ',Claude固定出口';
    const at = cfg.rules.indexOf(rule);
    assert.ok(at >= 0, file + ': missing exact third-party Claude route ' + rule);
    assert.equal(cfg.rules.filter((r) => r === rule).length, 1, file + ': duplicate third-party route ' + rule);
    assert.ok(genericAiAt < 0 || at < genericAiAt, file + ': third-party host routed after AI ' + rule);
    assert.ok(intercomAt < 0 || at < intercomAt, file + ': Intercom AI suffix shadows Claude ' + rule);
    assert.ok(
      !cfg.rules.includes('DOMAIN-SUFFIX,' + host + ',Claude固定出口'),
      file + ': avoid subdomain capture ' + host,
    );
  }
  for (const shared of ['intercom.io', 'stripe.com', 'googleapis.com', 'sentry.io']) {
    assert.ok(
      !cfg.rules.includes('DOMAIN-SUFFIX,' + shared + ',Claude固定出口'),
      file + ': overbroad Claude ' + shared,
    );
  }
  assert.ok(!cfg.rules.includes('IP-CIDR,34.8.0.0/16,Claude固定出口,no-resolve'));
  assert.ok(cfg.rules.includes('DOMAIN-SUFFIX,sentry.io,REJECT'));
  // Event intake REJECT must win over canonical Anthropic entries and the generic AI rules.
  const telemetryHosts = [
    'api.segment.io',
    'a-api.anthropic.com',
    'a-cdn.anthropic.com',
    's-cdn.anthropic.com',
    'b-0.hexagon-cdn.com',
    'cdn.usefathom.com',
    'browser-intake-us5-datadoghq.com',
    'http-intake.logs.us5.datadoghq.com',
  ];
  const anthropicAt = cfg.rules.indexOf('RULE-SET,myclash_claude_anthropic,Claude固定出口');
  const dataDogAt = cfg.rules.indexOf('DOMAIN-SUFFIX,datadoghq.com,Claude固定出口');
  assert.equal(cfg['log-level'], 'info', file + ': retain routing details in connection logs');
  assert.equal(cfg.rules.length, new Set(cfg.rules).size, file + ': duplicate final rule');
  for (const entry of cfg.rules) {
    const [type, host, target] = entry.split(',');
    if (type === 'DOMAIN' && target !== 'REJECT') {
      assert.ok(!firstMatchingRule(BLOCK, host), file + ': unreachable domain rule ' + entry);
    }
  }
  for (const host of telemetryHosts) {
    const rule = 'DOMAIN,' + host + ',REJECT';
    const at = cfg.rules.indexOf(rule);
    assert.ok(BLOCK.includes(rule), file + ': missing telemetry REJECT ' + host);
    assert.equal(cfg.rules.filter((r) => r === rule).length, 1, file + ': duplicate telemetry REJECT ' + host);
    assert.ok(at >= 0 && (anthropicAt < 0 || at < anthropicAt), file + ': telemetry after Anthropic');
    assert.ok(genericAiAt < 0 || at < genericAiAt, file + ': telemetry after generic AI');
    assert.ok(dataDogAt < 0 || at < dataDogAt, file + ': Datadog suffix shadows telemetry');
    assert.ok(!cfg.rules.includes('DOMAIN-SUFFIX,' + host + ',REJECT'), file + ': telemetry is not exact');
    assert.equal(firstMatchingRule(cfg.rules, host), rule, file + ': first-matched rule must REJECT ' + host);
  }
  // Bettbox log noise: three exact hosts must REJECT first and never widen to shared parents.
  const noiseHosts = ['log.mmstat.com', 'report.url.cn', 'workbuddy-pc.woa.com'];
  const cnDirectAt = cfg.rules.indexOf('RULE-SET,geolocation-cn,直连');
  const cnIpAt = cfg.rules.indexOf('RULE-SET,cn_ip,直连');
  for (const host of noiseHosts) {
    const rule = 'DOMAIN,' + host + ',REJECT';
    assert.ok(BLOCK.includes(rule), file + ': missing noise REJECT ' + host);
    assert.equal(cfg.rules.filter((r) => r === rule).length, 1, file + ': duplicate noise REJECT ' + host);
    const at = cfg.rules.indexOf(rule);
    assert.ok(at >= 0, file + ': absent noise REJECT ' + host);
    assert.ok(cnDirectAt < 0 || at < cnDirectAt, file + ': noise REJECT after geolocation-cn ' + host);
    assert.ok(cnIpAt < 0 || at < cnIpAt, file + ': noise REJECT after cn_ip ' + host);
    assert.ok(anthropicAt < 0 || at < anthropicAt, file + ': noise REJECT after Anthropic ' + host);
    assert.ok(genericAiAt < 0 || at < genericAiAt, file + ': noise REJECT after generic AI ' + host);
    assert.ok(!cfg.rules.includes('DOMAIN-SUFFIX,' + host + ',REJECT'), file + ': noise REJECT is not exact ' + host);
    assert.equal(firstMatchingRule(cfg.rules, host), rule, file + ': first-matched rule must REJECT ' + host);
  }
  for (const forbidden of [
    'DOMAIN-SUFFIX,mmstat.com,REJECT',
    'DOMAIN-SUFFIX,url.cn,REJECT',
    'DOMAIN-SUFFIX,woa.com,REJECT',
    'DOMAIN,localhost.wbridge.wps.cn,REJECT',
    'DOMAIN-SUFFIX,wps.cn,REJECT',
    'DOMAIN-SUFFIX,workbuddy.ai,REJECT',
  ])
    assert.ok(!BLOCK.includes(forbidden), file + ': overbroad noise block ' + forbidden);
  for (const safeHost of ['gm.mmstat.com', 'a.url.cn', 'www.workbuddy.ai', 'localhost.wbridge.wps.cn']) {
    const hit = firstMatchingRule(cfg.rules, safeHost);
    assert.ok(!hit || !hit.endsWith(',REJECT'), file + ': false-positive noise REJECT for ' + safeHost);
  }
  assert.equal(
    firstMatchingRule(cfg.rules, 'o1158394.ingest.us.sentry.io'),
    'DOMAIN-SUFFIX,sentry.io,REJECT',
    file + ': Sentry intake must first hit REJECT',
  );
  assert.equal(
    firstMatchingRule(cfg.rules, 'app.datadoghq.com'),
    'DOMAIN-SUFFIX,datadoghq.com,Claude固定出口',
    file + ': non-intake Datadog host must still route via Claude固定出口',
  );
  assert.ok(!cfg.rules.includes('DOMAIN,browser-intake-us5-datadoghq.com,Claude固定出口'));
  for (const broad of ['segment.io', 'segment.com', 'usefathom.com', 'datadoghq.com']) {
    assert.ok(!BLOCK.includes('DOMAIN-SUFFIX,' + broad + ',REJECT'), file + ': overbroad telemetry block ' + broad);
  }
  // javdb.com (and subdomains) must use Claude before generic routes without being in the telemetry block.
  const javdb = 'DOMAIN-SUFFIX,javdb.com,Claude固定出口';
  const javdbAt = cfg.rules.indexOf(javdb);
  assert.equal(cfg.rules.filter((rule) => rule === javdb).length, 1, file + ': missing or duplicate javdb route');
  assert.ok(genericAiAt < 0 || javdbAt < genericAiAt, file + ': javdb must precede AI');
  assert.ok(!BLOCK.some((rule) => rule.includes(',javdb.com,REJECT')));
  assert.equal(firstMatchingRule(cfg.rules, 'javdb.com'), javdb);
  assert.equal(firstMatchingRule(cfg.rules, 'www.javdb.com'), javdb);
  // Test the published result, not just the injection source: only inbound
  // Anthropic IPv4 ranges are destination routes. Outbound ranges are for
  // Anthropic-initiated traffic and should not widen client-side routing.
  const networkRules = [
    'IP-CIDR,160.79.104.0/23,Claude固定出口,no-resolve',
    'IP-CIDR,153.61.224.0/22,Claude固定出口,no-resolve',
    'IP-CIDR6,2607:6bc0::/48,Claude固定出口,no-resolve',
    'IP-CIDR6,2607:6bc0:11::/48,Claude固定出口,no-resolve',
    'IP-ASN,399358,Claude固定出口,no-resolve',
    'IP-ASN,4167,Claude固定出口,no-resolve',
    'IP-ASN,60808,Claude固定出口,no-resolve',
    'IP-ASN,400243,Claude固定出口,no-resolve',
    'IP-ASN,401551,Claude固定出口,no-resolve',
  ];
  assert.deepEqual(
    Array.from(cfg.rules).filter((rule) => /^IP-(?:CIDR6?|ASN),/.test(rule) && rule.includes(',Claude固定出口,')),
    networkRules,
    file + ': review changes against official inbound ranges and ASN registrations',
  );
  for (const rule of networkRules) {
    assert.ok(
      cfg.rules.indexOf(rule) < cfg.rules.indexOf('PROCESS-NAME,claude.exe,Claude固定出口'),
      file + ': inbound IP route should precede process fallback',
    );
  }
  // LAN/private destinations must go DIRECT before the claude.exe process fallback (and Gemini IN-USER),
  // otherwise intranet traffic from those processes is sent to Claude固定出口 or rejected.
  const processAt = cfg.rules.indexOf('PROCESS-NAME,claude.exe,Claude固定出口');
  for (const rule of ['RULE-SET,private,DIRECT', 'RULE-SET,private_ip,DIRECT,no-resolve']) {
    assert.equal(cfg.rules.filter((entry) => entry === rule).length, 1, file + ': missing or duplicate ' + rule);
    assert.ok(cfg.rules.indexOf(rule) < processAt, file + ': LAN direct must precede process fallback ' + rule);
    assert.ok(
      cfg.rules.indexOf(rule) > cfg.rules.indexOf('DOMAIN-SUFFIX,anthropic.com,Claude固定出口'),
      file + ': LAN direct must not precede Claude domain rules ' + rule,
    );
  }
  for (const outbound of ['160.79.104.0/21', '153.61.208.0/20']) {
    assert.ok(
      !cfg.rules.includes('IP-CIDR,' + outbound + ',Claude固定出口,no-resolve'),
      file + ': outbound Anthropic source IP wrongly used as destination route ' + outbound,
    );
  }
  // Shared third-party domains must not be globally hijacked.
  const aiAt = cfg.rules.indexOf('RULE-SET,ai,AI');
  for (const rule of ['DOMAIN,anthropic-com.ghost.io,Claude固定出口', 'PROCESS-NAME,claude.exe,Claude固定出口']) {
    const at = cfg.rules.indexOf(rule);
    assert.ok(at >= 0 && (aiAt < 0 || at < aiAt), file + ': absent/late ' + rule);
  }
  for (const shared of [
    'storage.googleapis.com',
    'raw.githubusercontent.com',
    'challenges.cloudflare.com',
    'statsigapi.net',
    'intercom.io',
  ]) {
    assert.ok(
      !cfg.rules.some((rule) => rule.includes(',' + shared + ',Claude固定出口')),
      file + ': overbroad shared-domain rule for ' + shared,
    );
  }
  assert.ok(
    cfg.rules.indexOf('DOMAIN-SUFFIX,datadoghq.com,Claude固定出口') <
      cfg.rules.indexOf('PROCESS-NAME,claude.exe,Claude固定出口'),
  );

  const generatedRules = Array.from(vm.runInNewContext(source + '\nANTHROPIC_RULES', {}, { timeout: 5000 }));
  assert.ok(generatedRules.length >= 15, file + ': missing generated domain list');
  for (const rule of generatedRules) {
    assert.ok(cfg.rules.includes(rule), file + ': lost canonical Anthropic rule ' + rule);
  }
  for (const core of ['anthropic.com', 'claude.ai', 'claude.com', 'clau.de']) {
    assert.ok(cfg.rules.includes('DOMAIN-SUFFIX,' + core + ',Claude固定出口'), file + ': missing core domain ' + core);
  }
  const provider = cfg['rule-providers'].myclash_claude_anthropic;
  assert.ok(
    provider &&
      provider.type === 'http' &&
      provider.behavior === 'domain' &&
      provider.format === 'mrs' &&
      provider.url.startsWith(vm.runInNewContext(source + '\nruleSetBaseUrl', {}, { timeout: 5000 })) &&
      provider.url.endsWith('geosite/anthropic.mrs'),
  );
  const claudeIdx = cfg.rules.indexOf('RULE-SET,myclash_claude_anthropic,Claude固定出口');
  const aiIdx = cfg.rules.indexOf('RULE-SET,ai,AI');
  if (aiIdx >= 0) assert.ok(claudeIdx >= 0 && claudeIdx < aiIdx, file + ': Claude after AI');
  for (const core of ['anthropic.com', 'claude.ai', 'claude.com', 'clau.de'])
    assert.ok(aiIdx < 0 || cfg.rules.indexOf('DOMAIN-SUFFIX,' + core + ',Claude固定出口') < aiIdx);

  assert.ok(cfg.dns && cfg.tun && cfg.profile['store-selected']);
  if (pinned) {
    assert.ok(g.proxies.length <= 2);
    assert.equal(g.proxies[0], g.proxies.length === 2 ? pinned : 'REJECT');
  } else {
    assert.equal(g.proxies[0], 'REJECT');
    assert.equal(g.proxies.length, expectedTaiwan.length);
  }
  const noTw = main({
    proxies: [
      { name: '🇺🇸 美国 01', type: 'ss', server: 'example.net', port: 443, cipher: 'aes-128-gcm', password: 'test' },
    ],
    dns: {},
  });
  const noTwGroup = noTw['proxy-groups'].find((x) => x.name === 'Claude固定出口');
  assert.deepEqual(Array.from(noTwGroup.proxies), ['REJECT'], file + ': missing Taiwan must reject');
  assert.ok(!noTw['proxy-groups'].some((x) => x.type === 'fallback' || x.name.endsWith('-故障转移')));

  const upstream = originalUpstreamScript(source);
  const runner = (name) => vm.runInNewContext(patch(upstream, name, generatedRules) + '\nmain', {}, { timeout: 5000 });
  for (const name of ['🇹🇼 台湾 01', '🇹🇼 台湾 $& 01', '🇭🇰 香港 01']) {
    const config = structuredClone(sample);
    config.proxies.push({
      name: '🇹🇼 台湾 $& 01',
      type: 'ss',
      server: 'pinned.example.net',
      port: 443,
      cipher: 'aes-128-gcm',
      password: 'test',
    });
    const actual = runner(name)(config)['proxy-groups'].find((x) => x.name === 'Claude固定出口');
    assert.ok(actual, file + ': missing pinned group');
    const expected = name === '🇭🇰 香港 01' ? ['REJECT'] : [name, 'REJECT'];
    assert.deepEqual(Array.from(actual.proxies), expected, file + ': bad pinned name ' + name);
    assert.equal(
      actual['default-selected'],
      expected.length === 2 ? name : 'REJECT',
      file + ': default-selected mismatch',
    );
  }
  console.log('PASS ' + file);
}

// 配置模板同步：上游原文即交付内容，只统一换行并拒绝 HTML/残缺内容
{
  const crlf = ['proxy-groups:', '  - name: 默认代理', 'rules:', "  - 'MATCH,默认代理'"].join('\r\n');
  assert.equal(
    normalizeConfigSource(crlf, 'Config/mihomoConfig.yaml'),
    crlf.replace(/\r\n/g, '\n'),
    '换行应归一为 LF，内容不得改动',
  );
  assert.deepEqual(Array.from(configFiles), ['Config/mihomoConfig.yaml'], '配置同步名单只应包含上游仍提供的全量模板');
  assert.throws(() => normalizeConfigSource('', 'Config/x.yaml'), /Invalid upstream config/);
  assert.throws(() => normalizeConfigSource(undefined, 'Config/x.yaml'), /Invalid upstream config/);
  assert.throws(() => normalizeConfigSource('  \n ', 'Config/x.yaml'), /Invalid upstream config/);
  assert.throws(() => normalizeConfigSource('<!DOCTYPE html><html></html>', 'Config/x.yaml'), /not YAML/);
  assert.throws(() => normalizeConfigSource('rules:\n  - MATCH,DIRECT\n', 'Config/x.yaml'), /proxy-groups:/);
  assert.throws(() => normalizeConfigSource('proxy-groups:\n  - name: a\n', 'Config/x.yaml'), /rules:/);
  console.log('PASS sync-upstream config templates');
}

// 定制只附加、不改写：去掉附加内容后必须与上游源码逐字一致（换行统一为 LF）
{
  const upstreamLike = [
    "const selectBaseOption = { type: 'select' };",
    "const iconBaseUrl = '';",
    'function main(config) {',
    '  const newConfig = {};',
    "  newConfig['proxy-groups'] = [];",
    "  newConfig['rules'] = []; // $& $1",
    '  return newConfig;',
    '}',
    '',
  ].join('\n');
  const geminiCfg = { in_users: ['gemini-01'], process_path_regex: '' };
  const built = buildScript(upstreamLike, '', parsed, geminiCfg);
  assert.equal(stripForkAddons(built), upstreamLike);
  const [domains, routes] = vm.runInNewContext(built + '\n[ANTHROPIC_RULES, ROUTE]');
  assert.ok(!domains.some((rule) => rule.includes('ingest.us.sentry.io') || rule.includes('http-intake.logs.us5')));
  assert.ok(!routes.some((rule) => domains.includes(rule)), 'canonical domains duplicated in fallback rules');
  assert.ok(routes.includes('DOMAIN-SUFFIX,claude.dev,Claude固定出口'), 'keep fallback when absent upstream');
  assert.equal(buildScript(upstreamLike.replace(/\n/g, '\r\n'), '', parsed, geminiCfg), built, 'CRLF 应归一为 LF');
  for (const name of ['addNodeDnsFallback', 'addClaudeRoute', 'addGeminiRoute', 'addHy2Group']) {
    assert.equal(built.split('function ' + name + '(').length, 2, name + ' 应恰好附加一次');
  }
  assert.throws(() => stripForkAddons(upstreamLike), /add-on section missing/);
  assert.throws(
    () => stripForkAddons(built.replace('// BEGIN MyClash-A- Claude routing', '// removed')),
    /Expected 3 fork call blocks/,
  );
  console.log('PASS fork add-ons only append');
}

// 节点 DNS 兜底的接入：锚点唯一才接入，重复接入或锚点缺失必须抛错
{
  const upstreamLike = 'function main(config) {\n  const newConfig = {};\n  return newConfig;\n}\n';
  const patched = patchNodeDnsFallback(upstreamLike);
  assert.ok(patched.includes('  addNodeDnsFallback(config, newConfig);\n'));
  assert.ok(patched.includes('function addNodeDnsFallback(config, newConfig) {'));
  assert.throws(() => patchNodeDnsFallback(patched), /unpatched MyClash source/);
  assert.throws(() => patchNodeDnsFallback('const x = 1;'), /single return newConfig/);
  assert.throws(() => patchNodeDnsFallback(upstreamLike + upstreamLike), /single return newConfig/);
  assert.throws(() => patchNodeDnsFallback(null), /unpatched MyClash source/);
  console.log('PASS node DNS fallback injection');
}

// Async unit tests for sync-upstream get() HTTP 4xx fail-fast & non-HTTPS rejection
(async () => {
  await assert.rejects(() => get('http://example.com/file.js'), /Refusing non-HTTPS URL/);
  let calls404 = 0;
  const mock404 = async () => {
    calls404 += 1;
    return { ok: false, status: 404, text: async () => '' };
  };
  await assert.rejects(() => get('https://example.com/missing.js', mock404), /HTTP 404/);
  assert.equal(calls404, 1, 'HTTP 404 client error must fail fast without retrying');
  console.log('PASS sync-upstream HTTP guardrails');

  // Async unit tests for sync-upstream main() parallel Wave 2 & atomic disk writes
  const testSha = 'a'.repeat(40);
  const rawBase = 'https://raw.githubusercontent.com/AIsouler/MyClash/' + testSha + '/';
  const expectedWave2Urls = [
    rawBase + 'Script/mihomoScript.js',
    rawBase + 'Script/mihomoScriptLite.js',
    rawBase + 'Config/mihomoConfig.yaml',
  ];
  const invisible =
    /[\p{Default_Ignorable_Code_Point}--[\u200C\u200D\uFE00-\uFE0F\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}]]/gv;
  const upstreamScriptFixture = [
    '/**',
    ' * mihomo配置覆写脚本',
    ' * 原作者：AIsouler',
    ' */',
    `// ${invisible}`,
    `const invisible = ${invisible};`,
    "const selectBaseOption = { type: 'select' };",
    "const iconBaseUrl = '';",
    'function main(config) {',
    '  const newConfig = {};',
    "  newConfig['proxy-groups'] = [];",
    "  newConfig['rules'] = [];",
    '  return newConfig;',
    '}',
    '',
  ].join('\n');
  const upstreamConfigFixture = 'proxy-groups:\n  - name: 默认代理\nrules:\n  - MATCH,默认代理\n';
  const mockReadFileSync = (file) => {
    if (file === 'claude-route.json') return JSON.stringify({ node_name: '' });
    if (file === 'gemini-route.json') return JSON.stringify({ in_users: ['gemini-01'], process_path_regex: '' });
    throw Error('Unexpected readFileSync: ' + file);
  };
  const okResponse = (body) => ({ ok: true, status: 200, text: async () => body });

  // 1) All 3 SHA-pinned URLs must dispatch concurrently in Wave 2 before any Wave 2 response resolves;
  //    write order and log format must match original behavior.
  {
    const wave2Dispatched = [];
    const wave2Deferred = [];
    const writes = [];
    const logs = [];
    let releaseTimer;
    const allDispatched = new Promise((resolve, reject) => {
      releaseTimer = setTimeout(
        () => reject(Error('Wave 2 did not dispatch all 3 SHA-pinned fetches concurrently')),
        500,
      );
      wave2Deferred.releaseCheck = () => {
        if (wave2Dispatched.length === expectedWave2Urls.length) {
          clearTimeout(releaseTimer);
          resolve();
        }
      };
    });

    const mockFetch = async (url) => {
      if (url === 'https://api.github.com/repos/AIsouler/MyClash/commits/main') {
        return okResponse(JSON.stringify({ sha: testSha }));
      }
      if (url === 'https://raw.githubusercontent.com/v2fly/domain-list-community/master/data/anthropic') {
        return okResponse(anthropicFixture);
      }
      assert.ok(expectedWave2Urls.includes(url), 'Unexpected Wave 2 URL: ' + url);
      wave2Dispatched.push(url);
      wave2Deferred.releaseCheck();
      await allDispatched;
      return okResponse(url.endsWith('.yaml') ? upstreamConfigFixture : upstreamScriptFixture);
    };

    await syncUpstreamMain({
      fetchImpl: mockFetch,
      readFileSync: mockReadFileSync,
      writeFileSync: (file, content) => writes.push([file, content]),
      log: (msg) => logs.push(msg),
    });

    assert.deepEqual(wave2Dispatched, expectedWave2Urls, 'All 3 SHA-pinned URLs must be dispatched in Wave 2');
    assert.deepEqual(
      writes.map(([file]) => file),
      ['Script/mihomoScript.js', 'Script/Script.js', 'Config/mihomoConfig.yaml'],
      'Write order must remain scripts first, then config templates',
    );
    const sample = 'H\u200BK\u00AD\u034F\u200C\u200D\uFE0F\u{E0020}\u{E007F}\u{E0100}\u{E01EF}\u{E0001}';
    for (const [file, source] of writes.slice(0, 2)) {
      assert.ok(source.includes(`// ${invisible}`), file + ' 保留注释中的正则文本');
      const compiled = vm.runInNewContext(source + '\ninvisible');
      assert.equal(compiled.flags, 'gu', file + ' 使用 ES2020 正则');
      assert.equal(sample.replace(compiled, ''), sample.replace(invisible, ''), file + ' 保留上游不可见字符语义');
    }
    assert.deepEqual(logs, [
      'Anthropic canonical rules: ' + parsed.length,
      'Script/mihomoScript.js built at ' + testSha,
      'Script/Script.js built at ' + testSha,
      'Config/mihomoConfig.yaml synced at ' + testSha,
    ]);
  }

  // 2) A configFiles fetch failure must reject main() with zero writeFileSync calls.
  {
    const writes = [];
    const mockFetchFail = async (url) => {
      if (url === 'https://api.github.com/repos/AIsouler/MyClash/commits/main') {
        return okResponse(JSON.stringify({ sha: testSha }));
      }
      if (url === 'https://raw.githubusercontent.com/v2fly/domain-list-community/master/data/anthropic') {
        return okResponse(anthropicFixture);
      }
      if (url === rawBase + 'Config/mihomoConfig.yaml') {
        return { ok: false, status: 404, text: async () => '' };
      }
      return okResponse(url.endsWith('.yaml') ? upstreamConfigFixture : upstreamScriptFixture);
    };
    await assert.rejects(
      () =>
        syncUpstreamMain({
          fetchImpl: mockFetchFail,
          readFileSync: mockReadFileSync,
          writeFileSync: (file, content) => writes.push([file, content]),
          log: () => {},
        }),
      /HTTP 404/,
    );
    assert.equal(writes.length, 0, 'Fetch failure on configFiles must perform zero writes');
  }

  // 3) A configFiles transform failure must reject main() with zero writeFileSync calls.
  {
    const writes = [];
    const mockFetchBadYaml = async (url) => {
      if (url === 'https://api.github.com/repos/AIsouler/MyClash/commits/main') {
        return okResponse(JSON.stringify({ sha: testSha }));
      }
      if (url === 'https://raw.githubusercontent.com/v2fly/domain-list-community/master/data/anthropic') {
        return okResponse(anthropicFixture);
      }
      if (url === rawBase + 'Config/mihomoConfig.yaml') {
        return okResponse('<!DOCTYPE html><html>error</html>');
      }
      return okResponse(url.endsWith('.yaml') ? upstreamConfigFixture : upstreamScriptFixture);
    };
    await assert.rejects(
      () =>
        syncUpstreamMain({
          fetchImpl: mockFetchBadYaml,
          readFileSync: mockReadFileSync,
          writeFileSync: (file, content) => writes.push([file, content]),
          log: () => {},
        }),
      /Upstream config is not YAML/,
    );
    assert.equal(writes.length, 0, 'Transform failure on configFiles must perform zero writes');
  }
  console.log('PASS sync-upstream parallel wave & atomic writes');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
