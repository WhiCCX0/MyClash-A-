'use strict';

const { loadScript } = require('./lib/loader');
const { Harness } = require('./lib/harness');
const fx = require('./lib/fixtures');
const { runES2020Checks } = require('./lib/es2020-check');
const { runQuickJSChecks } = require('./lib/quickjs-check');
const { SCRIPT_FILES } = require('./lib/scripts');
const { runForkChecks } = require('./fork/assertions');
const { runCompareChecks } = require('./fork/compare');

// 运行范围筛选：--node / --es2020 / --quickjs；不传参数则全部运行
const ARGS = new Set(process.argv.slice(2));
const runAll = !ARGS.has('--node') && !ARGS.has('--es2020') && !ARGS.has('--quickjs');

async function main() {
  const results = [];

  if (runAll || ARGS.has('--node')) {
    for (const file of SCRIPT_FILES) {
      console.log(`\n${'='.repeat(64)}\n  测试对象: ${file}\n${'='.repeat(64)}`);
      const script = loadScript(file);
      const h = new Harness(file);
      runForkChecks(h, script.custom);
      runCompareChecks(h, script, (transform) => loadScript(file, transform));
      results.push(h.summary());
    }
  }

  // ES2020 兼容性检查（语法 + 内置 API 静态扫描；mihomo 的 QuickJS 为 ES2020 级别）
  if (runAll || ARGS.has('--es2020')) {
    const h = new Harness('ES2020 兼容性检查');
    runES2020Checks({ harness: h });
    results.push(h.summary());
  }

  // QuickJS 引擎兼容性验证（真实引擎加载 + 实际调用 main，未安装依赖时自动跳过）
  if (runAll || ARGS.has('--quickjs')) {
    const h = new Harness('QuickJS 引擎验证');
    await runQuickJSChecks({ harness: h, fixtures: fx });
    results.push(h.summary());
  }

  const total = (key) => results.reduce((sum, result) => sum + result[key], 0);
  console.log(`\n${'='.repeat(64)}`);
  console.log(`  总计: 通过 ${total('passed')} 项，失败 ${total('failed')} 项`);
  process.exitCode = total('failed') > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error(`\n测试运行异常: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 1;
});
