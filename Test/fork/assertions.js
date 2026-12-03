'use strict';

/**
 * 本仓库独有的测试断言。
 *
 * 不随上游 Test/ 同步（见 tools/sync-upstream.cjs 的 testFiles 列表），
 * 只在本仓库的脚本注入/加固需要额外守护时新增用例：
 * - 固定 DNS 列表与 fake-ip-filter 头部顺序
 * - 拉斯维加斯节点归入美国组（精简版与全量版一致）
 * - isIpAddress 严格校验（拒绝越界 IPv4、接受方括号 IPv6）
 */

const fx = require('../lib/fixtures');

function runForkChecks(h, api) {
  h.section('本仓库守护项');
  h.test('固定 default-nameserver / proxy-server-nameserver 与 fake-ip-filter 头部顺序', () => {
    const out = api.main(fx.typicalSubscription());
    h.assertDeep(out.dns['default-nameserver'], api.defaultDNS);
    h.assertDeep(out.dns['proxy-server-nameserver'], api.proxyServerDNS);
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
}

module.exports = { runForkChecks };
