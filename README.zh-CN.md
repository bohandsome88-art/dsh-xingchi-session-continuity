# Xingchi 会话连续性

**Package：`@bohandsome88-art/xingchi-session-continuity` · 版本：1.0.5**

[English](https://github.com/bohandsome88-art/dsh-xingchi-session-continuity/blob/main/README.md) | [Tiếng Việt](https://github.com/bohandsome88-art/dsh-xingchi-session-continuity/blob/main/README.vi.md) | **简体中文**

该 bundle 在当前 DSH 对话中，为 provider `custom-xingchi` 添加自动检查点。每一步开始前，如果当前可见历史至少包含 **88 项 assistant 输出**，插件会选择一段安全的历史前缀进行总结，并保留最近的**约 22 项**。每个非空文本块、reasoning 块和工具调用分别计数；每条 assistant message 至少计作一项。这是一种保守的本地计数方式，尚未测量 gateway 的真实计数器。

插件保留历史开头的 system prompt，不会在工具调用与对应结果之间截断。安全边界可能使保留部分超过 22 项；如果没有合适的历史前缀，则不创建检查点。Agent、Session、正在进行的工作以及 Agent Teams 的所有权均保留在当前对话中。原始事件日志保持不变；检查点替换下一次 request 所使用的历史表面中的对应部分。

## 总结与请求会话切换

插件直接调用 DSH 的 `BasicCompactionEngine.summarize(input, agent, signal)`，使用原样的 replay input、真实 Agent 和原始 Session。DSH 重新发送 system prompt、保留原始角色的各条 message、tool schemas 和 `session.toolHistory()`，然后追加原生 compaction 指令。历史不会被压成一条 user message 中的 JSON。

每次总结调用都会使用新的 `randomUUID()` 作为 LLM request 的 `sessionId`。在已测试的 Xingchi/Responses 路由中，该 UUID 会写入 `prompt_cache_key`，以及 `x-session-affinity`、`x-session-id`、`x-opencode-session`、`x-opencode-session-id` 四个 header；`x-client-request-id` 保持不变。普通对话 request 使用从 Session id 和 `surface.replaceGeneration` 派生的稳定 affinity，因此已 commit 的检查点会改变 affinity，而恢复 Session 后仍可保留该值。

总结输出上限在全局配置和各 model policy 中均统一为 **65536 token**，且不会修改调用方的配置对象。这是请求的上限；pi-ai 可能根据剩余 context 容量降低预算，gateway 也仍可能拒绝该请求。仅接受 finish 明确为 `stop` 的输出。Reasoning 可以与有效文本同时存在：原生 `rawOutput` 保留两者，但检查点只保存文本部分。`max-tokens`、`tool-calls`、缺少 finish、stream 错误或不满足原生条件的总结，均不会被 commit 为检查点。

## 兼容性与取消操作

**1.0.4** 版本不声明 `engines.dsh`，也不声明 DSH peer dependency，因此 Plugin Manager 不会根据 DSH 版本号阻止安装。已验证的版本为官方 CLI Harness **0.2.2-rc.1**、**0.2.2-rc.4** 和现有的 dsh-go rc.1 版本；这些是已测试的基线，并非允许列表。官方 Harness 不需要 dsh-go。各项检查使用 Node.js **24.22.1** 运行；rc.4 要求 Node.js **>=24.9.0**。插件从实际 CLI 入口加载 BasicCompactionEngine，再从 Basic 的位置加载其依赖包，因此不要求将间接依赖提升（hoist）到 CLI 层级。经过构建/打包的 CLI 是已验证的运行路径；尚未构建的源码启动器和其他嵌入式 Host 未经测试。

整个 recall 扩展是可选的。官方 Harness 没有 `dshGoRecall`，因此插件会跳过该扩展。在 dsh-go 上，如果存在此 export，则必须提供完整的 v1 扩展；插件保留所有 guard，以及用于检查的原始 Session。若 export 存在但发生错误、缺少方法或版本不符，插件将拒绝激活。

**内部依赖点：** 为修复总结完成后立即取消的问题，插件使用了 `@deepseek-ai/dsh-compaction-basic` **0.2.2-rc.1 和 0.2.2-rc.4** 中未文档化的 `regionDependencies()`。每次 `compactRegion` 调用均使用独立的 receiver，并包装 token meter，在原生 stability 测量完成后、同步 commit 之前立即检查 signal。这可阻止在 summary resolve 之后的间隙中，因回合取消或插件 unload 而继续替换历史表面。升级 DSH 时必须重新检查此流程；未经测试的版本不会仅因版本号而被阻止，但仍须保持 API 和 commit 顺序兼容，并保留此处依赖的同步 commit 行为。

调用方的 signal 会与插件生命周期 signal 合并。手动 `compactNow` 将合并后的 signal 传入原生 maintenance 流程，并保留 `sourceCommandId`；在 commit 前取消可能记录一对 compaction 失败事件，但历史表面保持不变。fetch 层仅在总结作用域中生效，在发送前再次检查 recall/cancellation，并拒绝 redirect；原始 guard 错误会被保留。commit 后发生的取消或存储错误不会撤销已 commit 的检查点。

## 通过 GitHub 或 Plugin market 安装

此 bundle 面向 Cordis Host。以下步骤适用于官方 CLI 或 dsh-go 上的 **Harness Web → Plugins**；已测试的版本列于兼容性部分。使用官方 Harness 时无需安装 dsh-go。dsh-go 原生插件安装器尚未验证。

### Package 名称与旧版迁移

从 **1.0.5** 起，package 名称为 **`@bohandsome88-art/xingchi-session-continuity`**，scope 使用作者的 GitHub 用户名。仍通过 GitHub 或本地路径安装，无需发布到 npm。Compaction implementation 与 1.0.4 保持一致。

如果已安装 **1.0.5 之前的版本**，请先通过 **Plugins** 卸载旧 bundle，再安装新名称。此次更改了 package 标识，因此安装 1.0.5 不会自动替换旧 dependency。两者使用同一个 Loader row id，请只保留一个已安装 bundle。已 commit 的检查点仍保留在 Session 中。仅按 id 匹配的现有 override 仍然生效；带有旧 package 名称的 override 需要更新，保留的 `disabled: true` override 可能使新 row 仍处于禁用状态。

### 直接通过 GitHub 安装

打开 **Plugins → Install plugin**，输入带有正确前缀的 GitHub spec：

```text
github:bohandsome88-art/dsh-xingchi-session-continuity
```

如需锁定使用新 package 名称的 **1.0.5** 版本，请输入 `github:bohandsome88-art/dsh-xingchi-session-continuity#v1.0.5`。也可以使用完整 URL `https://github.com/bohandsome88-art/dsh-xingchi-session-continuity`，或通过 `#<commit>` 锁定某个 commit。没有前缀的 `bohandsome88-art/dsh-xingchi-session-continuity` 不是 Plugin Manager 的有效 spec。此方式直接从 GitHub 安装，无需 npm。

### Plugin market（Discover）

如果 profile 中尚无 **Discover**，请启用可选 bundle `@deepseek-ai/dsh-experimental-plugin-market-bundle`。在 **Plugins → Discover → Add index source** 中添加以下 index URL：

```text
https://raw.githubusercontent.com/bohandsome88-art/dsh-xingchi-session-continuity/main/market/index.json
```

选择 **Xingchi session continuity → Install**，并确认 package 为 **`@bohandsome88-art/xingchi-session-continuity`**。单独的旧条目保留 1.0.2–1.0.4；从 1.0.5 起，请选择上方 package 名称对应的条目。market index 使用锁定 commit 的 Git source，仍通过 Plugin Manager 安装；它并非 DSH 自动收录的公开 market 列表。

### 本地安装

使用 DSH 的 Plugin Manager，从 source 目录的绝对路径安装 bundle。无需运行 `npm install`；bundle 使用 DSH 中已有的 package，且未声明 install script。本地安装会链接到该目录，因此请保留此目录，直到卸载 bundle。

bundle 添加一个独立的 Host row，设置 `isolate.compaction: true`，并将继承的 `auto` 保持为关闭状态，避免重复注册已有服务。root/Agent preset 中的 compaction row 以及 `/compact` 命令仍使用原生 engine；插件的 65536 token 配置和新 UUID 仅应用于 Xingchi engine 执行的总结，不会更改这些原生 engine 的配置，原生 compaction 保持不变。可在 Plugin Manager 中启用、禁用或卸载；卸载时会移除 bundle 的 listener/header rewrite，并取消 pending summary。

fetch wrapper 无法保证与所有其他 wrapper 协同工作：已持有旧 dispatcher 的异步 wrapper，如果在等待期间 recall 状态发生变化，仍可能在最后一次 guard 检查完成后继续发送；不按顺序 unload 可能遗留或恢复已 inactive 的 dispatcher。bundle 不会直接修改 DSH source 或 profile 文件。

## Retry、存储与验证范围限制

对于错误 code 精确为 `session_turn_limit_exceeded` 的情况，每个 turn/step 最多恢复一次。只有创建了新检查点、flush 返回值严格为 `true`，且回合未被取消时，插件才会请求 retry。其他 400 错误、总结错误、取消和 flush 失败均不允许触发恢复 retry。若步骤开始前的自动检查点创建失败，插件会记录警告，然后在该回合 signal 未被取消时，允许回合尝试正常 request。

原生 transaction 会先 commit，再执行插件请求的 flush。若 flush 抛出错误或返回 `false`，检查点可能已经替换了内存中的历史表面，但尚未完整写入磁盘；插件不会自动 rollback，也不会在这种情况下请求针对限制错误的 retry。

在 source 目录中，将 `DSH_TEST_ENTRY` 指向**待测试 DSH 版本的实际 CLI `lib/bin.js`**：

```sh
export DSH_TEST_ENTRY=/path/to/@deepseek-ai/dsh/lib/bin.js
node --check index.js && node --check check.mjs && node --check wire-check.mjs
node compat-check.mjs
node check.mjs
node wire-check.mjs
```

[compat-check.mjs](./compat-check.mjs) 检查未 hoist 的 peer 加载方式，以及 recall export 的六种状态。[check.mjs](./check.mjs) 使用真实 Cordis 和 Session，并模拟 LLM、token meter 和 flush。[wire-check.mjs](./wire-check.mjs) 默认使用真实 implementation、Agent/Session、DSH 服务、pi-ai 和已安装的 OpenAI SDK 进行检查；credentials 和 HTTP 响应为模拟数据，redirect 使用 loopback server。`--independent` 模式仅用于 dsh-go 实验 bridge，不能替代真实 implementation 的结果，也不属于官方 Harness 兼容性检查。必须在最终 source 上通过这三项检查，才能认定本地回归检查已通过。

**1.0.4** 版本保留 1.0.3 的 implementation，仅移除元数据中的 DSH 版本限制。strict package layout、行为和 production wire 检查已在官方 rc.4 上重新运行并通过；行为和 recall wire 检查也在现有 mobile 版本上通过。本地安装、`active` 状态以及通过 rc.4 Plugin Manager 禁用/启用均已通过验证，并保留了原生 engine。真实兼容性评估器接受带有模拟 prerelease 和未来版本号的新 manifest；这仅是元数据检查，没有进行 alpha runtime 测试，也不保证所有 DSH 版本均可运行。

通过 GitHub tag `v1.0.4` 安装，以及通过公开 index 使用 Discover 安装，均已分别在两个干净的 rc.4 profile 上通过验证：version、implementation hash、metadata/icon、`active` 状态、禁用/启用和卸载 bundle；Agent 及原生 engine 均保持不变。Discover 选择 **1.0.4**，锁定 commit `498877558105dc24c19b79ad0b3e08ef68780a4d`，且未声明 DSH 版本限制。官方 Discover parser 确认 index 有效；历史条目未改变。公开资源的 tag/ref 和 hash 检查也已通过。这些检查使用临时 profile，与正在使用的 profile 隔离。

**1.0.3** 版本已在官方 CLI **0.2.2-rc.1**、**0.2.2-rc.4** 以及现有 dsh-go rc.1 版本上通过行为和 production wire 检查。在官方 Harness 上，没有 dsh-go 扩展时，原生总结和 commit 仍可运行；在 mobile 版本上，recall 检查仍会执行。strict package layout 检查和独立审查也已通过。在干净的 rc.4 profile 上通过 Plugin Manager 进行本地安装，返回 `application: applied`，row 为 `active`，并包含英/越文 metadata 和 icon。禁用/启用均成功应用，取消旧 lifetime，重新创建 Xingchi instance，并保留 `standard` preset 中的原生 engine。通过 GitHub tag `v1.0.3` 安装，以及通过公开 custom index 使用 Discover 安装，也已分别在两个干净的 rc.4 profile 上通过验证。两项安装检查均确认 version、implementation hash、metadata、`active` 状态，以及启用/禁用和卸载 bundle 成功；Agent 及原生 engine 仍保持不变。Discover 选择了正确的兼容版本，并锁定 commit `65384466dab7c09311b8683ef1d764f7cd60cc0c`。安装检查使用临时 profile，与正在使用的 profile 隔离；inventory 数据不能验证界面如何渲染，UI 渲染尚未验证。

使用模拟 LLM/HTTP 的检查，不能证明真实 Xingchi gateway 接受新会话、65536 token 预算、带原生 replay 的 100 项限制，或一批多个 tool call。总结 replay 仍包含 assistant/tool turns；更换 UUID 不会缩短该 request。真实磁盘持久化能力以及与其他 fetch wrapper 的交互，仍未经过端到端验证。
