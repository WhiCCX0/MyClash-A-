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

const header = '| URL | Required for |\n| - | - |\n';
const table = header + '| `a.example` | API |\n';
const extra = '| `new.example` | New endpoint |\n';

test('include indented hosts, fail on broken or duplicate tables instead of dropping additions', () => {
  assert.deepEqual(parse('hosts', table + '  ' + extra), ['a.example', 'new.example']);
  for (const gap of ['\n', '{/* continued */}\n', '\n' + header, '\n### Other\n' + header]) {
    assert.throws(() => parse('hosts', table + gap + extra));
  }
  assert.throws(() => parse('hosts', header));
});

const inbound = '## Inbound IP addresses\n';
const ipv4 = '### IPv4\n```text\n192.0.2.0/24\n```\n';
const ipv6 = '### IPv6\n```text\n2001:db8::/32\n```\n';

test('collect every inbound block and validate even the last one', () => {
  const more = 'Upcoming ranges:\n```text\n198.51.100.0/24\n```\n';
  const input = inbound + ipv4 + more + ipv6;
  assert.deepEqual(compare(parse('inbound', inbound + ipv4 + ipv6), parse('inbound', input.replaceAll('\n', '\r\n'))), [
    '+ 198.51.100.0/24',
  ]);
  assert.throws(() => parse('inbound', input.replace('100.0/24', '100.0/33')));
  assert.throws(() => parse('inbound', inbound + ipv4 + ipv6 + '```text\n2001:db8:1::/48\n'));
  assert.throws(() => parse('inbound', inbound + ipv4 + ipv6 + ipv4));
  assert.throws(() => parse('inbound', inbound + '### IPv4\n' + ipv4 + ipv6));
  assert.throws(() => parse('inbound', inbound + ipv4 + '198.51.100.0/24\n' + ipv6));
  assert.throws(() => parse('inbound', inbound + ipv4 + more.replaceAll('```', '~~~') + ipv6));
  assert.throws(() => parse('inbound', inbound + ipv4 + ipv6 + inbound + ipv4 + ipv6));
});

test('do not borrow missing families from outbound or nested sections', () => {
  const outgoing = ipv4.replace('192.0.2', '198.51.100') + ipv6;
  for (const heading of [
    '# Outbound IP addresses',
    '## Outbound IP addresses',
    '### Outbound IP addresses',
    'Outbound IP addresses\n---',
  ]) {
    assert.throws(() => parse('inbound', inbound + heading + '\n' + outgoing));
    assert.throws(() => parse('inbound', inbound + ipv4 + heading + '\n' + ipv6));
  }
  assert.throws(() => parse('inbound', inbound + '### Outbound IP addresses\n' + outgoing.replaceAll('### ', '#### ')));
  assert.throws(() => parse('inbound', inbound + ipv4.replace('IPv4', 'IPv4 (old)') + ipv6));
  assert.deepEqual(parse('inbound', inbound + ipv4 + ipv6 + '# Outbound IP addresses\n' + outgoing), [
    '192.0.2.0/24',
    '2001:db8::/32',
  ]);
});

test('a block page is not an empty set', () => {
  for (const key of ['homeport', 'hosts', 'inbound']) assert.throws(() => parse(key, '<html>unavailable</html>'));
});
