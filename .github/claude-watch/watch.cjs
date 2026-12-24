// Read public documentation as data. Only a reviewed snapshot changes the baseline.
const fs = require('node:fs');
const net = require('node:net');

const sources = {
  homeport: 'https://raw.githubusercontent.com/0xkaka/homeport/main/index.html',
  hosts: 'https://code.claude.com/docs/en/network-config.md',
  inbound: 'https://platform.claude.com/docs/en/api/ip-addresses.md',
};

function parse(name, text) {
  let entries;
  if (name === 'homeport') {
    const group = text.match(/\{\s*id:\s*"claude"[^{}]*?rules:\s*\[([^\]]+)\]/)?.[1];
    if (!group) throw Error('Claude rules not found');
    // Homeport uses a JS literal with a trailing comma. Never execute downloaded JS.
    entries = JSON.parse('[' + group.replace(/,\s*$/, '') + ']');
    if (!entries.every((e) => typeof e === 'string' && /^[a-z0-9:.,/@_-]+$/i.test(e))) throw Error('Unknown rule');
    if (!entries.some((e) => e.startsWith('S:'))) throw Error('Missing domain rules');
  } else if (name === 'hosts') {
    const table = text.match(/^\| URL \| Required for \|\r?\n\|[- :|]+\|\r?\n((?:\|[^\n]+(?:\n|$))+)/m)?.[1];
    if (!table) throw Error('Network requirements table not found');
    entries = table
      .trim()
      .split(/\r?\n/)
      .flatMap((row) =>
        row
          .split('|')[1]
          .split(',')
          .map((host) => {
            const match = host.trim().match(/^`([*a-z0-9.-]+\.[a-z]+)`$/i);
            if (!match) throw Error('Unknown host format');
            return match[1].toLowerCase();
          }),
      );
  } else {
    const section = text.split(/^## Inbound IP addresses\s*$/m)[1]?.split(/^## /m)[0];
    if (!section) throw Error('Inbound section not found');
    entries = [4, 6].flatMap((family) => {
      const part = section.split('### IPv' + family)[1]?.split('### ')[0];
      const block = part?.match(/^```[^\n]*\n([^`]+)^```/m)?.[1];
      if (!block?.trim()) throw Error('Missing IPv' + family + ' block');
      return block
        .trim()
        .split(/\s+/)
        .map((cidr) => {
          const match = cidr.match(/^([0-9a-f.:]+)\/(\d{1,3})$/i);
          if (!match || net.isIP(match[1]) !== family || Number(match[2]) > (family === 4 ? 32 : 128)) {
            throw Error('Invalid IPv' + family + ' prefix');
          }
          return cidr;
        });
    });
  }
  return [...new Set(entries)].sort();
}

function compare(before, after) {
  return [
    ...after.filter((v) => !before.includes(v)).map((v) => '+ ' + v),
    ...before.filter((v) => !after.includes(v)).map((v) => '- ' + v),
  ];
}

async function main() {
  const snapshot = process.argv.includes('--snapshot');
  const baseline = snapshot ? null : require('./baseline.json');
  const current = {};
  const lines = ['# Claude 访问清单变化', '', '与仓库人工复核的基线比较。仅供审核，不自动改分流。'];
  for (const [name, url] of Object.entries(sources)) {
    lines.push('', '## [' + name + '](' + url + ')', '');
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw Error('HTTP ' + res.status);
      if (res.headers.get('content-type')?.includes('text/html') && name !== 'homeport') {
        throw Error('Expected Markdown, received HTML');
      }
      current[name] = parse(name, await res.text());
      if (snapshot) continue;
      const changes = compare(baseline[name], current[name]);
      lines.push('当前 ' + current[name].length + ' 条。');
      if (changes.length) {
        lines.push('', '```diff', ...changes, '```');
        console.log('::warning::' + name + ' 清单变化，请查看运行摘要');
        process.exitCode ||= 1;
      } else lines.push('无变化。');
    } catch (err) {
      lines.push('读取或解析失败，未作比较。');
      const detail = err instanceof SyntaxError ? 'Invalid list syntax' : err.message;
      console.error('::error::' + name + ' ' + detail.replace(/[\r\n%]/g, ' '));
      process.exitCode = 2;
    }
  }
  if (snapshot) {
    if (!process.exitCode) console.log(JSON.stringify(current, null, 2));
    return;
  }
  const report = lines.join('\n') + '\n';
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}

if (require.main === module) main();
module.exports = { parse, compare };
