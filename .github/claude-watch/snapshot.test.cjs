const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const prettier = require('../../Test/node_modules/prettier');

test('offline snapshot is valid JSON formatted like the reviewed baseline', async () => {
  const documents = [
    '{id:"claude",rules:["S:a.example"]}',
    '| URL | Required for |\n| - | - |\n| `a.example` | API |\n',
    '## Inbound IP addresses\n### IPv4\n```text\n192.0.2.0/24\n```\n### IPv6\n```text\n2001:db8::/32\n```\n',
  ];
  const snapshot = execFileSync(
    process.execPath,
    [
      '-e',
      `const pages=${JSON.stringify(documents)};
    global.fetch=async()=>new Response(pages.shift());
    require('node:module').runMain();`,
      '--',
      require.resolve('./watch.cjs'),
      '--snapshot',
    ],
    { encoding: 'utf8' },
  );
  assert.deepEqual(JSON.parse(snapshot), {
    homeport: ['S:a.example'],
    hosts: ['a.example'],
    inbound: ['192.0.2.0/24', '2001:db8::/32'],
  });
  const filepath = require.resolve('./baseline.json');
  assert.ok(await prettier.check(snapshot, { ...(await prettier.resolveConfig(filepath)), filepath }));
});
