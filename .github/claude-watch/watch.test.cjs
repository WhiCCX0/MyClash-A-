const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, compare } = require('./watch.cjs');

test('only Claude rules, including keyword, network and ASN entries', () => {
  const text =
    '{id:"claude",rules:["S:a.example", "K:claude","IP-ASN,123,@,no-resolve",]},' +
    '{id:"other",rules:["S:b.example"]}';
  assert.deepEqual(parse('homeport', text), ['IP-ASN,123,@,no-resolve', 'K:claude', 'S:a.example']);
  assert.throws(() => parse('homeport', text.replace('"K:claude"', 'someFunction()')));
});

test('ignore descriptions, preserve wildcard hosts, deduplicate rows and compare both ways', () => {
  const data =
    '| URL | Required for |\n| - | - |\n| `*.a.example`, `a.example` | `b.example` |\n| `a.example` | again |\n';
  const hosts = parse('hosts', data);
  assert.deepEqual(hosts, ['*.a.example', 'a.example']);
  assert.deepEqual(compare(hosts, [...hosts].reverse()), []);
  assert.deepEqual(compare(hosts, ['a.example', 'c.example']), ['+ c.example', '- *.a.example']);
  assert.throws(() => parse('hosts', data.replace('`a.example`', 'unknown')));
});

test('only documented inbound code blocks qualify, never outbound addresses or prose', () => {
  const ipv4 = '### IPv4\n\n```text wrap\n192.0.2.0/24\n```\n';
  const ip =
    '## Outbound IP addresses\n' +
    ipv4.replace('/24', '/23') +
    '\n## Inbound IP addresses\n' +
    ipv4 +
    '\nSee 198.51.100.0/24.\n### IPv6\n```text wrap\n2001:db8::/32\n```\n## Other\n';
  assert.deepEqual(parse('inbound', ip), ['192.0.2.0/24', '2001:db8::/32']);
  assert.throws(() => parse('inbound', ip.replace('IPv6', 'gone')));
  assert.throws(() => parse('inbound', ip.replace('/24', '/33')));
});

test('a block page is not an empty set', () => {
  for (const key of ['homeport', 'hosts', 'inbound']) assert.throws(() => parse(key, '<html>unavailable</html>'));
});
