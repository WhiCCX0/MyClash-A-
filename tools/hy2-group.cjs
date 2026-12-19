'use strict';

/**
 * Add a manually selectable HY2 group with its own url-test child, plus a
 * US-only HY2 group whose default member is a fallback child.
 * Only proxies whose actual Mihomo protocol is hysteria2 qualify.
 *
 * This function is also serialized into generated JS, so it must remain
 * self-contained and use only the upstream MyClash runtime helpers.
 */
function addHy2Group(config) {
  if (!config || !Array.isArray(config.proxies) || !Array.isArray(config['proxy-groups'])) {
    throw Error('HY2 group requires proxy and group arrays');
  }
  if (
    typeof selectBaseOption !== 'object' ||
    !selectBaseOption ||
    typeof urlTestBaseOption !== 'object' ||
    !urlTestBaseOption ||
    typeof getMatchedNodeGroups !== 'function' ||
    typeof toMatchableName !== 'function' ||
    typeof iconBaseUrl !== 'string'
  ) {
    throw Error('HY2 group requires upstream region and strategy helpers');
  }

  const selectedRegions = new Set(['美国', '新加坡', '台湾']);
  const koreanName =
    /🇰🇷|韩国|韓國|南韩|南韓|한국|首尔|首爾|釜山|仁川|(?<![A-Za-z])(?:KR|KOR|KOREA|SEOUL|BUSAN|INCHEON)(?![A-Za-z])/i;
  const eligible = [];
  const usEligible = [];
  const seen = new Set();
  for (const proxy of config.proxies) {
    if (
      !proxy ||
      typeof proxy.name !== 'string' ||
      typeof proxy.type !== 'string' ||
      proxy.type.trim().toLowerCase() !== 'hysteria2'
    ) {
      continue;
    }
    const originalRegions = getMatchedNodeGroups(proxy.name);
    const allowed =
      originalRegions.some((region) => selectedRegions.has(region.name)) ||
      koreanName.test(toMatchableName(proxy.name));
    if (allowed && !seen.has(proxy.name)) {
      seen.add(proxy.name);
      eligible.push(proxy.name);
      if (originalRegions.some((region) => region.name === '美国')) usEligible.push(proxy.name);
    }
  }

  // An empty url-test group is invalid in Mihomo. Do not expose a broken selector.
  if (eligible.length === 0) return;

  const selectName = 'HY2优选';
  const autoName = 'HY2-自动选择';
  const groups = config['proxy-groups'];
  const defaultGroup = groups.find((group) => group && group.name === '默认代理');
  const globalGroup = groups.find((group) => group && group.name === 'GLOBAL');
  if (!defaultGroup || !Array.isArray(defaultGroup.proxies) || !globalGroup || !Array.isArray(globalGroup.proxies)) {
    throw Error('HY2 group requires existing 默认代理 and GLOBAL groups');
  }
  const usSelectName = 'HY2美国';
  const usFallbackName = 'HY2美国-故障转移';
  const usAutoName = 'HY2美国-自动选择';
  const reserved = new Set([selectName, autoName, usSelectName, usFallbackName, usAutoName]);
  if (
    groups.some((group) => group && reserved.has(group.name)) ||
    config.proxies.some((proxy) => proxy && reserved.has(proxy.name))
  ) {
    throw Error('HY2 group name collides with an existing group or node');
  }

  const manual = {
    ...selectBaseOption,
    name: selectName,
    type: 'select',
    proxies: [...eligible, autoName],
    'default-selected': autoName,
    hidden: false,
  };
  const automatic = {
    ...urlTestBaseOption,
    name: autoName,
    type: 'url-test',
    proxies: [...eligible],
    hidden: true,
  };
  const geminiIndex = groups.findIndex((group) => group && group.name === 'Gemini Web');
  const defaultIndex = groups.findIndex((group) => group && group.name === '默认代理');
  const added = [manual, automatic];
  const optIn = [selectName];

  // US-only HY2: fallback keeps the first healthy node in subscription order (stable exit IP),
  // url-test chases the lowest delay. Fallback is the default member.
  if (usEligible.length > 0) {
    const { tolerance, ...fallbackBaseOption } = urlTestBaseOption;
    added.push(
      {
        ...selectBaseOption,
        name: usSelectName,
        type: 'select',
        proxies: [usFallbackName, usAutoName, ...usEligible],
        'default-selected': usFallbackName,
        icon: iconBaseUrl + 'America.svg',
        hidden: false,
      },
      {
        ...fallbackBaseOption,
        name: usFallbackName,
        type: 'fallback',
        proxies: [...usEligible],
        hidden: true,
      },
      {
        ...urlTestBaseOption,
        name: usAutoName,
        type: 'url-test',
        proxies: [...usEligible],
        hidden: true,
      },
    );
    optIn.push(usSelectName);
  }
  groups.splice((geminiIndex >= 0 ? geminiIndex : defaultIndex) + 1, 0, ...added);

  // Make the new groups opt-in. Do not change the current 默认代理 selection.
  for (const name of optIn) {
    if (!defaultGroup.proxies.includes(name)) defaultGroup.proxies.push(name);
    if (!globalGroup.proxies.includes(name)) globalGroup.proxies.push(name);
  }
}

module.exports = { addHy2Group };
