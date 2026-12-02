# MyClash 覆写脚本测试

对 `Script/Script.js`（精简版）与 `Script/mihomoScript.js`（全量版）两个覆写脚本的自动化测试。

## 运行方式

在仓库根目录执行：

```bash
node Test/run-tests.js
# 或
npm --prefix Test test
```

推荐使用 Node.js 24。CI 固定使用 Node.js 24 和锁文件，确保测试依赖可复现。

可按需只运行某一部分（参数可组合）：

```bash
node Test/run-tests.js --node     # 仅 Node 单元+集成测试
node Test/run-tests.js --es2020   # 仅 ES2020 兼容性检查
node Test/run-tests.js --quickjs  # 仅 QuickJS 引擎验证
```

### 兼容性验证（可选依赖）

`run-tests.js` 会自动执行两项兼容性验证，分别依赖两个 npm 包，首次使用前安装：

```bash
npm ci --prefix Test
```

- **ES2020 兼容性检查**：用 `espree` 以 `ecmaVersion: 2020` 解析脚本（任何 ES2021+ 语法都会报错），并静态扫描是否使用了 ES2021+ 的内置 API。
  单独运行：`npm --prefix Test run test:es2020`（等价于 `node Test/run-tests.js --es2020`）
- **QuickJS 引擎验证**：用真实 QuickJS 引擎加载脚本并调用 `main()`。
  单独运行：`npm --prefix Test run test:quickjs`（等价于 `node Test/run-tests.js --quickjs`）

本地缺少依赖时，对应检查会跳过；CI 会先执行 `npm ci --prefix Test`，要求这些检查实际运行，而不是跳过。

`format_and_test` 工作流只读检查格式与测试，不会自动提交或覆盖仓库文件。自动更新发布仍由 `sync-myclash.yml` 验证后负责。

## 覆盖内容

### 单元测试（纯函数）

- `matchDomainPattern`：精确 / `+.` / `.` / `*.` / 中间通配符、大小写
- `applyHostsToProxies`：hosts 映射改写节点 server（精确/通配/数组取值/优先级/链式映射，回环映射防御性终止）
- `stripDnsSuffix`：# 策略组后缀处理（#direct 或 #direct&参数 整条保留，direct 后接其他字符仍剥离）
- `getMatchedRegions`：香港 / 日本 / 美国 / 新加坡 / 台湾（全量版）以及低/高倍率匹配；名称夹零宽/不可见字符时仍能匹配
- `toMatchableName`：取节点名「可用于匹配」的形式——剥离零宽/不可见字符（含双向控制符、隐形运算符、隔离符、谚文填充符、BOM），保留 ZWJ/ZWNJ 与变体选择符；仅供正则匹配使用，不改动原节点名
- `normalizeProxyName`：自动补国旗、折叠空格、保持原名
- `fixDialerProxy`：重命名引用更新、引用目标不存在时移除、未变引用保留
- `buildCustomizeGroups`：自定义节点标准化、与订阅节点重名加“自建-”前缀、内部去重、构建“自建节点”策略组

### 集成测试（main 覆写）

- 节点过滤（DIRECT/REJECT/rematch/信息节点）、标准化补国旗、dialer-proxy 修复
- 节点名含零宽字符（`invisibleCharsSubscription`）：地区识别、信息节点过滤、倍率判断均不受影响；且节点名**不被改写**（不可见字符原样保留，只额外补国旗），dialer-proxy 引用照常同步
- GLOBAL 策略组聚合所有策略组
- DNS 与 hosts（`default-nameserver` 与 `proxy-server-nameserver` 分别使用固定公共 DNS；私有 DNS 按 `proxy-server-nameserver` 是否存在取源、逐域补齐写入节点域名 policy（仅补齐缺少专属策略的节点域名，已有策略优先保留；hosts 改写后的目标域名、被丢弃条目对应的节点域名不补）、公共 DNS 过滤（含 `127.0.0.1` 或 `listen` 值的 DNS 视为本地监听地址，按公共 DNS 一并过滤）；节点域名 policy/fake-ip-filter 保留（节点域名仅取映射后的 server 且排除 IP 类型）、包含 `doh.pub` 在内的默认 hosts 映射，以及 hosts 映射改写 server）
  - 按 `proxy-server-nameserver` 是否存在分两种情况（缺失、空串、空白串、只含空值统一按「不存在」处理），DNS 与策略字段成对取用：
    - **不存在**：**无条件**按 hosts 改写；私有 DNS 取自 `nameserver`，节点域名策略取自 `nameserver-policy`
    - **存在**（字符串 / 数组写法等价）：有且仅有一个条目且指向本地监听（含非空 `listen` 值，或指向回环 `127.0.0.1`，`127.0.0.1` 的判定与 `listen` 是否配置无关）、或 `proxy-server-nameserver-policy` 中**存在**「仅一条 DNS 且指向本地监听」的节点域名条目（不要求全部条目满足）时**全量改写**；私有 DNS 取自 `proxy-server-nameserver`，节点域名策略取自 `proxy-server-nameserver-policy`
    - 另一种情况的字段不参与：存在时忽略 `nameserver` 的私有 DNS 与 `nameserver-policy`，不存在时忽略 `proxy-server-nameserver-policy`；存在但未命中任何触发条件时不改写，此时 policy 条目（含指向远程 DoH 的）原样输出
  - 指向本地监听（`127.0.0.1` 或 `listen` 值）且仅一条 DNS 的节点域名 policy 条目（如 `udp://127.0.0.1:7874`）在新配置中无对应监听，`listen` 缺失时同样丢弃；该条目被丢弃即表示其节点域名已由 hosts 改写，原域名不再分配私有 DNS（改写目标域名同样不补）
  - 节点域名 policy/fake-ip-filter 一律按改写后的 server 匹配：改写为 IP 的域名不保留；改写后原域名的策略本就不生效，不做「原域名 → 目标域名」的迁移
- 配置选项开关（过滤高倍率 / 自动选择组 / 隐藏手动组 / 分流组添加所有节点 / 代理 QUIC 阻断 / 关闭分流组）
- 自定义节点：未配置时不生成自定义节点组；配置后生成“自建节点”组、重名加“自建-”前缀、不参与 hosts 改写与 DNS 域名处理、默认代理/GLOBAL/手动选择包含自定义节点
- 异常场景（空节点、仅 DIRECT/REJECT/rematch 类型、全部可过滤节点 → 抛错）

## 文件结构

```text
Test/
├── package.json            # npm test / test:es2020 / test:quickjs 脚本
├── run-tests.js            # 唯一入口：Node 测试 + ES2020 检查 + QuickJS 验证（支持 --node/--es2020/--quickjs 筛选）
├── README.md
├── lib/
│   ├── loader.js           # vm 沙箱加载脚本并暴露 main / 内部函数 / ruleOptionsEnable
│   ├── harness.js          # 轻量断言与 ✓/✗ 输出、汇总
│   ├── fixtures.js         # 模拟订阅配置（典型/精简/空/仅type过滤/全部可过滤/hosts映射/通配映射/链式映射/零宽字符）
│   ├── scripts.js          # 待测试脚本列表（单一来源，供 run-tests / 两个检查模块共用）
│   ├── es2020-check.js     # ES2020 兼容性检查逻辑（espree 语法 + 内置 API 静态扫描）
│   └── quickjs-check.js    # QuickJS 兼容性验证逻辑（语法解析/顶层执行/main 调用）
└── suites/
    ├── unit.js             # 纯函数单元测试
    └── integration.js      # main() 集成测试
```

## 说明

- 通过 `vm` 沙箱执行原脚本并在末尾追加导出语句来获取内部符号，**不会修改 `Script/` 目录下的原文件**。
- 测试通过修改导出的 `ruleOptionsEnable` 对象来模拟配置项开关，用 `withOptions` 保证用后恢复。
