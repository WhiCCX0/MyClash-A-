'use strict';

/**
 * 待测试/验证的脚本及差异元信息（单一来源）。
 * run-tests.js（Node 测试）、quickjs-check.js 共用，
 * 避免脚本列表在多处重复维护导致不同步。
 *
 * suites 声明每个脚本参与的测试范围：
 * - 'node'：Node 单元/集成测试。四个脚本共用同一套断言，脚本只作为参数传入；
 *   版本差异（Bettbox 图形化注册、韩国地区组等）由脚本能力与 meta 决定用例是否注册；
 * - 'quickjs'：QuickJS 引擎兼容性验证（语法解析 + 顶层执行 + 实际调用 main）。
 */
const UPSTREAM_SCRIPTS = [
  {
    file: 'Script/mihomoScriptLite.js',
    label: '精简版 mihomoScriptLite.js',
    suites: ['node', 'quickjs'],
    meta: {
      regions: ['香港', '日本', '美国', '新加坡', '台湾'],
    },
  },
  {
    file: 'Script/mihomoScript.js',
    label: '全量版 mihomoScript.js',
    suites: ['node', 'quickjs'],
    meta: {
      regions: ['香港', '日本', '美国', '新加坡', '台湾', '韩国'],
    },
  },
  {
    file: 'Script/concordScript.js',
    label: 'Concord 全量版 concordScript.js',
    suites: ['node', 'quickjs'],
    meta: {
      regions: ['香港', '日本', '美国', '新加坡', '台湾', '韩国'],
      smart: true,
      filterTailscale: true,
    },
  },
  {
    file: 'Script/concordScriptLite.js',
    label: 'Concord 精简版 concordScriptLite.js',
    suites: ['node', 'quickjs'],
    meta: {
      regions: ['香港', '日本', '美国', '新加坡', '台湾'],
      smart: true,
      filterTailscale: true,
    },
  },
];

// 本仓库只构建并发布 mihomo 套件，测试名单按本仓库实际产物过滤，并换成本仓库的发布文件名（同步工具叠加）
const FORK_SCRIPT_FILES = new Map([
  ['Script/mihomoScript.js', 'Script/mihomoScript.js'],
  ['Script/mihomoScriptLite.js', 'Script/Script.js'],
]);
const SCRIPTS = UPSTREAM_SCRIPTS.filter((s) => FORK_SCRIPT_FILES.has(s.file)).map((s) => ({
  ...s,
  file: FORK_SCRIPT_FILES.get(s.file),
}));

/** 仅参与 Node 单元/集成测试的脚本 */
const NODE_TEST_SCRIPTS = SCRIPTS.filter((s) => s.suites.includes('node'));

/** 脚本文件路径列表（供兼容性检查模块使用，覆盖全部脚本） */
const SCRIPT_FILES = SCRIPTS.map((s) => s.file);

module.exports = { SCRIPTS, NODE_TEST_SCRIPTS, SCRIPT_FILES };
