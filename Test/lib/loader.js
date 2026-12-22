'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { stripForkAddons } = require('../../tools/fork-addons.cjs');

const ROOT = path.resolve(__dirname, '..', '..');

/** 在沙箱里执行覆写脚本，只取公开入口 main 与 Bettbox 用的开关对象，不依赖脚本内部的其他名字 */
function evaluate(code, filename) {
  const sandbox = vm.createContext({ console, URL, URLSearchParams });
  return vm.runInContext(code + '\n;({ main, ruleOptionsEnable });', sandbox, { filename });
}

/**
 * 加载生成脚本，返回定制版与去掉本仓库附加内容后的上游原版。
 *
 * @param {string} scriptPath 相对仓库根目录的脚本路径
 * @param {(code: string) => string} [transform] 执行定制版前对源码做变换（用于故意改坏定制，验证测试能发现）
 */
function loadScript(scriptPath, transform = (code) => code) {
  const code = fs.readFileSync(path.join(ROOT, scriptPath), 'utf8');
  return {
    custom: evaluate(transform(code), scriptPath),
    upstream: evaluate(stripForkAddons(code), scriptPath + '（上游原版）'),
  };
}

module.exports = { loadScript };
