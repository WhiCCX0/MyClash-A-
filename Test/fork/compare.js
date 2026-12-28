'use strict';

/**
 * 定制版与上游原版的逐项对比。
 *
 * 用固定种子随机生成订阅与开关组合，同时交给定制版和上游原版（由 loader 去掉附加内容得到），要求：
 * - 除下面列出的定制外，两边输出完全相同；
 * - 每个节点域名实际使用的 DNS 等于「上游结果 + 公共兜底规则」。哪些条目指向本机由下面的清单标明，
 *   不调用被测代码。
 */

const fx = require('../lib/fixtures');
const { withOptions } = require('../lib/options');

const ROUNDS = Number(process.env.COMPARE_ROUNDS) || 400;
const POLICY = 'proxy-server-nameserver-policy';
const CLAUDE_PROVIDER = 'myclash_claude_anthropic';
const FORK_GROUPS = new Set([
  'Claude固定出口',
  'Gemini Web',
  'HY2优选',
  'HY2-自动选择',
  'HY2美国',
  'HY2美国-故障转移',
  'HY2美国-自动选择',
]);
/** 这两个通用组允许引用定制组，AI 的新增选项按顺序单独核对。 */
const PARENT_GROUPS = new Set(['默认代理', 'GLOBAL']);

const PRIVATE_DNS = [
  'https://private.example.org/dns-query',
  'https://private.example.net/dns-query#代理',
  'https://private.example.org/alidns/dns-query?tag=doh.pub',
  'tls://private.example.org:853#DIRECT',
  '10.0.0.9',
  'udp://[fd00::53]:53',
];
const PUBLIC_DNS = [
  '223.5.5.5',
  '8.8.8.8#DIRECT',
  'udp://119.29.29.29:53',
  'tls://1.1.1.1:853',
  'https://doh.pub/dns-query',
  'https://dns.alidns.com/dns-query#代理',
  'HTTPS://DNS.GOOGLE/dns-query',
  'system',
];
const LOCAL_DNS = [
  '127.0.0.1',
  '127.0.0.53:53',
  'udp://127.0.0.1:7874',
  'tcp://127.0.0.1:5353#DIRECT',
  'localhost:53',
  'udp://[::1]:5353',
  'udp://[0:0:0:0:0:0:0:1]:53',
  'udp://[::ffff:127.0.0.1]:5353',
  'udp://[::ffff:7f00:1]:53',
];
const LISTENS = ['127.0.0.1:7874', '0.0.0.0:7874', '[::]:7874', ':7874', '192.168.1.2:53'];
/** 指向 LISTENS 最后一项的条目：监听正好是它时算本机，否则是普通的局域网私有 DNS */
const LAN_DNS = 'udp://192.168.1.2:53';

const NODE_NAMES = [
  '🇹🇼 台湾',
  'TW',
  '🇺🇸 美国',
  '拉斯维加斯',
  '🇸🇬 新加坡',
  '首尔',
  '🇭🇰 香港',
  '🇯🇵 日本 家宽',
  '德国 0.5x',
  '台\u200B湾 5x',
];
const NODE_TYPES = ['ss', 'vmess', 'trojan', 'hysteria2', 'hysteria2', 'Hysteria2', 'direct'];
const NODE_SERVERS = [
  'a.x.example.com',
  'b.x.example.com',
  'C.example.com',
  'a.example.net',
  'b.example.net',
  'a.foo.co.uk',
  'b.bar.co.uk',
  'c.com.cn',
  'example.org',
  '1.2.3.4',
  '2001:db8::1',
];
const POLICY_DOMAINS = [
  'a.x.example.com',
  'b.x.example.com',
  'c.example.com',
  '+.example.com',
  '*.example.net',
  'b.example.net',
  '.foo.co.uk',
  'unrelated.example.edu',
];

/** 固定种子的伪随机（mulberry32），失败时可按轮次重现 */
function createRandom(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p) => next() < p,
    pick: (items) => items[Math.floor(next() * items.length)],
    some: (items, p) => items.filter(() => next() < p),
    int: (max) => Math.floor(next() * max),
  };
}

function randomSubscription(random) {
  const dnsList = () => [
    ...random.some(PRIVATE_DNS, 0.2),
    ...random.some(PUBLIC_DNS, 0.12),
    ...random.some(LOCAL_DNS, 0.12),
    ...random.some([LAN_DNS], 0.2),
  ];
  const oneOrMany = () => (random.chance(0.3) ? dnsList()[0] : dnsList());
  const dns = {};
  if (random.chance(0.85)) dns.nameserver = dnsList();
  if (random.chance(0.6)) dns['proxy-server-nameserver'] = oneOrMany();
  if (random.chance(0.5)) dns.listen = random.pick(LISTENS);
  for (const key of ['nameserver-policy', POLICY]) {
    if (random.chance(0.35)) {
      dns[key] = Object.fromEntries(random.some(POLICY_DOMAINS, 0.3).map((domain) => [domain, oneOrMany()]));
    }
  }
  const proxies = Array.from({ length: 1 + random.int(10) }, (_, i) => ({
    name: random.pick(NODE_NAMES) + ' ' + i,
    type: random.pick(NODE_TYPES),
    server: random.pick(NODE_SERVERS),
    port: 443,
    password: 'x',
  }));
  const config = { dns, proxies };
  if (random.chance(0.3)) config.hosts = { 'a.x.example.com': random.pick(['10.0.0.1', 'b.example.net']) };
  return config;
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const toList = (raw) => (Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]);
const bare = (dns) => String(dns).split('#')[0].trim().toLowerCase();

/** 节点域名在 policy 中命中的规则：精确 > 后缀更长者；同长度时 *. 优先于 . 与 +. */
function matchedPattern(policy, domain) {
  const suffixOf = (pattern) => pattern.replace(/^[+*]?\./, '');
  return Object.keys(policy)
    .filter((raw) => {
      const pattern = raw.toLowerCase();
      if (pattern === domain) return true;
      const suffix = suffixOf(pattern);
      if (suffix === pattern) return false;
      if (pattern.startsWith('+') && domain === suffix) return true;
      if (!domain.endsWith('.' + suffix)) return false;
      return !pattern.startsWith('*') || !domain.slice(0, -suffix.length - 1).includes('.');
    })
    .sort(
      (a, b) =>
        (b.toLowerCase() === domain) - (a.toLowerCase() === domain) ||
        suffixOf(b).length - suffixOf(a).length ||
        b.startsWith('*') - a.startsWith('*'),
    )[0];
}

function assertDns(h, config, custom, upstream) {
  const { [POLICY]: customPolicy = {}, ...customRest } = custom.dns;
  const { [POLICY]: upstreamPolicy = {}, ...upstreamRest } = upstream.dns;
  const expectedPolicy = {
    ['rule-set:' + CLAUDE_PROVIDER]: ['https://dns.google/dns-query#Claude固定出口'],
    ...upstreamRest['nameserver-policy'],
  };
  h.assertDeep(Object.keys(customRest['nameserver-policy']), Object.keys(expectedPolicy), 'Claude DNS 策略应排在最前');
  h.assertDeep(customRest, { ...upstreamRest, 'nameserver-policy': expectedPolicy }, '仅增加 Claude 专用 DNS 策略');

  const source = config.dns || {};
  const listensOnLan = source.listen === '192.168.1.2:53';
  const remote = (raw) => toList(raw).filter((dns) => !LOCAL_DNS.includes(dns) && !(dns === LAN_DNS && listensOnLan));
  const resolvers = remote(source['proxy-server-nameserver']);
  const pool = resolvers.length > 0 ? resolvers : remote(source.nameserver);
  const subscribed = new Map(
    Object.entries({ ...source['nameserver-policy'], ...source[POLICY] }).map(([k, v]) => [k.toLowerCase(), toList(v)]),
  );
  const publicFallback = upstream.dns['proxy-server-nameserver'];
  const sameDns = (a, b) => a.map(bare).join() === b.map(bare).join();

  for (const { server } of upstream.proxies) {
    if (typeof server !== 'string') continue;
    const domain = server.toLowerCase();
    const pattern = matchedPattern(upstreamPolicy, domain);
    const actual = toList(customPolicy[matchedPattern(customPolicy, domain)]);
    let expected = [];
    if (pattern !== undefined) {
      expected = toList(upstreamPolicy[pattern]);
      // 订阅自己给这个节点指定、且上游照用的 DNS 不动；上游用私有 DNS 补上的，
      // 如果解析池里有非本机条目被上游剔除（说明混配了公共 DNS），就要追加公共兜底
      const isSubscribed = [pattern.toLowerCase(), domain].some(
        (name) => subscribed.has(name) && sameDns(subscribed.get(name), expected),
      );
      const kept = new Set(expected.map(bare));
      if (!isSubscribed && pool.some((dns) => !kept.has(bare(dns)))) {
        expected = [...new Set([...expected, ...publicFallback])];
      }
    }
    h.assertDeep(actual, expected, `节点 ${domain} 使用的 DNS 不符合预期`);
  }
}

function assertGroups(h, custom, upstream) {
  const kept = custom['proxy-groups']
    .filter((group) => !FORK_GROUPS.has(group.name))
    .map((group) =>
      PARENT_GROUPS.has(group.name)
        ? { ...group, proxies: group.proxies.filter((name) => !FORK_GROUPS.has(name)) }
        : group,
    );
  const hy2 = ['HY2优选', 'HY2美国'].filter((name) => custom['proxy-groups'].some((g) => g.name === name));
  const expected = upstream['proxy-groups'].map((group) =>
    group.name === 'AI' ? { ...group, proxies: [...group.proxies, ...hy2] } : group,
  );
  h.assertDeep(kept, expected, 'AI 仅追加可用的 HY2 组，其他上游策略组应原样保留');
}

function assertRules(h, custom, upstream) {
  const original = new Set(upstream.rules);
  const added = custom.rules.filter((rule) => !original.has(rule));
  const target = (rule) =>
    rule
      .replace(/,no-resolve$/, '')
      .split(',')
      .pop();
  for (const rule of added) {
    h.assert(['REJECT', 'Claude固定出口', 'Gemini Web'].includes(target(rule)), '多出了预期外的规则 ' + rule);
  }
  // 局域网直连是唯一允许提前的上游规则；其余上游规则的内容与先后顺序不变
  const lanDirect = ['RULE-SET,private,DIRECT', 'RULE-SET,private_ip,DIRECT,no-resolve'];
  const rest = (rules) => rules.filter((rule) => original.has(rule) && !lanDirect.includes(rule));
  // Fathom 的 AI 路由已被精确拦截完全覆盖，只允许删除这一条。
  const shadowed = 'DOMAIN,cdn.usefathom.com,AI';
  if (original.has(shadowed)) h.assert(custom.rules.includes('DOMAIN,cdn.usefathom.com,REJECT'), '缺少 Fathom 拦截');
  h.assertDeep(
    rest(custom.rules),
    rest([...original]).filter((rule) => rule !== shadowed),
    '上游有效规则的内容与顺序应不变',
  );
  const { [CLAUDE_PROVIDER]: provider, ...providers } = custom['rule-providers'];
  h.assert(provider, '应附加 Anthropic 规则集');
  h.assertDeep(providers, upstream['rule-providers'], '上游规则集应原样保留');
}

function assertOnlyForkChanges(h, script, config, options) {
  const run = (api) =>
    withOptions(api, options, () => {
      try {
        return { output: plain(api.main(structuredClone(config))) };
      } catch (err) {
        return { error: err.message };
      }
    });
  const custom = run(script.custom);
  const upstream = run(script.upstream);
  h.assertEqual(custom.error, upstream.error, '报错情况应与上游一致');
  if (upstream.error !== undefined) return;

  const compared = ['dns', 'proxy-groups', 'rules', 'rule-providers'];
  const others = (output) => Object.fromEntries(Object.entries(output).filter(([key]) => !compared.includes(key)));
  h.assertDeep(others(custom.output), others(upstream.output), '其他设置应与上游一致');
  assertDns(h, config, custom.output, upstream.output);
  assertGroups(h, custom.output, upstream.output);
  assertRules(h, custom.output, upstream.output);
}

/** 随机订阅与开关组合逐份对比，遇到第一处不符即抛错，并给出可重现的轮次、开关与订阅 */
function assertRandomRounds(h, script) {
  const defaults = script.upstream.ruleOptionsEnable;
  for (let round = 1; round <= ROUNDS; round++) {
    const random = createRandom(round);
    const config = randomSubscription(random);
    const flipped = random.chance(0.5) ? random.some(Object.keys(defaults), 0.1) : [];
    try {
      assertOnlyForkChanges(h, script, config, Object.fromEntries(flipped.map((name) => [name, !defaults[name]])));
    } catch (err) {
      const detail = `开关 ${flipped.join('、') || '默认'}；订阅 ${JSON.stringify(config)}`;
      throw new Error(`第 ${round} 份：${err.message}\n          ${detail}`);
    }
  }
}

/** 故意改坏定制的几种方式，对比必须全部发现；第一种就是 2026-12-22 的「本机地址误判为公共 DNS」 */
const SABOTAGES = {
  本机地址误判为公共DNS: ['isLoopback(host) ||', 'false &&'],
  公共兜底没有补上: ['addNodeDnsFallback(config, newConfig);', ''],
  订阅单独指定的节点被掺入兜底: ['subscribed.has(domain) &&', 'false &&'],
  改动了上游策略组: ['addClaudeRoute(newConfig,', "newConfig['proxy-groups'].pop();\n  addClaudeRoute(newConfig,"],
  丢失了上游规则: ['...lanDirect,', "...lanDirect.map(() => 'RULE-SET,cn,DIRECT'),"],
};

function runCompareChecks(h, script, reload) {
  h.section('定制版与上游原版对比');
  for (const [name, create] of Object.entries(fx).filter(([key]) => key.endsWith('Subscription'))) {
    h.test(name, () => assertOnlyForkChanges(h, script, create(), {}));
  }
  h.test(`${ROUNDS} 份随机订阅与开关组合`, () => assertRandomRounds(h, script));

  h.section('对比自检：故意改坏定制，必须能发现');
  for (const [name, [target, replacement]] of Object.entries(SABOTAGES)) {
    h.test(name, () => {
      const broken = reload((code) => {
        h.assertEqual(code.split(target).length, 2, `自检要改的代码应恰好出现一次：${target}`);
        return code.replace(target, () => replacement);
      });
      h.assertThrows(() => assertRandomRounds(h, broken), /^第 \d+ 份：/, '改坏后对比仍然通过');
    });
  }
}

module.exports = { runCompareChecks };
