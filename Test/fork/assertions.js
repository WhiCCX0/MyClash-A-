'use strict';

/**
 * 本仓库独有的测试断言。
 *
 * 不随上游 Test/ 同步（见 tools/sync-upstream.cjs 的 testFiles 列表），
 * 只在本仓库的脚本注入/加固需要额外守护时新增用例：
 * - 固定 DNS 列表与 fake-ip-filter 头部顺序
 * - 拉斯维加斯节点归入美国组（精简版与全量版一致）
 * - isIpAddress 严格校验（拒绝越界 IPv4、接受方括号 IPv6）
 * - 混合私有 + 公共 DNS 池：未被 policy 覆盖的节点域名保留 proxyServerDns 公共兜底
 *
 * 占位域名一律用 example.com / example.net，不写入任何真实机场域名或私有 DoH 凭据。
 */

const fx = require('../lib/fixtures');
const { withOptions } = require('../lib/options');

/** 私有 DoH（host 不含任何公共 DNS 关键字）；公共 DNS 用名单内的 223.5.5.5 */
const PRIVATE_DOH = 'https://pvt.example.com/dns-query';
const PUBLIC_DNS = '223.5.5.5';

const proxyNode = (name, server) => ({
  name,
  type: 'ss',
  server,
  port: 443,
  cipher: 'aes-256-gcm',
  password: 'x',
});

/** 两个同后缀的 example.com 节点：补齐后策略会压缩成 .example.com */
const exampleComNodes = () => [
  proxyNode('🇭🇰 香港 01', 'node1.example.com'),
  proxyNode('🇯🇵 日本 01', 'node2.example.com'),
];

const expectedFallback = (api) => [PRIVATE_DOH, ...api.proxyServerDns];

function runForkChecks(h, api) {
  h.section('本仓库守护项');
  h.test('固定 default-nameserver / proxy-server-nameserver 与 fake-ip-filter 头部顺序', () => {
    const out = api.main(fx.typicalSubscription());
    h.assertDeep(out.dns['default-nameserver'], api.defaultDns);
    h.assertDeep(out.dns['proxy-server-nameserver'], api.proxyServerDns);
    const f = out.dns['fake-ip-filter'];
    h.assertEqual(f[0], 'rule-set:private');
    h.assertEqual(f[1], 'rule-set:fakeip_filter');
  });
  h.test('拉斯维加斯节点归入美国组', () => {
    const cfg = fx.typicalSubscription();
    cfg.proxies.push({
      name: '🇺🇸 拉斯维加斯 02',
      type: 'ss',
      server: 'vegas.example.net',
      port: 443,
      cipher: 'aes-128-gcm',
      password: 'x',
    });
    const out = api.main(cfg);
    const usGroup = out['proxy-groups'].find((g) => g.name === '美国');
    h.assert(usGroup, '应生成美国组');
    h.assert(
      usGroup.proxies.some((name) => name.includes('拉斯维加斯')),
      '拉斯维加斯节点应进入美国组而不是其他节点',
    );
  });
  h.test('isIpAddress 严格校验 0-255 与方括号 IPv6', () => {
    h.assert(api.isIpAddress('10.0.0.1'));
    h.assert(api.isIpAddress('255.255.255.255'));
    h.assert(api.isIpAddress('[2001:db8::1]'));
    h.assert(api.isIpAddress('::1'));
    h.assert(!api.isIpAddress('999.999.999.999'));
    h.assert(!api.isIpAddress('10.0.0.256'));
    h.assert(!api.isIpAddress('10.0.0'));
    h.assert(!api.isIpAddress('hk1.example.com'));
  });

  h.section('本仓库守护项 · 混合私有 + 公共 DNS 兜底');
  h.test('混合池：未被 policy 覆盖的节点域名同时含私有 DoH 与 proxyServerDns', () => {
    // psn 混配「限定作用域私有 DoH + 公共 DNS」，policy 只限定 +.pvt.example.com，实际节点全是 *.example.com
    const cfg = {
      dns: {
        'proxy-server-nameserver': [PRIVATE_DOH, PUBLIC_DNS],
        'proxy-server-nameserver-policy': { '+.pvt.example.com': PRIVATE_DOH },
      },
      proxies: exampleComNodes(),
    };
    const policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['.example.com'], expectedFallback(api), '混合池下未覆盖的节点域名应补齐公共兜底');
    for (const dns of api.proxyServerDns) {
      h.assert(policy['.example.com'].includes(dns), '兜底应包含 proxyServerDns 条目 ' + dns);
    }
  });
  h.test('合并订阅：已显式覆盖的节点域名保持原策略，未覆盖的补齐兜底', () => {
    const cfg = {
      dns: {
        'proxy-server-nameserver': [PRIVATE_DOH, PUBLIC_DNS],
        'proxy-server-nameserver-policy': { '+.sub1.example.net': PRIVATE_DOH },
      },
      proxies: [proxyNode('🇭🇰 香港 01', 'node.sub1.example.net'), proxyNode('🇯🇵 日本 01', 'node.sub2.example.com')],
    };
    const policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['+.sub1.example.net'], PRIVATE_DOH, '已显式覆盖的条目应保持原策略');
    h.assertDeep(policy['node.sub2.example.com'], expectedFallback(api), '未覆盖的节点域名应补齐公共兜底');
  });
  h.test('显式命中节点的私有策略保持纯私有 DNS，同域未命中节点补齐兜底', () => {
    const cfg = {
      dns: {
        'proxy-server-nameserver': [PRIVATE_DOH, PUBLIC_DNS],
        'proxy-server-nameserver-policy': { '+.pvt.example.com': PRIVATE_DOH },
      },
      proxies: [proxyNode('🇭🇰 香港 01', 'node.pvt.example.com'), proxyNode('🇯🇵 日本 01', 'node.example.com')],
    };
    const policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['+.pvt.example.com'], PRIVATE_DOH, '显式命中的条目不得掺入公共 DNS');
    h.assertDeep(policy['node.example.com'], expectedFallback(api), '未命中的同域节点应补齐公共兜底');
  });
  h.test('proxy-server-nameserver 为空但 nameserver 混配时同样补齐兜底', () => {
    const cfg = {
      dns: { nameserver: [PRIVATE_DOH, PUBLIC_DNS] },
      proxies: exampleComNodes(),
    };
    const policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['.example.com'], expectedFallback(api), 'nameserver 混配时同样应补齐公共兜底');
  });
  h.test('纯私有 DNS 与「本地监听 + 私有 DNS」保持纯 privateDNS', () => {
    // 纯私有：池内没有任何公共 DNS
    let cfg = {
      dns: { 'proxy-server-nameserver': [PRIVATE_DOH] },
      proxies: exampleComNodes(),
    };
    let policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['.example.com'], [PRIVATE_DOH], '纯私有 DNS 不应掺入公共兜底');
    h.assert(!JSON.stringify(policy).includes('114.114.114.114'), '纯私有 DNS 不应出现 proxyServerDns 条目');

    // 本地监听 + 私有 DNS：本地监听地址不算公共 DNS
    cfg = {
      dns: {
        listen: '127.0.0.1:7874',
        'proxy-server-nameserver': ['udp://127.0.0.1:7874', PRIVATE_DOH],
      },
      proxies: exampleComNodes(),
    };
    policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['.example.com'], [PRIVATE_DOH], '本地监听 + 私有 DNS 不应掺入公共兜底');
    h.assert(!JSON.stringify(policy).includes('114.114.114.114'), '本地监听场景不应出现 proxyServerDns 条目');
  });
  h.test('仅本地监听 psn：先剔除本地监听再退看 nameserver 判定是否补公共兜底', () => {
    const localListenOnly = {
      listen: '127.0.0.1:7874',
      'proxy-server-nameserver': ['udp://127.0.0.1:7874'],
    };

    // psn 只由本地监听条目构成 → 真实解析链是 listen → nameserver；nameserver 混配 → 补公共兜底
    let cfg = {
      dns: { ...localListenOnly, nameserver: [PRIVATE_DOH, PUBLIC_DNS] },
      proxies: exampleComNodes(),
    };
    let policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['.example.com'], expectedFallback(api), '仅本地监听 psn + 混合 nameserver 应补齐公共兜底');

    // hosts 把其中一个节点改写为 IP：该节点不再进 policy，未被改写的节点仍补兜底
    cfg = {
      dns: { ...localListenOnly, nameserver: [PRIVATE_DOH, PUBLIC_DNS] },
      hosts: { 'node1.example.com': '10.0.0.1' },
      proxies: exampleComNodes(),
    };
    policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(
      policy,
      { 'node2.example.com': expectedFallback(api) },
      '被 hosts 改写为 IP 的节点不进 policy，其余节点应补齐公共兜底',
    );

    // 纯私有 nameserver → 保持纯 privateDNS
    cfg = {
      dns: { ...localListenOnly, nameserver: [PRIVATE_DOH] },
      proxies: exampleComNodes(),
    };
    policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['.example.com'], [PRIVATE_DOH], '仅本地监听 psn + 纯私有 nameserver 不应掺入公共兜底');

    // psn 为「本地监听 + 私有」→ nonLocalPsn 非空，不退看 nameserver（上游既有单测口径）
    cfg = {
      dns: {
        listen: '127.0.0.1:7874',
        'proxy-server-nameserver': ['udp://127.0.0.1:7874', PRIVATE_DOH],
        nameserver: [PUBLIC_DNS, '8.8.8.8'],
      },
      proxies: exampleComNodes(),
    };
    policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['.example.com'], [PRIVATE_DOH], 'psn 含非本地监听条目时不应退看 nameserver');
  });
  h.test('本地回环（无 listen）不算公共 DNS：纯私有保持纯净，混合池仍补公共兜底', () => {
    const loopback = 'udp://127.0.0.1:5353';
    // 回环条目本身由上游剔除，这里只看本仓库补的兜底
    const policyOf = (dns) =>
      api
        .main({ dns, proxies: exampleComNodes() })
        .dns['proxy-server-nameserver-policy']['.example.com'].filter((item) => item !== loopback);

    h.assertDeep(policyOf({ nameserver: [loopback, PRIVATE_DOH] }), [PRIVATE_DOH], '回环 + 纯私有不应掺入公共兜底');
    h.assertDeep(
      policyOf({ nameserver: [loopback, PRIVATE_DOH, PUBLIC_DNS] }),
      expectedFallback(api),
      '回环 + 私有 + 公共仍应补齐公共兜底',
    );
    h.assertDeep(
      policyOf({ 'proxy-server-nameserver': [loopback], nameserver: [PRIVATE_DOH, PUBLIC_DNS] }),
      expectedFallback(api),
      '仅回环 psn 应退看 nameserver 并补齐公共兜底',
    );
  });
  h.test('回环的各种写法都不算公共 DNS', () => {
    for (const loopback of [
      'localhost:53',
      '127.0.0.53',
      'udp://[::1]:5353',
      'udp://[0:0:0:0:0:0:0:1]:53',
      'udp://[::ffff:127.0.0.1]:5353',
      'udp://[::ffff:7f00:1]:5353',
    ]) {
      const cfg = { dns: { nameserver: [loopback, PRIVATE_DOH] }, proxies: exampleComNodes() };
      const resolvers = api.main(cfg).dns['proxy-server-nameserver-policy']['.example.com'];
      h.assertDeep(
        resolvers.filter((item) => item !== loopback),
        [PRIVATE_DOH],
        loopback + ' 不应触发公共兜底',
      );
    }
  });
  h.test('订阅单独指定过的节点与未指定的同后缀节点：指定的保持原样，未指定的补齐兜底', () => {
    const cfg = {
      dns: {
        nameserver: [PRIVATE_DOH, PUBLIC_DNS],
        'proxy-server-nameserver-policy': { 'node1.example.com': [PRIVATE_DOH] },
      },
      proxies: exampleComNodes(),
    };
    const policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['node1.example.com'], [PRIVATE_DOH], '订阅指定的节点不得掺入公共 DNS');
    h.assertDeep(
      policy['node2.example.com'] || policy['.example.com'],
      expectedFallback(api),
      '未指定的节点应补齐公共兜底',
    );
  });
  h.test('同后缀节点全部由订阅指定时，保持上游合并后的写法，不添加多余条目', () => {
    const cfg = {
      dns: {
        nameserver: [PRIVATE_DOH, PUBLIC_DNS],
        'proxy-server-nameserver-policy': {
          'node1.example.com': [PRIVATE_DOH],
          'node2.example.com': [PRIVATE_DOH],
        },
      },
      proxies: exampleComNodes(),
    };
    h.assertDeep(api.main(cfg).dns['proxy-server-nameserver-policy'], { '.example.com': [PRIVATE_DOH] });
  });
  h.test('订阅条目指向本地监听而被上游丢弃时，该节点按未指定处理并补齐兜底', () => {
    const cfg = {
      dns: {
        listen: '0.0.0.0:7874',
        nameserver: [PRIVATE_DOH, PUBLIC_DNS],
        'proxy-server-nameserver-policy': { 'node1.example.com': ['udp://127.0.0.1:7874', PRIVATE_DOH] },
      },
      proxies: [proxyNode('🇭🇰 香港 01', 'node1.example.com')],
    };
    const policy = api.main(cfg).dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['node1.example.com'], expectedFallback(api));
  });

  h.section('本仓库守护项 · 节点地区');
  h.test('地区组生成与否，Claude 与 HY2 选中的节点都一致', () => {
    const cfg = () => {
      const names = [
        '🇹🇼 台湾 01',
        '台\u200B湾 02',
        '台北 03',
        '🇺🇸 US 01',
        '拉斯维加斯 02',
        '狮城 01',
        '首\u200B尔 01',
        '🇭🇰 香港 01',
      ];
      return {
        dns: {},
        proxies: names.map((name, i) => ({ ...proxyNode(name, `node${i}.example.net`), type: 'hysteria2' })),
      };
    };
    const picked = (options) =>
      withOptions(api, options, () => {
        const groups = api.main(cfg())['proxy-groups'];
        const nodesOf = (name) => groups.find((g) => g.name === name).proxies.filter((n) => / 0\d$/.test(n));
        return ['Claude固定出口', 'HY2优选', 'HY2美国'].map(nodesOf);
      });
    const minimalMode = Object.keys(api.ruleOptionsEnable).find((name) => name.startsWith('极简'));
    const normal = picked({});
    h.assertDeep(
      normal.map((nodes) => nodes.length),
      [3, 7, 2],
    );
    h.assertDeep(picked({ [minimalMode]: true }), normal, '极简模式不生成地区组时应选中同样的节点');
    h.assertDeep(picked({ 台湾: false, 美国: false, 新加坡: false }), normal, '关闭地区组时应选中同样的节点');
  });
}

module.exports = { runForkChecks };
