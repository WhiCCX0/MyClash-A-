'use strict';

/**
 * 为 createHostFinder 的通配 hosts 模式建立「段数 + 末个 * 之后固定后缀」索引，
 * 避免每个未命中精确/+. / . 的节点域名线性扫描全部通配条目（O(D × W) → 近似 O(D)）。
 *
 * 通过脚本末尾重声明同名顶层函数覆盖上游实现，不改写上游源码。
 * 本函数会被序列化进生成脚本，必须自包含，且不得超出 ES2020。
 */
function createHostFinder(hostEntries) {
  const exact = new Map();
  const plus = new Map();
  const dot = new Map();
  const wildcardIndex = new Map();

  hostEntries.forEach((entry, index) => {
    const pattern = entry[0].toLowerCase();
    if (pattern.startsWith('+.')) {
      const key = pattern.slice(2);
      if (!plus.has(key)) plus.set(key, { entry, index });
      return;
    }
    if (pattern.startsWith('.')) {
      const key = pattern.slice(1);
      if (!dot.has(key)) dot.set(key, { entry, index });
      return;
    }
    if (pattern.includes('*')) {
      const patternParts = pattern.split('.');
      const key = `${patternParts.length}:${patternParts.slice(patternParts.lastIndexOf('*') + 1).join('.')}`;
      const bucket = wildcardIndex.get(key);
      const item = { entry, parts: patternParts, index };
      if (bucket) bucket.push(item);
      else wildcardIndex.set(key, [item]);
      return;
    }
    if (!exact.has(pattern)) exact.set(pattern, { entry, index });
  });

  const firstOf = (map, keys) => {
    let found = null;
    for (const key of keys) {
      const item = map.get(key);
      if (item && (!found || item.index < found.index)) found = item;
    }
    return found?.entry;
  };

  const findWildcard = (parts, suffixes) => {
    if (wildcardIndex.size === 0) return undefined;
    const prefix = `${parts.length}:`;
    let best = null;
    const checkBucket = (bucket) => {
      if (!bucket) return;
      for (const item of bucket) {
        if (best && item.index >= best.index) break;
        if (item.parts.every((part, i) => part === '*' || part === parts[i])) {
          best = item;
          break;
        }
      }
    };
    for (const suffix of suffixes) checkBucket(wildcardIndex.get(prefix + suffix));
    checkBucket(wildcardIndex.get(prefix));
    return best?.entry;
  };

  return (domain) => {
    const exactEntry = exact.get(domain)?.entry;
    if (exactEntry) return exactEntry;

    const parts = domain.split('.');
    const suffixes = parts.map((_, i) => parts.slice(i).join('.'));
    return firstOf(plus, suffixes) ?? firstOf(dot, suffixes.slice(1)) ?? findWildcard(parts, suffixes);
  };
}

const MARKER = '// Indexed wildcard host finder add-on (generated)';
const HOST_FINDER_ANCHOR = /^function createHostFinder\(hostEntries\)\s*\{/gm;

/** 在脚本末尾附加索引版 createHostFinder，覆盖上游线性通配实现 */
function patchHostFinder(source) {
  if (typeof source !== 'string' || source.includes(MARKER)) {
    throw Error('Indexed host finder requires an unpatched MyClash source');
  }
  if ((source.match(HOST_FINDER_ANCHOR) || []).length !== 1) {
    throw Error('Expected single createHostFinder(hostEntries) declaration');
  }
  return source + '\n' + MARKER + '\n' + createHostFinder.toString() + '\n';
}

module.exports = { createHostFinder, patchHostFinder, MARKER };
