'use strict';

/**
 * 节点地区判断：Claude固定出口 与 HY2 组共用。
 *
 * 美国 / 新加坡 / 台湾优先采用上游已生成的地区策略组成员，口径与用户看到的分组一致；
 * 该组没有生成时（如极简模式、关闭了该地区开关）改用下面的名称规则，规则取自上游 2026-12-22 的地区定义。
 * 韩国始终按名称判断：上游默认不生成韩国组，且本仓库的关键词更全。
 *
 * 只读上游生成的策略组，不引用上游任何内部函数或变量。
 * 本函数会被序列化进生成脚本，必须自包含，且不得超出 ES2020。
 */
function createRegionMatcher(groups) {
  const nameRules = {
    美国: /🇺🇸|美国|纽约|洛杉矶|旧金山|芝加哥|休斯顿|迈阿密|西雅图|波士顿|华盛顿|拉斯维加斯|圣何塞|(?<![A-Za-z])USA?(?![A-Za-z])|america|united\s*states/i,
    新加坡: /🇸🇬|新加坡|狮城|(?<![A-Za-z])SGP?(?![A-Za-z])|singapore/i,
    台湾: /🇹🇼|台湾|台北|高雄|(?<![A-Za-z])TWN?(?![A-Za-z])|taiwan/i,
    韩国: /🇰🇷|韩国|韓國|南韩|南韓|한국|首尔|首爾|釜山|仁川|(?<![A-Za-z])(?:KR|KOR|KOREA|SEOUL|BUSAN|INCHEON)(?![A-Za-z])/i,
  };
  // 节点名里可能夹带零宽 / 不可见字符，匹配前剥离
  const invisibleChars = /[\u00AD\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u115F\u1160\u3164\uFFA0]/g;

  const members = new Map();
  for (const region of ['美国', '新加坡', '台湾']) {
    const group = groups.find((item) => item && item.name === region && Array.isArray(item.proxies));
    if (group) members.set(region, new Set(group.proxies));
  }
  return (nodeName, region) =>
    members.has(region)
      ? members.get(region).has(nodeName)
      : nameRules[region].test(nodeName.replace(invisibleChars, ''));
}

module.exports = { createRegionMatcher };
