'use strict';

const BLOCK = /^ {2}\/\/ BEGIN (MyClash-A- .+) \(generated\)\n(?:.*\n)*? {2}\/\/ END \1\n/gm;
const FIRST_ADDON = '\n// Node DNS fallback add-on (generated)\n';

/**
 * 去掉生成脚本里本仓库附加的全部内容，还原出上游脚本。
 * 同步时用它确认「只附加、不改写上游源码」，测试时用它得到对比用的原版。
 */
function stripForkAddons(source) {
  const end = source.indexOf(FIRST_ADDON);
  if (end < 0) throw Error('Fork add-on section missing');
  const body = source.slice(0, end);
  const blocks = body.match(BLOCK) || [];
  if (blocks.length !== 3) throw Error('Expected 3 fork call blocks, found ' + blocks.length);
  return body.replace(BLOCK, '');
}

module.exports = { stripForkAddons };
