# MyClash

> [!NOTE]
> 本仓库 **WhiCCX0/MyClash-A-** 基于 [AIsouler/MyClash](https://github.com/AIsouler/MyClash) 维护。以下先说明本 Fork 新增的 Claude 路由和自动更新功能；文档后半部分保留上游 MyClash 的原始使用说明。

## 本 Fork 的修改说明

**目标：** 在尽量保留 MyClash 原有 DNS、TUN、节点归类和其他分流的前提下，增加 Claude 相关连接的指定出口与部分遥测域名阻断，并自动跟进上游全量版、精简版 JS 脚本。

| 修改项目                                                              | 本 Fork 行为                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Claude / Anthropic 完整域名分流**                                   | 每日读取 [domain-list-community 的 Anthropic 域名清单](https://github.com/v2fly/domain-list-community/blob/master/data/anthropic)，生成逐域名优先规则；并加载 [appshubcc/bett-rules 的 `anthropic.mrs`](https://github.com/appshubcc/bett-rules/tree/meta)（与上游脚本的 `ruleSetBaseUrl` 同源）自动更新规则集，均指向 **Claude固定出口** |
| **Claude Code Windows 进程兜底**                                      | 新增 `PROCESS-NAME,claude.exe,Claude固定出口`，仅在 Mihomo 能识别程序来源时生效；用于捕获 CLI 访问尚未列入域名库的目标，**不会覆盖独立子进程或网页浏览器**                                                                                                                                    |
| **Anthropic 专属第三方主机**                                          | 增加精确规则 `anthropic-com.ghost.io`；认证主机 `anthropic.auth0.com` 和 Claude CDN 专属主机继续保留                                                                                                                                                                                          |
| **Claude 网页第三方候选端点（精确匹配）**                             | `api-iam.intercom.io`、`nexus-websocket-a.intercom.io` → `Claude固定出口`；不劫持整个 `intercom.io`                                                                                                                                                                                           |
| **Sift 全局拦截**                                                     | 精确拒绝 `s-cdn.anthropic.com`，拒绝 `siftscience.com`、`sift.com` 及其子域名                                                                                                                                                                                                                 |
| GrowthBook（`growthbook.io`）                                         | 与 Claude 采用同一策略组                                                                                                                                                                                                                                                                      |
| **非 Claude 网站固定出口**                                            | `javdb.com` 及子域名使用 `Claude固定出口`，沿用同一节点选择及默认 REJECT 策略                                                                                                                                                                                                                 |
| **精确遥测拦截**                                                      | `api.segment.io`、`a-api.anthropic.com`、`a-cdn.anthropic.com`、`cdn.usefathom.com`、`browser-intake-us5-datadoghq.com`、`http-intake.logs.us5.datadoghq.com` → `REJECT`；不阻断整站 Segment/Fathom/Datadog                                                                                                                                 |
| Sentry（`sentry.io`）                                                 | `REJECT`                                                                                                                                                                                                                                                                                      |
| Datadog EU（`datadoghq.eu`）                                          | `REJECT`；`datadoghq.com` 默认走 `Claude固定出口`，但其中 `http-intake.logs.us5.datadoghq.com` 被更早的精确 `REJECT` 覆盖                                                                                                                                                                     |
| OpenAI 指定遥测域名（`ab.chatgpt.com`、`oaistatsig.com`）             | `DOMAIN-SUFFIX,…,REJECT`；阻断本域名及子域名，不扩大至整个 `chatgpt.com`                                                                                                                                                                                                                      |
| Bilibili 指定 PCDN/域名                                               | `DOMAIN-WILDCARD,*pcdn*.biliapi.net,REJECT`，以及 `mcdn.bilivideo.cn`、`mcdn.bilivideo.com`、`szbdyd.com`、`mountaintoys.cn` 的 `DOMAIN-SUFFIX` 拦截；不阻断整个 `biliapi.net` 或 `bilivideo.com`                                                                                             |
| 抖音相关候选域名（按用户要求）                                        | `DOMAIN-SUFFIX,xycdn.com,REJECT`（通用 PCDN 黑名单也收录，可能承载正常流量）；`DOMAIN,pull-hs-f5-hot.flive.douyincdn.com,REJECT`（仅精确主机，属于直播拉流地址，**可能导致部分直播无法加载**）；不阻断整个 `douyincdn.com`、`douyinvod.com`                                                   |
| Claude 节点选择                                                       | **只显示台湾具体节点和 `REJECT`**，默认拒绝连接。未找到台湾节点时只保留 `REJECT`                                                                                                                                                 |
| 每日自动同步                                                          | GitHub Actions 计划每天 **03:23 UTC（北京时间 11:23）** 检查上游（GitHub 定时任务常有延迟，2026-12 实际多在北京时间凌晨 2–4 点运行），基于同一上游提交重建全量版与精简版，并同步全量 `Config/mihomoConfig.yaml` 模板；发布前核对定制版与上游原版只有本仓库列出的差异（见 `Test/README.md`）                                                                                                         |
| 构建失败                                                              | 不发布新脚本，保留上次成功版本；仓库开启 Issues 时自动开一个「每日同步失败」issue，之后同步成功会自动关闭                                                                                                                                                                                      |
| 其他 MyClash 功能                                                     | 保留上游 JS 的主要实现和 Bettbox 开关；仅在生成的最终配置中叠加 Claude 规则                                                                                                                                                                                                                   |
| **局域网地址优先直连**                                                | 在 `PROCESS-NAME,claude.exe` 与 Gemini 的 `IN-USER` / 进程规则之前，先放上游已有的 `RULE-SET,private,DIRECT` 和 `RULE-SET,private_ip,DIRECT,no-resolve`，让 Claude Code 与 Gemini 后端访问 NAS、内网服务时直连，而不是被送去 `Claude固定出口` / `Gemini Web` 或被拒                          |
| **混合私有 + 公共 DNS 兜底**                                          | 订阅节点解析池（`proxy-server-nameserver`，为空时退看 `nameserver`）混配「限定作用域私有 DoH + 公共 DNS」时，未被 policy 覆盖的节点域名会追加生成配置里的 `proxy-server-nameserver` 作公共兜底；纯私有 DNS 与「本地监听 + 私有 DNS」场景保持纯私有 DNS                                                     |

> [!IMPORTANT]
> **规则覆盖范围与风险说明（2026-10-29 联网核查）**
>
> - Claude Code 官方 [网络端点说明](https://code.claude.com/docs/en/network-config) 包含 `api.anthropic.com`、`platform.claude.com`、`mcp-proxy.anthropic.com`、`downloads.claude.ai`、`bridge.claudeusercontent.com`；这些都被现有 Claude 域名后缀规则覆盖，无需重复。
> - `storage.googleapis.com`、`raw.githubusercontent.com`、`registry.npmjs.org`、`statsigapi.net`、`intercom.io`、`challenges.cloudflare.com`、`hcaptcha.com` 等共享主机/服务**没有整域名加入**，避免将无关应用也送入 Claude 出口；仅将上表三个具体主机单独指定为 Claude 出口，它们仍属于第三方共享服务，可能影响其他软件使用相同主机的流量。
> - 原版配置使用 `find-process-mode: strict`。Windows 原生 `claude.exe` 进程兜底依赖 Mihomo 获取进程信息，可能不会覆盖 HTTP 代理入口、代理网关、Claude 启动的浏览器和 MCP 子进程；它也会把**该进程发起的非 Claude 网站访问**送往 Claude 组。
> - Anthropic 官方[入站 IPv4](https://platform.claude.com/docs/en/api/ip-addresses) 为 `160.79.104.0/23`、`153.61.224.0/22`，已加入 `Claude固定出口` 的 `IP-CIDR` 目标规则；官方出站 IPv4 `160.79.104.0/21`、`153.61.208.0/20` 是**Anthropic 主动请求第三方时的源地址**，不再将它们当作客户端目标 IP 兜底。域名优先于 IP 路由，未解析的域名也不保证全部匹配 IP 规则。IP 变化需复核官方文档；规则生成继续跟随上游同步。
> - 代理分流无法掩盖服务端经正常 HTTPS 连接观察到的出口 IP，也无法证明账号风控仅依赖 IP。**本配置不保证规避账号封禁或地区资格检查。**

> **Claude 与 AI 的匹配优先级：** 上游 `category-ai-!cn` 数据集仍包含 Anthropic 域名（未篡改原版数据），但本 Fork 的**完整 Claude 域名规则与 `anthropic.mrs` 先于 `RULE-SET,ai,AI` 匹配**。因此已知 Anthropic 域名会实际进入 `Claude固定出口`，而不是 AI。未来新增域名取决于域名清单及规则集是否及时更新；无法对未知域名作绝对保证。
>
> 如果维护中的域名清单出现构建器不支持的新语法，GitHub Actions 会中止发布，避免静默遗漏。Sentry、Datadog EU、指定 OpenAI 遥测及上述四个精确遥测端点优先 REJECT；其他 Datadog US 域名仍按原规则走 Claude 分流。
>
> [!IMPORTANT]
>
> - **Sentry、`datadoghq.eu`、`ab.chatgpt.com`、`oaistatsig.com`、上述遥测端点及 Bilibili/抖音指定域名均为全局 REJECT 规则**，会影响其他使用相同域名的软件；`datadoghq.com` 其他主机仍进入 `Claude固定出口`。这些规则统一维护在 `tools/claude-route.cjs` 的 `BLOCK` 中，由 Fork 同步自动注入两份脚本。
> - 阻断部分遥测不能保证不出现直连；请在 Bettbox 检查 TUN 实际状态和连接日志。固定节点名称也**不等于固定公网 IP**。
> - 本配置用于统一已接管流量的路由、减少指定域名的上报，**不能保证避免 Claude 账号封禁**。账号资格与使用地区仍需符合服务商政策。

### 本 Fork 覆写脚本（Bettbox）

| 版本               | 文件                                                 | Raw 链接                                                                                            |
| ------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **全量版（推荐）** | [`Script/mihomoScript.js`](./Script/mihomoScript.js) | [复制/打开全量版](https://raw.githubusercontent.com/WhiCCX0/MyClash-A-/main/Script/mihomoScript.js) |
| **精简版**         | [`Script/Script.js`](./Script/Script.js)             | [复制/打开精简版](https://raw.githubusercontent.com/WhiCCX0/MyClash-A-/main/Script/Script.js)       |

**使用步骤：** 在 Bettbox 中复制原配置用于测试 → 将其中一条 Raw 链接作为**唯一**覆写脚本 → 应用配置 → 在 `Claude固定出口` 组选择**台湾具体节点** → 检查连接日志。不要同时启用上游 MyClash 或 one-exit 作为第二份覆写。

`Claude固定出口` 不再引用共享地区组。此前选过 `台湾` 组的用户，更新后请重新选择具体节点。其他策略仍可使用上游地区组。

Mihomo 需要真实解析 `anthropic.mrs` 内的域名时，优先通过 `Claude固定出口` 访问 Google DoH。若选中 `REJECT` 或节点离线，相关查询可能失败。

若要在构建时强制绑定一个具体节点，可编辑 [`claude-route.json`](./claude-route.json) 的 `node_name`（填写**MyClash 标准化后的台湾具体节点全名**；非台湾节点会被拒绝）；该节点不再存在时，构建出的组仅保留 `REJECT`，不会回退直连。留空表示在 Bettbox 内手动选择。

### Gemini Web 路由（共用原有地区组）

**手动选择：** `Gemini Web` 在 `默认代理` 后优先提供上游 `手动选择`（存在且有成员时）；该组包含**全部节点，也包括香港**，供 Gemini / AI Studio 使用时**不要选择香港节点**。`手动选择` 是共用组；若 `默认代理` 也选了 `手动选择`，两者将共用**同一个节点选择**。

**界面精简：** `Gemini Web` 是独立 `select` 总入口，默认 `默认代理`，后面依次引用上游**已有**的 `美国`、`日本`、`新加坡`、`台湾`、`其他节点` 组（仅实际存在且有成员的组才出现）。不再创建五个 `Gemini <地区>` 专属组，`GLOBAL` 只新增 `Gemini Web`；不会改动原有地区组成员、顺序或参数。为遵循 Google AI Studio [官方可用地区](https://ai.google.dev/gemini-api/docs/available-regions) 限制，**不提供香港作为 Gemini 总组的成员**。

**共用组的代价：** 每个原有地区组只有**一个**节点选择，Gemini 和其他引用该组的应用会共享选择状态。`Claude固定出口` 独立选择节点。若需要固定出口，进入 `Gemini Web` 选择原有地区组，并在该地区组内手动选择**具体节点**，不要选 `*-自动选择`；自动选择会按上游设置的测速间隔和容差切换出口。`默认代理` 也可能指向自动选择或其他出口。

**注意 `其他节点`：** 可能混有 Google 不支持的地区/出口，选择时必须自行核实国家或地区是否被 Google 支持。即使固定节点名，实际公网 IP 仍可能变化。

**规则顺序（完整 Claude 规则块之后、上游 Google/AI 通用分流之前）：**

```text
IN-USER,gemini-01/aistudio-01,Gemini Web
PROCESS-PATH-REGEX,\\(gemini-web2api-go|aistudio2api)\.exe$,Gemini Web
DOMAIN,gemini.google.com,Gemini Web
DOMAIN,gemini.gstatic.com,Gemini Web
DOMAIN,ai.google.dev,Gemini Web
DOMAIN,aistudio.google.com,Gemini Web
DOMAIN,alkalimakersuite-pa.clients6.google.com,Gemini Web
DOMAIN,webchannel-alkalimakersuite-pa.clients6.google.com,Gemini Web
```

新增精确 `DOMAIN,gemini.gstatic.com,Gemini Web`，因为 Bettbox 真机日志显示浏览器访问 `gemini.gstatic.com` 曾走 `默认代理`。另新增 `alkalimakersuite-pa.clients6.google.com` 与 `webchannel-alkalimakersuite-pa.clients6.google.com` 两条精确 AI Studio 域名规则，依据 Bettbox 真机日志及 AIStudio2API 源码中使用的接口主机。**没有**加入 `waa-pa.clients6.google.com`、`www.gstatic.com`、`ssl.gstatic.com`、`DOMAIN-SUFFIX,gstatic.com`，也没有将 `accounts.google.com` 等共享 Google 主机全局接管。

**后端接入：** Gemini Web 后端**代理池**填写 `http://gemini-01:x@127.0.0.1:7890`；AIStudio2API **管理页默认代理**填写 `http://aistudio-01:x@127.0.0.1:7890`。两个账号标签仅供 `IN-USER` 分流，**不是身份认证**；原有 `allow-lan: true`、`bind-address: '*'` 未改变，LAN 客户端也可能提交相同用户名。

**进程兜底配置保留，实际命中尚未观察到。** [magpie-gemini-web 插件 `lib/native.mjs:64`](https://github.com/BUKOWSKIREAL/magpie-gemini-web/blob/17ac5ca88e4a7f5e703140bbe3e8bd6a72b7677e/lib/native.mjs#L64) 固定 Windows 文件名 `gemini-web2api-go.exe`，[`lib/studio-native.mjs:107`](https://github.com/BUKOWSKIREAL/magpie-gemini-web/blob/17ac5ca88e4a7f5e703140bbe3e8bd6a72b7677e/lib/studio-native.mjs#L107) 固定 `aistudio2api.exe`；**两个名称均已由 Bettbox 真机连接日志确认**。若使用自行下载、文件名带版本号的发布包，需要改回这两个名称，否则进程规则可能静默失配。进程规则一旦命中，会将两后端进程访问的**全部目标**（包含非 Google 地址）分流至 Gemini Web；`camoufox.exe` 不在匹配范围。

**上一次真机验收（PR #2）：** `aistudio2api.exe` 到 `alkalimakersuite-pa.clients6.google.com`、`gemini-web2api-go.exe` 到 `gemini.google.com`，均显示 `InUser(gemini-01/aistudio-01)`，代理链为 `Gemini Web → Gemini 台湾 → 2-台湾-住宅`。Mihomo 已接受进程兜底规则，但**两后端都带用户名，尚未观察到 `PROCESS-PATH-REGEX` 实际命中**。PR #3 变更了 Gemini 的地区组引用方式，**PR #3 已真机验收通过**。

**其他限制：** 不使用连接轮询的 `round-robin`；后端账号跨请求及 Cookie 续期出口一致性问题仍待后端解决。用户需以实际连接日志验证策略链，不保证规避 Google 风控。

#### Bettbox 本版本真机复核

1. 导入[全量 Raw](https://raw.githubusercontent.com/WhiCCX0/MyClash-A-/main/Script/mihomoScript.js)或[精简 Raw](https://raw.githubusercontent.com/WhiCCX0/MyClash-A-/main/Script/Script.js)，作为**唯一**覆写脚本，确认加载成功。
2. 确认 `Gemini Web` 只引用 `默认代理` 以及存在的原生 `美国`、`日本`、`新加坡`、`台湾`、`其他节点` 组；不含香港及 `*-自动选择` 直接成员。
3. 在共享地区组选择具体节点，验证 Gemini Web、AIStudio2API 两个用户名、`gemini.google.com` 和浏览器 `gemini.gstatic.com` 路由；记录实际出口。
4. 确认 `Claude固定出口` 选择台湾**具体节点**，并复核未意外改变 Google 等其他路由。
5. 若需证明进程兜底命中，应另外产生**不带 IN-USER 的后端流量**，核查 `PROCESS-PATH-REGEX` 是否被真正命中。仅内核接受规则不算验收通过。

简明说明见 [Gemini-README.md](./Gemini-README.md)。

### Hysteria2 四地区优选

仅当当前订阅存在符合条件的节点时，自动新增 **`HY2优选`**（`select`）和子组 **`HY2-自动选择`**（`url-test`）：

- **双重条件：** 节点实际协议必须为 `type: hysteria2`，且节点名称按 MyClash 规则识别为**美国、新加坡、台湾**，或按韩国标识（例如 `🇰🇷`、`韩国`、`KR`、`KOR`、`Korea`、`首尔`）识别。不会因为节点名含 `HY2` 就误收录其他协议，也不会收录香港、日本等其他地区。
- **成员：** `HY2优选` 可选全部匹配的具体节点和 `HY2-自动选择`；默认选择自动组。自动组沿用 MyClash 的测速 URL、间隔、容差与 `lazy` 配置。
- **使用方法：** 在 `AI` 或 `默认代理` 中选择 `HY2优选`，再决定固定具体节点或使用自动选择。两个入口共用 `HY2优选` 的节点选择。
- **空组处理：** 没有匹配的节点时，不创建这两个策略组，避免 Mihomo 加载空 `url-test` 报错。韩国仅用于本 HY2 组的额外匹配，不修改上游现有地区组。

### Hysteria2 美国组

当订阅里存在**美国** `hysteria2` 节点时，额外新增 **`HY2美国`**（`select`）及两个隐藏子组：

- **`HY2美国-故障转移`**（`fallback`，默认选中）：按订阅顺序使用第一个可用节点，当前节点测速失败才切到下一个，出口 IP 稳定，适合 AI / 登录类服务。
- **`HY2美国-自动选择`**（`url-test`）：优先选延迟最低的节点，延迟差在上游设定的容差内时不切换，速度优先，但出口 IP 可能变化。
- **成员：** 两个子组 + 全部美国 `hysteria2` 具体节点；同服务器、同地区的 trojan 等其他协议节点不收录。测速 URL、超时、间隔与 `lazy` 沿用 MyClash 公共配置。
- **使用方法：** `HY2优选` 和 `HY2美国` 按顺序追加到 `默认代理`、`GLOBAL` 和已启用的 `AI` 组末尾，保留原有选择。没有美国 `hysteria2` 节点时不显示 `HY2美国`。

### Bettbox 中看不到 `Claude固定出口`？

1. **机场订阅与脚本覆写是不同入口**：请先正常导入机场节点订阅，再到 Bettbox 的脚本覆写页面绑定本 Fork 的全量或精简 **JS Raw 地址**；不要将 JS 当成机场订阅 YAML 导入。
2. 更新或重新下载脚本覆写，保存并确认它确实对**当前选中的机场订阅**启用；再刷新订阅并重新加载 Mihomo 配置。
3. 本 Fork 的 `Claude固定出口` 现在紧跟在 `默认代理` 之后，同时列入 `GLOBAL` 可选组。初始为 `REJECT`，出现后选择**台湾具体节点**。
4. 仍未出现时，请检查 Bettbox 的脚本执行错误和内核配置加载日志：如果报错或仍引用 `AIsouler/MyClash` 的原版地址，说明新版覆写尚未生效。分享截图前遮挡私人订阅 URL 和节点凭据。

### 上游同步与维护

- 自动工作流：[Daily MyClash + Claude routes](./.github/workflows/sync-myclash.yml)，支持手动 `Run workflow`；GitHub 定时任务可能延迟。
- 生成器：[`tools/sync-upstream.cjs`](./tools/sync-upstream.cjs)；Claude 补丁：[`tools/claude-route.cjs`](./tools/claude-route.cjs)；节点 DNS 兜底：[`tools/dns-fallback.cjs`](./tools/dns-fallback.cjs)；验证：[`tools/test-claude.cjs`](./tools/test-claude.cjs)。
- 自动更新范围：**两份 JS 覆写脚本 + 全量 `Config/mihomoConfig.yaml` 模板**；YAML 模板原样跟随上游、只统一换行，不包含此 Fork 的 Claude/Gemini 补丁。上游 `26bd52c`（2026-12-30）已删除精简版静态配置，本 Fork 不再同步该文件。
- 更多说明见 [`Claude-README.md`](./Claude-README.md)。

---

## 上游 MyClash 原版说明

> 以下为上游保留内容；其中原版 Raw 链接不包含本 Fork 新增的 Claude 规则，请优先使用上方本 Fork 的链接。
> 本次同步跟进的上游变化：地区策略组可单独开关（关闭后其节点归入其他节点）、全量版包含韩国地区组（默认关闭）与 Reddit 分流组、TUN 拥塞控制使用 `bbr3`，并补齐 `Icons/{Home,Korea,Reddit}` 与 [`Docs/DNSProcessingFlow.md`](./Docs/DNSProcessingFlow.md)；本仓库不引入 Concord / FlClash 套件。

基于 [Mihomo](https://github.com/MetaCubeX/mihomo/tree/Alpha) 的**覆写脚本与配置文件**，仅适用于 mihomo 内核的代理客户端

> [!IMPORTANT]
>
> ⚠️ 使用脚本或配置时，请关闭代理软件的 DNS 覆写功能，以确保功能正常

## 特色功能

- 🧩 **丰富的分流策略组**：内置 AI、YouTube、Google、Telegram、Steam、Netflix、Spotify 等常用分流组，可按需启用
- 🎨 **精美图标**：策略组采用精心绘制的 SVG 图标，支持无损缩放与高清渲染，任意尺寸下均保持清晰
- 🌏 **地区节点自动分组**：自动识别香港、日本、美国、新加坡、台湾等地区，并生成对应策略组
- 🧹 **节点智能整理**：自动补国旗、优化节点名称、过滤无效节点，并按倍率自动分类
- ✨ **精准国内外分流**：区别于常见的 `cn-domain,直连` 分流方案，本仓库采用优化后的 `cn-ip,直连` 作为兜底规则，结合 `cn-domain` 国内 DNS 分流，减少国内流量误走代理、国外流量误判直连的情况，让分流更精准
- 🪶 **轻量规则方案**：采用 `rule-set` 按需加载规则，减少配置体积与内存占用
- 🛡️ **无 DNS 泄露**：DNS 配置与路由规则配套设计，解决 DNS 泄露问题
- 🔧 **私有 DNS 自动处理**：自动处理机场私有 DNS 与节点域名 hosts 映射，无需手动修改
- 🪜 **高级代理功能**：支持自定义节点、链式代理、IPv4 / IPv6 优先及国外 QUIC 屏蔽
- 📱 **适配 [Bettbox](https://github.com/appshubcc/Bettbox) 图形化配置**：可直接在图形界面中开关策略组和功能选项，无需手动修改代码

## 版本选择

提供**全量版**和**精简版**，两者功能基本一致，仅策略组数量不同（全量版多几个分流组，且多一个韩国的地区组）：

- **全量版**：包含完整的分流策略组，适合需要精细分流的用户
- **精简版**：仅保留常用分流策略组，配置更加简洁

---

## 覆写脚本

> [!IMPORTANT]
>
> - 脚本仅用于覆写机场提供的配置文件，请勿用于覆写自行编写的配置
> - 脚本已处理部分机场私有 DNS 和节点域名 hosts 映射导致的解析问题，请关闭代理软件的 DNS 覆写功能
> - 在 Windows 上如需解决 DNS 泄露，需关闭系统“智能多宿主名称解析”，或在代理软件中开启 [严格路由](https://wiki.metacubex.one/config/inbound/tun/#strict-route)

### DNS 处理（核心特色功能）

越来越多的机场开始使用私有 DNS 解析节点域名，普通公共 DNS 无法正确解析，更有甚者通过 hosts 映射节点域名，再通过本地监听回环到 DNS 解析，普通覆写手段根本无法处理，本项目脚本针对以上情况做了完善的处理，避免覆写后节点无法解析或被解析到垃圾线路（也就是常说的内鬼组），如果遇到解析问题请反馈

### 可配置功能

使用 **[Bettbox](https://github.com/appshubcc/Bettbox)** 时，可以直接通过图形界面管理这些选项

| 分类     | 功能                                                                                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 策略组   | 内置多个分流策略组，每个都可单独开关，根据节点自动生成地区策略组（地区组同样可单独开关，关闭后其节点归入其他节点），可选择地区自动选择、手动选择及高 / 低倍率组、家宽组 |
| 节点处理 | 过滤高倍率、低倍率及非地区节点，可统一设置 IPv4 / IPv6 优先                                                                                                             |
| 分流     | 可将全部节点加入分流策略组，也可启用极简国内外分流模式                                                                                                                  |
| 网络     | 可选屏蔽代理 QUIC 流量                                                                                                                                                  |
| 高级     | 支持自定义节点与链式代理                                                                                                                                                |
| 兼容     | 自动处理节点 hosts 映射及机场私有 DNS                                                                                                                                   |

### 使用方法（脚本）

选择对应版本，将链接或完整代码按如图所示步骤导入支持脚本覆写的客户端即可

- **全量版**

[mihomoScript.js](/Script/mihomoScript.js)，复制下面这个链接使用👇👇👇

```text
https://raw.githubusercontent.com/AIsouler/MyClash/main/Script/mihomoScript.js
```

- **精简版**

[Script.js](/Script/Script.js)，复制下面这个链接使用👇👇👇

```text
https://raw.githubusercontent.com/AIsouler/MyClash/main/Script/Script.js
```

|                                                                                   |
| --------------------------------------------------------------------------------- |
| ![img](https://raw.githubusercontent.com/AIsouler/MyClash/main/Image/import.webp) |

---

## 配置文件

配置文件与覆写脚本的整体效果基本一致，但由于 YAML 是静态配置，无法像脚本那样灵活处理

因此存在以下限制：

- 没有自定义配置项
- 无法根据节点动态生成地区策略组，未匹配到节点的地区会回退到 `REJECT`
- 使用私有 DNS 或 hosts 节点域名映射的机场，需要手动写入配置

### 使用方法（配置）

将链接或完整代码导入 mihomo 客户端即可

上游已在 `26bd52c`（2026-12-30）删除精简版静态配置，现仅提供全量版模板；需要精简版请使用上方覆写脚本 [`Script/Script.js`](./Script/Script.js)。

- **全量版**

[mihomoConfig.yaml](/Config/mihomoConfig.yaml)，复制下面这个链接使用👇👇👇

```text
https://raw.githubusercontent.com/AIsouler/MyClash/main/Config/mihomoConfig.yaml
```

---

## 效果预览

推荐使用 [Bettbox](https://github.com/appshubcc/Bettbox) 管理覆写脚本，可通过图形界面调整策略组和配置项

|                                                                                  |                                                                                  |                                                                                  |                                                                                  |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| ![img](https://raw.githubusercontent.com/AIsouler/MyClash/main/Image/IMG_1.webp) | ![img](https://raw.githubusercontent.com/AIsouler/MyClash/main/Image/IMG_2.webp) | ![img](https://raw.githubusercontent.com/AIsouler/MyClash/main/Image/IMG_3.webp) | ![img](https://raw.githubusercontent.com/AIsouler/MyClash/main/Image/IMG_4.webp) |
| ![img](https://raw.githubusercontent.com/AIsouler/MyClash/main/Image/IMG_5.webp) | ![img](https://raw.githubusercontent.com/AIsouler/MyClash/main/Image/IMG_6.webp) | ![img](https://raw.githubusercontent.com/AIsouler/MyClash/main/Image/IMG_7.webp) | ![img](https://raw.githubusercontent.com/AIsouler/MyClash/main/Image/IMG_8.webp) |

## Star History

[![Star History Chart](https://api.star-history.com/chart?repos=aisouler/myclash&type=date&legend=top-left)](https://www.star-history.com/?repos=aisouler%2Fmyclash&type=date&legend=top-left)

## 致谢

感谢以下项目以及所有上游项目：

- [dahaha-365/YaNet](https://github.com/dahaha-365/YaNet)
- [YiXuanZX/rules](https://github.com/YiXuanZX/rules)
- [appshubcc/bett-rules](https://github.com/appshubcc/bett-rules)
- [Koolson/Qure](https://github.com/Koolson/Qure)
- [jsdmirror/JSDMirror](https://github.com/jsdmirror/JSDMirror)
