# 定制脚本测试

检查本仓库发布的两份脚本：`Script/Script.js`（精简版，来自上游 `mihomoScriptLite.js`）与 `Script/mihomoScript.js`（全量版）。
本目录全部由本仓库维护，不从上游同步；上游自己的测试由同步工作流的 `upstream-tests` 任务在上游原版代码上原样运行。

## 运行

```bash
node Test/run-tests.js            # 全部
node Test/run-tests.js --node     # 定制预期 + 与上游原版对比（只需 Node.js）
node Test/run-tests.js --es2020   # ES2020 语法与内置 API 静态扫描
node Test/run-tests.js --quickjs  # 用真实 QuickJS 引擎加载并运行
```

后两项需要先 `npm ci --prefix Test`；没装依赖时自动跳过。

## 内容

- `fork/assertions.js`：本仓库定制自身的预期，如节点 DNS 公共兜底、地区组没有生成时的节点识别。
- `fork/compare.js`：定制版与上游原版对比。用固定种子随机生成订阅与开关组合，除明确列出的定制外，两边输出必须相同；
  每个节点实际使用的 DNS 单独核对。末尾的自检会故意改坏定制，确认对比能发现。
- `lib/loader.js`：加载脚本；上游原版由生成脚本去掉附加内容得到（`tools/fork-addons.cjs`）。
- `lib/fixtures.js`、`lib/harness.js`：测试订阅与断言工具，2026-12-22 取自上游，之后由本仓库维护。

对比失败时会打印轮次、开关与订阅，可据此重现；大改之后可以用 `COMPARE_ROUNDS=15000` 加大份数再跑一次。
新增一项会改变输出的定制时，在 `fork/compare.js` 的允许清单里登记。
