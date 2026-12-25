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
    entries = networkHosts(text);
  } else {
    entries = inboundNetworks(text);
  }
  return [...new Set(entries)].sort();
}

function networkHosts(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const headers = lines.flatMap((line, i) => (/^\|\s*URL\s*\|\s*Required for\s*\|$/.test(line) ? [i] : []));
  const [start] = headers;
  if (headers.length !== 1 || !/^\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|$/.test(lines[start + 1])) {
    throw Error('Expected one network requirements table');
  }
  const hosts = [];
  let ended = false;
  for (const line of lines.slice(start + 2)) {
    if (/^#+\s/.test(line)) break;
    if (!line.startsWith('|')) {
      ended = true;
      continue;
    }
    if (ended || !/^\|[^|]+\|.*\|$/.test(line)) throw Error('Interrupted network requirements table');
    for (const host of line.split('|')[1].split(',')) {
      const match = host.trim().match(/^`([*a-z0-9.-]+\.[a-z]+)`$/i);
      if (!match) throw Error('Unknown host format');
      hosts.push(match[1].toLowerCase());
    }
  }
  if (!hosts.length) throw Error('Empty network requirements table');
  return hosts;
}

function inboundNetworks(text) {
  const sections = text.split(/^[ \t]*##[ \t]+Inbound IP addresses[ \t]*\r?$/m);
  if (sections.length !== 2) throw Error('Expected one inbound section');
  const section = sections[1].split(/^[ \t]*#{1,2}[ \t]+/m)[0];
  const networks = [];
  const families = new Set();
  let family;
  let blockStart;
  for (const raw of section.split(/\r?\n/)) {
    const line = raw.trim();
    if (blockStart !== undefined) {
      if (line === '```') {
        if (networks.length === blockStart) throw Error('Empty IPv' + family + ' block');
        blockStart = undefined;
      } else if (line) {
        for (const cidr of line.split(/\s+/)) {
          const match = cidr.match(/^([0-9a-f.:]+)\/(\d{1,3})$/i);
          if (!match || net.isIP(match[1]) !== family || Number(match[2]) > (family === 4 ? 32 : 128)) {
            throw Error('Invalid IPv' + family + ' prefix');
          }
          networks.push(cidr);
          families.add(family);
        }
      }
      continue;
    }
    if (line.startsWith('#') || /^(?:=+|-+)$/.test(line)) {
      const heading = line.match(/^###\s+IPv([46])$/);
      if (!heading || (family && !families.has(family)) || families.has(Number(heading[1]))) {
        throw Error('Unexpected inbound heading');
      }
      family = Number(heading[1]);
    } else if (line.startsWith('```')) {
      if (!family || !/^```[^`]*$/.test(line)) throw Error('Unexpected inbound fence');
      blockStart = networks.length;
    } else if (line.startsWith('~~~') || /^[0-9a-f.:]+\/\d+\b/i.test(line)) {
      throw Error('Unexpected inbound address format');
    }
  }
  if (blockStart !== undefined || families.size !== 2) throw Error('Incomplete inbound address blocks');
  return networks;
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
    if (!process.exitCode) {
      // Snapshot generation uses the existing locked formatter. Scheduled comparisons stay dependency-free.
      const prettier = require('../../Test/node_modules/prettier');
      const filepath = require.resolve('./baseline.json');
      const config = await prettier.resolveConfig(filepath);
      process.stdout.write(await prettier.format(JSON.stringify(current), { ...config, filepath }));
    }
    return;
  }
  const report = lines.join('\n') + '\n';
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}

if (require.main === module) main();
module.exports = { parse, compare };
