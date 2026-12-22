'use strict';
const fs = require('node:fs'),
  vm = require('node:vm'),
  assert = require('node:assert/strict');
const { patch, parseAnthropicSource, BLOCK } = require('./claude-route.cjs');
const {
  applyForkHeader,
  configFiles,
  normalizeConfigSource,
  parseClaudeConfig,
  hardenUpstreamSource,
  applyTestDeltas,
  testFiles,
  get,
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
  // 台湾-自动选择（url-test）不进入 Claude 候选，避免出口 IP 随测速切换
  const taiwanGroupNames = ['台湾'];
  assert.ok(!g.proxies.includes('台湾-自动选择'), file + ': Claude selector must not offer 台湾-自动选择');
  const expectedTaiwan = ['REJECT', ...taiwanNames, ...taiwanGroupNames];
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
  // Claude owns the requested registrable domains, including Datadog US intake.
  // A broad Datadog REJECT would shadow the new Claude rule.
  for (const domain of ['anthropic.com', 'claude.ai', 'claudeusercontent.com', 'datadoghq.com']) {
    const rule = 'DOMAIN-SUFFIX,' + domain + ',Claude固定出口';
    assert.ok(cfg.rules.includes(rule), file + ': missing suffix ' + domain);
  }
  assert.ok(!cfg.rules.includes('DOMAIN-SUFFIX,datadoghq.com,REJECT'));
  assert.ok(!cfg.rules.includes('DOMAIN-KEYWORD,datadoghq,REJECT'));
  assert.ok(cfg.rules.includes('DOMAIN-SUFFIX,siftscience.com,Claude固定出口'));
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
    'cdn.usefathom.com',
    'browser-intake-us5-datadoghq.com',
    'http-intake.logs.us5.datadoghq.com',
  ];
  const anthropicAt = cfg.rules.indexOf('RULE-SET,myclash_claude_anthropic,Claude固定出口');
  const dataDogAt = cfg.rules.indexOf('DOMAIN-SUFFIX,datadoghq.com,Claude固定出口');
  const aiFathomAt = cfg.rules.indexOf('DOMAIN,cdn.usefathom.com,AI');
  for (const host of telemetryHosts) {
    const rule = 'DOMAIN,' + host + ',REJECT';
    const at = cfg.rules.indexOf(rule);
    assert.ok(BLOCK.includes(rule), file + ': missing telemetry REJECT ' + host);
    assert.equal(cfg.rules.filter((r) => r === rule).length, 1, file + ': duplicate telemetry REJECT ' + host);
    assert.ok(at >= 0 && (anthropicAt < 0 || at < anthropicAt), file + ': telemetry after Anthropic');
    assert.ok(genericAiAt < 0 || at < genericAiAt, file + ': telemetry after generic AI');
    assert.ok(dataDogAt < 0 || at < dataDogAt, file + ': Datadog suffix shadows telemetry');
    assert.ok(aiFathomAt < 0 || at < aiFathomAt, file + ': Fathom AI shadows telemetry');
    assert.ok(!cfg.rules.includes('DOMAIN-SUFFIX,' + host + ',REJECT'), file + ': telemetry is not exact');
    assert.equal(firstMatchingRule(cfg.rules, host), rule, file + ': first-matched rule must REJECT ' + host);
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
  const inboundIpv4 = [
    'IP-CIDR,160.79.104.0/23,Claude固定出口,no-resolve',
    'IP-CIDR,153.61.224.0/22,Claude固定出口,no-resolve',
  ];
  for (const rule of inboundIpv4) {
    assert.ok(cfg.rules.includes(rule), file + ': missing inbound Claude IPv4 ' + rule);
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

  const upstream = hardenUpstreamSource(originalUpstreamScript(source));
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
  assert.deepEqual(
    Array.from(configFiles),
    ['Config/mihomoConfig.yaml', 'Config/mihomoConfigLite.yaml'],
    '配置同步名单应覆盖两份模板',
  );
  assert.throws(() => normalizeConfigSource('', 'Config/x.yaml'), /Invalid upstream config/);
  assert.throws(() => normalizeConfigSource(undefined, 'Config/x.yaml'), /Invalid upstream config/);
  assert.throws(() => normalizeConfigSource('  \n ', 'Config/x.yaml'), /Invalid upstream config/);
  assert.throws(() => normalizeConfigSource('<!DOCTYPE html><html></html>', 'Config/x.yaml'), /not YAML/);
  assert.throws(() => normalizeConfigSource('rules:\n  - MATCH,DIRECT\n', 'Config/x.yaml'), /proxy-groups:/);
  assert.throws(() => normalizeConfigSource('proxy-groups:\n  - name: a\n', 'Config/x.yaml'), /rules:/);
  console.log('PASS sync-upstream config templates');
}

// 测试套件同步：换行归一 + 带守卫的差异叠加 + 幂等 + 锚点消失时抛错
{
  assert.deepEqual(
    Array.from(testFiles).sort(),
    [
      'Test/README.md',
      'Test/lib/fixtures.js',
      'Test/lib/harness.js',
      'Test/lib/loader.js',
      'Test/lib/options.js',
      'Test/lib/quickjs-check.js',
      'Test/lib/scripts.js',
      'Test/run-tests.js',
      'Test/suites/integration.js',
      'Test/suites/unit.js',
    ].sort(),
    '测试同步名单应与预期一致',
  );
  const loaderSrc = 'module.exports = {\n  ruleOptionsEnable,\n  Compatible_With_Bettbox\n};';
  const patchedLoader = applyTestDeltas('Test/lib/loader.js', loaderSrc.replace(/\n/g, '\r\n'));
  assert.ok(patchedLoader.includes('isIpAddress'), 'loader 应补 isIpAddress 导出');
  assert.ok(patchedLoader.includes('defaultDns') && patchedLoader.includes('proxyServerDns'));
  assert.ok(!patchedLoader.includes('\r'), '换行应归一为 LF');
  assert.equal(applyTestDeltas('Test/lib/loader.js', patchedLoader), patchedLoader, '重复应用应幂等');
  // 上游 concord 版把 Bettbox 导出改成 typeof 守卫（含行内注释），整行应原样保留并在其后追加
  const guardedLine =
    "  Compatible_With_Bettbox: typeof Compatible_With_Bettbox === 'undefined' ? null : Compatible_With_Bettbox";
  const guardedSrc =
    'module.exports = {\n  ruleOptionsEnable,\n  // concord 版已移除 Bettbox 适配\n' +
    guardedLine +
    '\n};\nif (x) {\n}';
  const patchedGuarded = applyTestDeltas('Test/lib/loader.js', guardedSrc);
  assert.ok(
    patchedGuarded.includes(guardedLine + ',\n  isIpAddress,\n  defaultDns,\n  proxyServerDns\n};'),
    'typeof 守卫写法也应补齐本仓库导出',
  );
  assert.equal(applyTestDeltas('Test/lib/loader.js', patchedGuarded), patchedGuarded, '守卫写法重复应用应幂等');
  // 上游 2026-12-18 起自己导出 isIpAddress：只补本仓库缺的导出，不重复 isIpAddress
  const upstreamExportsIp = 'module.exports = {\n  isIpAddress,\n  ruleOptionsEnable,\n  Compatible_With_Bettbox\n};';
  const patchedExportsIp = applyTestDeltas('Test/lib/loader.js', upstreamExportsIp);
  assert.equal(patchedExportsIp.split('isIpAddress').length, 2, '上游已导出 isIpAddress 时不得重复追加');
  assert.ok(patchedExportsIp.includes('  Compatible_With_Bettbox,\n  defaultDns,\n  proxyServerDns\n};'));
  assert.equal(applyTestDeltas('Test/lib/loader.js', patchedExportsIp), patchedExportsIp, '重复应用应幂等');
  assert.throws(() => applyTestDeltas('Test/lib/loader.js', 'module.exports = {};'), /anchor missing/);
  assert.throws(() => applyTestDeltas('Test/run-tests.js', "'use strict';"), /anchor missing/);
  assert.throws(() => applyTestDeltas('Test/suites/integration.js', 'x'), /anchor missing/);
  assert.throws(() => applyTestDeltas('Test/lib/harness.js', '   '), /Invalid upstream test file/);
  // 上游测试名单含 Concord 脚本：按本仓库构建产物过滤，缺本仓库脚本时抛错
  const scriptsSrc = [
    "'use strict';",
    'const SCRIPTS = [',
    "  { file: 'Script/mihomoScriptLite.js', label: 'lite', suites: ['node'] },",
    "  { file: 'Script/mihomoScript.js', suites: ['node'] },",
    "  { file: 'Script/concordScript.js', suites: ['node'] },",
    '];',
    'module.exports = { SCRIPTS };',
    '',
  ].join('\n');
  const patchedScripts = applyTestDeltas('Test/lib/scripts.js', scriptsSrc);
  const scriptsMod = { exports: {} };
  new Function('module', patchedScripts)(scriptsMod);
  assert.deepEqual(
    scriptsMod.exports.SCRIPTS.map((s) => s.file).sort(),
    ['Script/Script.js', 'Script/mihomoScript.js'],
    'scripts 名单应只保留本仓库构建的脚本',
  );
  // 上游精简版改名为 mihomoScriptLite.js：名单里换成本仓库发布的 Script/Script.js，其余元信息保留
  const liteEntry = scriptsMod.exports.SCRIPTS.find((s) => s.file === 'Script/Script.js');
  assert.equal(liteEntry.label, 'lite', '改名后应保留上游的元信息');
  assert.equal(applyTestDeltas('Test/lib/scripts.js', patchedScripts), patchedScripts, 'scripts 过滤应幂等');
  assert.throws(
    () =>
      applyTestDeltas(
        'Test/lib/scripts.js',
        scriptsSrc.replace("  { file: 'Script/mihomoScriptLite.js', label: 'lite', suites: ['node'] },\n", ''),
      ),
    /lacks Script\/mihomoScriptLite\.js/,
  );
  const readme = applyTestDeltas('Test/README.md', '# T\n');
  assert.ok(readme.includes('## 本仓库相对上游的差异'), 'README 应追加差异说明');
  assert.equal(applyTestDeltas('Test/README.md', readme), readme, 'README 追加应幂等');
  const integrationSrc = fs.readFileSync('Test/suites/integration.js', 'utf8');
  assert.ok(integrationSrc.includes('forkMixedPoolFallbackPsn'), 'integration 应叠加混合池断言');
  assert.ok(integrationSrc.includes('forkMixedPoolFallbackNs'), 'integration 应叠加 nameserver 混合池断言');
  assert.equal(
    applyTestDeltas('Test/suites/integration.js', integrationSrc),
    integrationSrc,
    'integration 差异叠加应幂等',
  );
  console.log('PASS sync-upstream test suite deltas');
}

// 上游加固：三项均幂等，且锚点被破坏时必须抛错（不再静默跳过）
{
  const isIpAnchor = [
    'function isIpAddress(server) {',
    "  return /^\\d{1,3}(\\.\\d{1,3}){3}$/.test(server) || server.includes(':');",
    '}',
  ].join('\n');
  const simplifyAnchor = [
    "    const parts = domain.split('.');",
    '',
    '    if (parts.length < 3) {',
    '      groups.set(`keep:${domain}`, [{ domain, dns, dnsKey }]);',
    '      continue;',
    '    }',
    '',
    "    const suffix = parts.slice(-2).join('.');",
  ].join('\n');
  const nodeDnsAnchor = [
    '  if (privateDNS.length > 0) {',
    '    const coveredPatterns = Object.keys(nodeDomainPolicies);',
    '    for (const domain of proxyDomains) {',
    '      if (!coveredPatterns.some((pattern) => matchDomainPattern(pattern, domain))) {',
    '        nodeDomainPolicies[domain] = privateDNS;',
    '      }',
    '    }',
    '  }',
  ].join('\n');
  const upstreamLike = [isIpAnchor, simplifyAnchor, nodeDnsAnchor].join('\n\n');
  const hardened = hardenUpstreamSource(upstreamLike);
  assert.notEqual(hardened, upstreamLike, '存在上游锚点时必须应用加固');
  // 标记是加固后独有的整条核心语句（不是裸标识符 / 正则内部片段）
  const markers = [
    'if (/^(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)$/.test(host))',
    "const twoLevelTld = /^(?:co|com|net|org|gov|edu|ac|ne|or)\\.[a-z]{2}$/.test(parts.slice(-2).join('.'));",
    'const fallbackNodeDns = hasPublicProxyDns ? [...new Set([...privateDNS, ...proxyServerDNS])] : privateDNS;',
  ];
  for (const marker of markers) {
    assert.ok(hardened.includes(marker), '加固后应出现标记 ' + marker);
  }
  assert.ok(hardened.includes('nodeDomainPolicies[domain] = fallbackNodeDns;'), '未覆盖的节点域名应写入兜底列表');
  assert.ok(hardened.includes('effectiveProxyDnsPool'), '应计算原订阅生效的节点解析池');
  assert.ok(
    hardened.includes(
      'const nonLocalPsn = proxyServerNameservers.filter((dns) => !isLocalListenDns(stripDnsSuffix(dns), listen));',
    ),
    '应先剔除本地监听条目再回退 nameserver',
  );
  assert.ok(!hardened.includes('拉斯维加斯'), '上游已内置拉斯维加斯，不再注入旧替换');
  assert.equal(hardenUpstreamSource(hardened), hardened, '重复加固应幂等');

  // 已加固（标记命中）即跳过，即使上游锚点不存在
  const markersOnly = [
    'function isIpAddress(server) {',
    '  ' + markers[0] + ' {',
    '    return true;',
    '  }',
    '}',
    '    ' + markers[1],
    '    ' + markers[2],
  ].join('\n');
  assert.equal(hardenUpstreamSource(markersOnly), markersOnly, '已加固的源码不得重复改写');

  // 缺陷⑤：源码里出现裸标识符或同段正则文本时，不得被当成「已加固」而静默跳过
  const bareIdentifiers = [
    upstreamLike,
    'const twoLevelTld = 1;',
    'const hasPublicProxyDns = 2;',
    "const octets = '25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d';",
  ].join('\n');
  const hardenedBare = hardenUpstreamSource(bareIdentifiers);
  for (const marker of markers) {
    assert.ok(hardenedBare.includes(marker), '裸标识符不得导致加固被跳过：' + marker);
  }
  assert.throws(
    () =>
      hardenUpstreamSource(
        [
          isIpAnchor,
          simplifyAnchor,
          nodeDnsAnchor.replace('= privateDNS;', '= [];'),
          'const twoLevelTld = 1;',
          'const hasPublicProxyDns = 2;',
        ].join('\n\n'),
      ),
    /Upstream anchor missing: node DNS fallback block/,
    '裸标识符不得掩盖锚点缺失',
  );

  // 锚点缺失：逐项抛错，禁止静默跳过
  assert.throws(() => hardenUpstreamSource('const x = 1;'), /Upstream anchor missing: isIpAddress/);
  assert.throws(
    () => hardenUpstreamSource([isIpAnchor, nodeDnsAnchor].join('\n\n')),
    /Upstream anchor missing: simplifyDomainPolicy/,
  );
  assert.throws(
    () => hardenUpstreamSource([isIpAnchor, simplifyAnchor].join('\n\n')),
    /Upstream anchor missing: node DNS fallback block/,
  );
  // 上游把策略块改坏（锚点不再命中）同样抛错
  assert.throws(
    () =>
      hardenUpstreamSource([isIpAnchor, simplifyAnchor, nodeDnsAnchor.replace('= privateDNS;', '= [];')].join('\n\n')),
    /Upstream anchor missing: node DNS fallback block/,
  );
  assert.throws(() => hardenUpstreamSource(null), /Invalid upstream source/);

  // 上游 2026-12-18/19 重构后：isIpAddress 已自带严格校验（沿用上游），节点 DNS 块改名为 privateDns
  const strictIsIp = [
    'function isIpAddress(server) {',
    '  const isIpv4 = (str) => {',
    "    const octets = str.split('.');",
    '    return octets.length === 4 && octets.every((octet) => /^(?:0|[1-9]\\d{0,2})$/.test(octet) && Number(octet) <= 255);',
    '  };',
    '}',
  ].join('\n');
  const nodeDnsAnchorV2 = nodeDnsAnchor.split('privateDNS').join('privateDns');
  const upstreamV2 = [strictIsIp, simplifyAnchor, nodeDnsAnchorV2].join('\n\n');
  const hardenedV2 = hardenUpstreamSource(upstreamV2);
  assert.ok(hardenedV2.startsWith(strictIsIp), '上游严格 isIpAddress 应原样保留');
  assert.ok(!hardenedV2.includes(markers[0]), '上游已严格校验时不再注入旧加固');
  assert.ok(hardenedV2.includes(markers[1]), '新版上游仍需二级后缀加固');
  assert.ok(
    hardenedV2.includes(
      'const fallbackNodeDns = hasPublicProxyDns ? [...new Set([...privateDns, ...proxyServerDns])] : privateDns;',
    ),
    '新版上游应按新命名应用节点 DNS 兜底',
  );
  assert.ok(
    hardenedV2.includes('return isLoopbackHost(target.host) || isLocalListenTarget(target, listen);'),
    '应改用上游新的本地监听判定，并把本地回环一并视为本地地址',
  );
  assert.ok(hardenedV2.includes("toNonEmptyList(originalDnsConfig['nameserver'])"), '应改用上游新的列表归一化');
  assert.equal(hardenUpstreamSource(hardenedV2), hardenedV2, '新版上游重复加固应幂等');
  assert.throws(
    () => hardenUpstreamSource([strictIsIp, simplifyAnchor].join('\n\n')),
    /Upstream anchor missing: node DNS fallback block/,
  );
  console.log('PASS sync-upstream source hardening');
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
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
