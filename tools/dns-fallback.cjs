'use strict';

/**
 * 节点域名的公共 DNS 兜底。
 *
 * 场景：原订阅的节点解析池（proxy-server-nameserver，为空时退看 nameserver）混配「限定作用域的私有 DoH + 公共 DNS」。
 * 上游只把私有 DNS 写进 proxy-server-nameserver-policy，而命中 policy 的域名不会再回退到
 * proxy-server-nameserver，私有 DoH 不解析的节点就会全部失败；这里为这些节点补上公共 DNS。
 *
 * 只读订阅原始配置与上游生成结果，不引用上游任何内部函数或变量。
 * 本函数会被序列化进生成脚本，必须自包含，且不得超出 ES2020。
 */
function addNodeDnsFallback(config, newConfig) {
  const dns = newConfig && newConfig.dns;
  const publicFallback = dns && dns['proxy-server-nameserver'];
  if (!Array.isArray(publicFallback) || publicFallback.length === 0 || !Array.isArray(newConfig.proxies)) {
    throw Error('Node DNS fallback requires generated proxies and proxy-server-nameserver');
  }
  const policy = dns['proxy-server-nameserver-policy'];
  // 上游没有为节点域名写任何 policy 时，解析直接走 proxy-server-nameserver，无需兜底。
  if (!policy) return;

  // DNS 条目统一成不带「#策略组」后缀的小写形式再比较
  const toBareList = (raw) =>
    (Array.isArray(raw) ? raw : [raw])
      .map((item) => (item === undefined || item === null ? '' : String(item)).split('#')[0].trim().toLowerCase())
      .filter((item) => item !== '');
  const isSameList = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);
  const parseEndpoint = (address) => {
    const authority = address.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?].*$/, '');
    const [, v6, v6Port, host, port] = /^(?:\[([^\]]*)\](?::(\d+))?|([^:]*)(?::(\d+))?)$/.exec(authority) || [];
    if (v6 !== undefined) return { host: v6, port: v6Port || '' };
    return host === undefined ? { host: authority, port: '' } : { host, port: port || '' };
  };
  // localhost、127.0.0.0/8、::1，以及 IPv4 映射写法 ::ffff:127.x.x.x / ::ffff:7fxx:xxxx
  const isLoopback = (rawHost) => {
    const host = rawHost.replace(/%.*$/, '');
    const mapped = host.replace(/^(?:0*:)*:?ffff:/, '');
    return (
      host === 'localhost' ||
      /^(?:0*:)+0*1$/.test(host) ||
      /^127(?:\.\d{1,3}){3}$/.test(mapped) ||
      (mapped !== host && /^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(mapped))
    );
  };

  const source = config.dns || {};
  const listen = parseEndpoint(toBareList(source.listen)[0] || '');
  // 指向本机的条目既不是私有 DNS，也不是公共 DNS
  const isLocal = (address) => {
    const { host, port } = parseEndpoint(address);
    return isLoopback(host) || (port !== '' && port === listen.port && host === listen.host);
  };
  const remoteOnly = (raw) => toBareList(raw).filter((address) => !isLocal(address));
  const nodeResolvers = remoteOnly(source['proxy-server-nameserver']);
  const pool = nodeResolvers.length > 0 ? nodeResolvers : remoteOnly(source.nameserver);

  const subscribed = new Map(
    Object.entries({ ...source['nameserver-policy'], ...source['proxy-server-nameserver-policy'] }).map(
      ([domain, value]) => [domain.toLowerCase(), toBareList(value)],
    ),
  );
  // 订阅自己写了、且上游原样保留的条目不动；被上游改成私有 DNS 的（如指向本地监听）仍需兜底
  const isKeptFromSubscription = (domain, bareValue) =>
    subscribed.has(domain) && isSameList(subscribed.get(domain), bareValue);

  const nodeDomains = [
    ...new Set(newConfig.proxies.filter((p) => p && typeof p.server === 'string').map((p) => p.server.toLowerCase())),
  ];
  for (const [pattern, value] of Object.entries(policy)) {
    const bareValue = toBareList(value);
    if (isKeptFromSubscription(pattern.toLowerCase(), bareValue)) continue;

    // 上游剔除了池里的非本机条目，说明原订阅混配了公共 DNS
    const privateDns = new Set(bareValue);
    if (pool.every((address) => privateDns.has(address))) continue;

    // 上游会把 DNS 相同的同后缀节点合并成「.后缀」：其中订阅单独指定过的域名改用精确条目保持原样
    const covered = pattern.startsWith('.') ? nodeDomains.filter((domain) => domain.endsWith(pattern)) : [];
    const pinned = covered.filter((domain) => isKeptFromSubscription(domain, bareValue));
    if (covered.length > 0 && pinned.length === covered.length) continue;
    for (const domain of pinned) policy[domain] = value;
    policy[pattern] = [...new Set([...(Array.isArray(value) ? value : [value]), ...publicFallback])];
  }
}

const RETURN_ANCHOR = /^ {2}return newConfig;$/gm;

/** 在上游 main() 的返回语句前接入兜底，并把函数附加到脚本末尾 */
function patchNodeDnsFallback(source) {
  if (typeof source !== 'string' || source.includes('addNodeDnsFallback')) {
    throw Error('Node DNS fallback requires an unpatched MyClash source');
  }
  if ((source.match(RETURN_ANCHOR) || []).length !== 1) throw Error('Expected single return newConfig');
  const injected = source.replace(
    RETURN_ANCHOR,
    () =>
      '  // BEGIN MyClash-A- node DNS fallback (generated)\n' +
      '  addNodeDnsFallback(config, newConfig);\n' +
      '  // END MyClash-A- node DNS fallback\n' +
      '  return newConfig;',
  );
  return injected + '\n// Node DNS fallback add-on (generated)\n' + addNodeDnsFallback.toString() + '\n';
}

module.exports = { addNodeDnsFallback, patchNodeDnsFallback };
