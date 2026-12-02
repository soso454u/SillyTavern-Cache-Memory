# 全局性能与架构审计：第一阶段

日期：2026-12-02（Asia/Shanghai）。基线：main / v1.27.44，`6bd56f6d110ec7bea2247aaa576c1b5acb9e1823`；已只读核对 origin/main 与本地一致。

本阶段只新增审计文档、合成夹具和结果，没有修改生产源码、依赖、版本、真实聊天、用户设置或已保存记忆。第二、三阶段尚未实施。**没有优化后数据，也不声称性能提升。**

## 1. 架构与实际调用链

```mermaid
flowchart TD
  Host[ST 生命周期与聊天事件] --> Entry[index.js 初始化 / refreshChatState]
  Entry --> Settings[defaults 设置与提示词]
  Entry --> Store[MemoryStore]
  Entry --> Persist[MemoryPersistenceCoordinator]
  Entry --> UI[CacheMemoryUI]
  Host --> Reconcile[reconcileMessageSummary]
  Reconcile --> Timeline[getSummaryEntries / getAssistantMessages]
  Timeline --> Identity[消息身份 / 两类指纹 / Swipe 身份]
  Reconcile --> Summary[summarizeMessage / summarizeEntry]
  Summary --> Background[automaticBackfill / fillMissingMemories]
  Background --> CP[Checkpoint → Long Memory]
  Summary --> API[SummaryApiClient / ST 代理 / SSE]
  CP --> API
  Summary --> Store
  Host --> Interceptor[historyInterceptor]
  Interceptor --> Precheck[completeBeforeInjection]
  Precheck --> Plan[getMissingMemoryPlan]
  Interceptor --> Injection[冻结快照 / rolling 投影 / 历史交接]
  Store --> Persist
  Persist --> IDB[IndexedDB 待保存日志 / 恢复快照 / 读回]
  Persist --> Native[ST 原生完整聊天读取 / metadata 保存 / 读回]
  Persist --> Authority[可选权威库 / revision CAS / 三方合并]
  Store --> UI
  UI --> Widgets[消息组件 / MutationObserver / rAF 合并]
  UI --> Manager[管理页 / 统计 / 分页卡片]
```

- 初始化：[index.js:553](../../index.js#L553) 加载设置、完整 UI、事件和代理桥，启动服务器能力探测与 15 秒核验；随后 [refreshChatState:265](../../index.js#L265) 等待日志恢复、读取服务器、校验时间线、建立观察快照并发布注入。
- 当前楼层：[reconcileMessageSummary:455](../../index.js#L455) → [summarizeMessage:308](../../src/summarizer.js#L308) → [summarizeAutomaticEntry:338](../../src/summarizer.js#L338)。当前 Summary 延迟聚合，完成后启动自动后台补齐。后台 Summary 直接调用 summarizeEntry；CP/Long 仍经过同一实例的串行队列。
- 注入前：[historyInterceptor:398](../../index.js#L398) → [completeBeforeInjection:142](../../src/summarizer.js#L142) → 缺失计划 / 必要时补全 → rolling 发布或冻结窗口历史交接。**校验函数不仅查末尾消息，会反复计算整个聊天来源版本。**
- 持久化：[enqueue:695](../../src/persistence.js#L695) 克隆并计算内容 digest、保留日志；[process:1042](../../src/persistence.js#L1042) 读取远端、保护完整性、处理 revision/冲突、保存并读回。服务器 [POST:225](../../server-plugin/cache-memory-memory/index.mjs#L225) 使用每聊天锁、revision 检查、三方合并和持久化原子替换。
- 多聊天后台：[runChat:100](../../src/background-memory.js#L100) 使用独立 Store、Summarizer、API client 和 Coordinator，不切换前台；每次模型请求及保存前后读回并比对目标完整正文。隔离了数据上下文，但未建立全插件统一的前后台网络优先级。

## 2. 已确认热点、源码与复杂度

记 N 为有效 assistant 楼层数，M 为总消息数，B 为当前正文总字符数，A 为 Swipe 备选总数，S 为 Summary 数，K 为 KEEP 数，D 为持久化记忆总大小，V 为可见消息节点数。复杂度含实际条件；存在已实现索引的路径不笼统归为全表扫描。

| 热点 | 调用位置与实际行为 | 复杂度 / 证据 |
| --- | --- | --- |
| 时间线没有增量缓存 | [utils:55](../../src/utils.js#L55)、[opening-source:15](../../src/opening-source.js#L15)、[MemoryStore.syncMessages:255](../../src/memory-store.js#L255)。每次 flatMap 全聊天；每条重算 identity、fingerprint、归一化内容指纹，并计算 Swipe alternative 身份。fingerprint 内又调用 identity；没有可复用的时间线索引对象。 | O(M+B+A 的身份材料长度)，每次重新分配 entries、relatedMessageIds。追加一条也重建全表。600 层一次 getSummaryEntries：601 次两类指纹、2,042 次 identity。 |
| 注入前重复来源签名 | [summarizer:150](../../src/summarizer.js#L150) 的 sources 同时 chat.map(messageFingerprint) 与 getAssistantMessages，初次构造及 assertActive 重复；[getMissingMemoryPlan:590](../../src/summarizer.js#L590) 再扫描。 | 记忆齐全、不生成模型的单次检查，实测 4 次 getAssistantMessages、6,004 次 messageFingerprint、2,401 次内容指纹、11,765 次 identity（600 层）。跨 await 后的来源复核有正确性用途，不能直接删除。 |
| 只读 Store 重复归一化及完整性扫描 | [MemoryStore.current:184](../../src/memory-store.js#L184) 每读一次都 normalizeStore、Object.assign；[normalizeKeepRegistry:120](../../src/memory-store.js#L120) 每次检查所有 KEEP 字段。[summaryNeedsUpdate:396](../../src/summarizer.js#L396) 的默认查找逐条 current，getChat getter [117](../../src/summarizer.js#L117) 又 chat.some 检查空槽。 | 单次 current 为 O(K) 检查而非全记忆深拷贝；N 条检查可产生 O(NK+NM)，缺失 Summary 的 fallback 另有 O(NS)。600 层 missingPlan 调用 normalizeStore 603 次；齐全注入检查 608 次。优先在一次同步计划中复用 store/chat。 |
| 消息组件 O(VS) 查找 | [ui:1662](../../src/ui.js#L1662) 每次建立全量时间线 Map、查询所有 .mes，再逐节点 Object.keys(summaries).find；[summaryForEntry:15](../../src/memory-store.js#L15) 无直接 ID 时还 Object.values.filter。 | 600 层无变化刷新：601 次 Summary keys 枚举、61 次 values 枚举；每次含 570 条记录。已冻结组件版本相同则 **0 次 widget replaceChildren**，仍有全表查找和版本序列化成本。 |
| promptHistoryFloor 双层扫描 | [history-handoff:69](../../src/history-handoff.js#L69) 先解析完整请求来源，再为每条 entry Object.values(summaries).filter 校验锚点；用于 updateInjection 默认参数和 rolling 注入边界。 | O(B+NS)。600 层约 34 ms。可先按身份、source key、内容指纹建立候选索引，必须保留“唯一且 body-verified、offset 一致”的判定。 |
| 管理页概览重复计划及投影 | [ui:1933](../../src/ui.js#L1933) 清空页面重建；[memoryOverviewStats:137](../../src/ui.js#L137) 多次逐 entry summaryForEntry、健康明细查找；[renderOverview:2179](../../src/ui.js#L2179) 再构建 aggregationPanel、longMemoryControls，各自重扫时间线 / 缺失计划。 | 含 O(NS)、O(N²) 查找和重复投影 / 扫描，600 层概览 JS 约 51 ms。Summary 页已分页 20 条，KEEP / facts 已分页 15 条；CP/Long 列表仍全量卡片，但卡片正文按展开 materialize。不能声称整个管理页毫无分页。 |
| 完整 digest 重算及临时分配 | [memoryContentDigest:817](../../src/memory-store.js#L817) stableClone 排序所有字段、排序 CP/Long、stringify 全记忆、FNV 扫描；[verify:547](../../src/persistence.js#L547)、[sync:438](../../src/persistence.js#L438)、[rememberSnapshot:338](../../src/persistence.js#L338) 重复调用。 | O(D + 字段/列表排序) 时间，O(D) 临时克隆和字符串。无变化、已有备份的单次 native verify 5 次 digest；权威 verify 12 次（独立计数、无 IDB）。不能将异步前后防竞态或恢复副本校验当成无用工作。 |
| 完整快照轮询 | [index:641](../../index.js#L641) 可见页面每 15 秒、focus、visibilitychange 调用 verify；checkingMemory 仅合并该检查入口。[readSillyTavernRemoteStore:1406](../../src/persistence.js#L1406) 原生后端读取整个聊天；权威 read 返回整个 Store。 | 两次无变化 verify 实测读取两次完整远端对象，无 revision-only / ETag 协议。反复读取有当前同步语义，不能仅降频或跳过核验。各入口共享 in-flight 读、轻量版本探测应单独评估。 |
| 前后台只局部隔离 | [completeBeforeInjection:171](../../src/summarizer.js#L171) 先 await queue，之后才检查 automaticBackfill；后台 CP/Long [fillMissingMemories:686](../../src/summarizer.js#L686) 使用 enqueueForCurrentChat。 | 控制 queue 保持未解决 30 ms 时，注入检查始终未完成；释放后才结束。这是排队边界复现，不是实际模型延迟。后台 Summary 直接执行可与当前楼层请求竞争带宽；无全局抢占/优先级。 |

### API、SSE、日志与模块加载

- 已有请求去重：[pendingSummaries:315](../../src/summarizer.js#L315) 按聊天、messageId、assistant 指纹、user 指纹复用 Promise；summarizeEntry 的 inFlight 与 unsavedResponses 另保留生成中/未保存结果；UI [modelListRequests:1080](../../src/ui.js#L1080) 合并同连接模型列表请求。不是“所有请求都重复”。独立后台 client / summarizer 的去重不跨实例。
- [readOpenAISse:59](../../src/api-client.js#L59) 增量 TextDecoder、保留未完成行，支持分块 CRLF、[DONE]、JSON 回退；正常事件不是每轮解析全部聊天。行缓冲通过 regex+slice 消费，大块输入/无换行异常响应可能产生额外扫描或保留；本次没有 SSE 吞吐基准，属于待测候选。
- [api-client:638](../../src/api-client.js#L638) 流式日志累计 liveContent，每块 trace 发送累计文本；[safeLogValue:227](../../src/api-client.js#L227) 递归脱敏，[ui.recordGeneration:822](../../src/ui.js#L822) 和 generationLogText 拼接完整输出。长输出多 chunk 时重复处理累计前缀可能接近二次工作量。日志最多 6 个条目但每条保存 payload/body/output/reasoning，未见字节预算；不能凭静态分析声称已发生内存泄漏。
- [index 静态 imports:16](../../index.js#L16) 立即加载约 280 KB 的 ui.js、115 KB 的 defaults.js（含提示词）、25 KB 的 ensemble-prompts.js，以及分支、导入和后台功能代码。getBackgroundTasks 延迟创建实例，**没有延迟加载代码模块**。设置页 [mountSettings:696](../../src/ui.js#L696) 立即 createConfig，低频管理/工具表单也随之构建。
- 同一聊天后台 Summary 请求前后，[background-memory:111](../../src/background-memory.js#L111) readChecked 会读全正文并 stringify；这是检测目标聊天变化的保护，不应直接删掉。可选权威库保存还同步原生副本、读回两侧。必须单独设计轻量来源版本协议才可能安全减轻开销。
- 服务器 [index.mjs:82](../../server-plugin/cache-memory-memory/index.mjs#L82) 读入完整 JSON 并校验 SHA-256；写入 [164](../../server-plugin/cache-memory-memory/index.mjs#L164) 备份旧 revision、fsync、rename、校验历史并保留 5 份。**没有测量真实服务器磁盘、网络或 fsync 耗时，不建议减少这些保护。**浏览器 content digest 与服务器 SHA-256 是不同协议，不可混用。

### 生命周期与内存边界

- 已有完整清理路径：[onHotUnload:681](../../index.js#L681) abort runtime、解绑 host events、清定时器/rAF、停止后台和 API、释放日志锁；[UI.destroy:3935](../../src/ui.js#L3935) abort 监听、断开两个 observer、取消帧/定时器并移除 DOM。[api-client:489](../../src/api-client.js#L489) 的外部 abort listener、activeControllers 在响应消费后 cleanup；SSE finally 释放 reader lock；[memory-server:12](../../src/memory-server.js#L12) finally 清超时/信号监听。
- 合成 DOM 生命周期确认：100 次原有 Text 节点更新产生 0 次消息重绘；destroy 后 0 个消息组件。document.body 的 wand observer 仍会响应全页面 childList 变化并排队 rAF / 检查菜单，属于较宽的观测范围；chat observer 已过滤 token 变化并在自身 DOM 更新时 disconnect。
- baselines、verifiedBackups、states 等 Map 按聊天保留快照；summaryLinks 按聊天和消息保存来源集合，没有一般性的 LRU；UI modelLists/modelListRequests 也以连接身份保留。已确认“没有显式容量限制”，尚未用长时多聊天 heap 差分证明泄漏。恢复副本和未确认写入不能用任意 LRU 淘汰。
- IndexedDB 已缓存 open Promise、使用事务完成回调并处理 versionchange；update 在单事务中读改写。没有发现“每次读都重新打开 DB”。仍可见快照克隆、重复校验、重复读写的 CPU/分配成本；读回保护保持不变。

## 3. 合成基准与结果

### 条件、数据与限制

本机 Node v24.15.0，darwin arm64 / Apple M5；浏览器 Chrome 158，1200×687，无 CPU 人为限速。统计为单机一次基线运行的中位数，单位 ms；原始 JSON 含 p95、样本数、时间和数据字节数。JIT、GC、后台系统负载会产生波动，不设置未经验证的性能通过阈值。

每档 N=100/300/600：1 个开场白 + N 个 user + N 个 assistant；assistant 正文为 85 段合成剧情；每 5 层含 3 个 Swipe 备选；10% 缺 Summary，另有 5% 同层旧记录；每 5 层 CP、每 25 层 Long，部分缺失；含 KEEP、tombstone、另一设备 revision=42 状态。Store 分别约 149/451/902 KB（UTF-8），聊天含 Swipe 分别约 0.92/2.80/5.62 MB。齐全注入检查另用无缺失版本。

所有模型 client 的 complete 直接抛错；没有模型生成请求。Node 持久化以纯内存远端适配器模拟，保留生产 Coordinator 的校验、三方合并、读前/读后流程。浏览器使用 LocalMemoryStorage 原实现，传入独立数据库名称；成功样本结束后关闭、删除，未打开用户恢复库。没有读取工作区未跟踪目录中的内容。

Node 默认 5 次预热 + 25 次样本；nativeSave 为 3+15。浏览器消息 JS 5+25；管理页 JS 3+15；帧 3+10（无变化消息帧 3+15）；组件构造 1+7。调用计数另用 opt-in loader 注入内存计数，不使用插桩运行的耗时。计数与计时不是浏览器 / Node 的混合性能比值。

### 时间线、注入检查与 Store

| 测量（Node） | 100 层 | 300 层 | 600 层 |
| --- | ---: | ---: | ---: |
| 时间线 getSummaryEntries 构建 | 1.27 | 4.04 | 10.29 |
| 追加一条后 syncMessages（实际仍全量） | 1.27 | 3.86 | 8.94 |
| changedTimelineFloor 来源核验 | 1.36 | 4.05 | 8.85 |
| promptHistoryFloor 边界锚点计算 | 1.93 | 9.94 | 34.18 |
| MemoryStore.current 连读 100 次 | 0.14 | 0.46 | 0.90 |
| current + 单次完整 digest | 0.29 | 0.82 | 1.69 |
| 缺失记忆计划 | 1.57 | 6.78 | 16.57 |
| 注入前检查：已有后台标记、含缺失 | 6.30 | 21.43 | 46.80 |
| 注入前检查：记忆齐全、无需生成 | 6.25 | 20.75 | 44.36 |

注入前指标仅为 completeBeforeInjection；完整 historyInterceptor 还包括宿主 hydrate、rolling refreshSnapshot、promptHistoryFloor、filterCoveredHistory，不能把此表视为所有模式的完整发送延迟。追加测量是现有生产路径的基线，**没有冒充 O(1) 增量实现**。

### 浏览器初始化与 DOM

| 测量（浏览器） | 100 层 | 300 层 | 600 层 |
| --- | ---: | ---: | ---: |
| 真实入口 import 返回 / 同步初始化（合成宿主） | 3.00 | 3.40 | 3.10 |
| 真实入口至注入发布且消息组件挂载（合成宿主） | 34.90 | 89.50 | 181.50 |
| UI 构造、mount、首次消息渲染及 destroy / 强制布局 | 6.90 | 12.40 | 24.90 |
| 消息组件：无变化刷新 JS | 1.50 | 5.30 | 13.40 |
| 消息组件：仅一条 Summary 改变 JS | 1.50 | 5.40 | 13.40 |
| 消息组件：冷重建 + 布局 / 下一 rAF | 8.30 | 13.60 | 30.10 |
| 管理页概览 JS | 8.30 | 24.00 | 50.90 |
| 管理页概览 + 布局 / 下一 rAF | 9.60 | 26.00 | 52.80 |
| 管理页 Summary 首分页 JS | 1.50 | 4.10 | 8.80 |
| 管理页 Long 列表 JS | 1.30 | 3.50 | 7.10 |

真实入口测试执行未修改的 index.js（每档预热 1 次、7 次样本），宿主导出使用明确的合成适配器，服务器能力探测和聊天读取全部 mock，默认恢复库名称也重定向到私有测试库。统计排除了第一次模块加载；**不代表实际 SillyTavern 冷启动、真实网络和整页可交互时间**。另一次本地 UI 模块图首导入观测为 16.60 ms，仅一个样本，不能据此认定模块拆分收益。

Frame 指标包括刷新节拍和强制布局，等待下一 requestAnimationFrame，但不保证已经完成屏幕 paint。它与 JS 样本是独立采样，不能相减得到布局耗时；短操作常接近 8.3 ms 的刷新间隔。

无变化组件刷新中实际 widget replaceChildren 为 0；101/301/601 次 keys 枚举仍存在。因此优先处理重复检索，不先重写已有版本化 DOM 复用机制。

### 持久化、同步与完整性

| 测量 | 100 层 | 300 层 | 600 层 |
| --- | ---: | ---: | ---: |
| 三方合并：两个设备分别修改不同 Summary（Node） | 0.95 | 3.16 | 5.95 |
| 无变化 native verify / 内存远端、无 IDB（Node） | 1.85 | 5.78 | 11.98 |
| 无变化权威 verify / 内存远端、无 IDB（Node） | 4.37 | 13.02 | 26.54 |
| native 保存完整流程 / 内存远端、无 IDB（Node） | 6.09 | 16.89 | 32.62 |
| 独立 IndexedDB 写入 + 读回 + digest 核验（浏览器） | 0.90 | 1.50 | 2.70 |
| 无变化 native verify / mock 远端 + 独立 IDB（浏览器） | 3.10 | 7.20 | 14.70 |

native 保存指标含测试用 Coordinator 创建、activate、单条合成修改、enqueue、flush 以及末尾 digest 断言；**不是单纯网络时间或真实服务器性能**。每次确认 1 次保存、2 次远端读取（写前和读回），没有删校验以降低耗时。多设备测量覆盖 disjoint merge；CAS、冲突、恢复由现有定向回归保护，没有调用线上服务器。

### 调用计数（独立插桩，齐全注入 / 已预热核验）

| 操作 | 100 层 | 300 层 | 600 层 |
| --- | ---: | ---: | ---: |
| 一次时间线的 messageFingerprint / contentFingerprint（各） | 101 | 301 | 601 |
| 一次时间线的 messageIdentity | 342 | 1,022 | 2,042 |
| 一次 missingPlan 的 normalizeStore | 103 | 303 | 603 |
| 一次齐全注入的 getAssistantMessages | 4 | 4 | 4 |
| 一次齐全注入的 messageFingerprint | 1,004 | 3,004 | 6,004 |
| 一次齐全注入的 contentFingerprint | 401 | 1,201 | 2,401 |
| 一次齐全注入的 normalizeStore | 108 | 308 | 608 |
| 一次 native verify 的 digest | 5 | 5 | 5 |
| 一次权威 verify 的 digest | 12 | 12 | 12 |

两次无变化 native verify：每档 2 次完整远端读取；private-IDB 场景同样如此。source/签名复核、备份完整性验证各有用途，计数本身不代表这些检查都可删除。

### 优化前后对照

| 项目 | 优化前 | 优化后 |
| --- | --- | --- |
| 全部上述路径 | 已测，见 JSON 与表格 | 未实施，留待第二阶段同条件复测 |

没有用相同代码的多次重跑作为“优化前后”，没有推断真实模型、网络或移动设备上的改善。

## 4. 下一阶段建议、风险与兼容性

先做 2A，再做 2B；每项独立小提交并同基准复测。阶段一不执行这些生产改动。

| 建议 | 范围 | 风险与兼容性约束 | 必要验证 |
| --- | --- | --- | --- |
| 2A：单次消息渲染建立 record→key、floor→records 索引，复用 entry Map | ui 消息组件路径 | 低。保留 direct ID 优先、同层最新可用 Summary 规则、旧 Swipe 来源、编辑草稿/焦点；不能按楼层猜身份。先做每次调用内索引，不引入跨事件失效问题。 | 同一合成 DOM 的冷 / 无变化 / 单条修改性能、Swipe、容器替换、草稿、禁用；确认 keys 枚举减少且内容不变。 |
| 2B：同次同步扫描复用 chat、store、byFloor；时间线计算一次身份并传给 fingerprint | utils / Store / Summarizer 按小块分开 | 低至中。必须先锁定输出逐字段等价；getChat 空槽检查每次同步操作至少保留一次。不得把单次调用缓存越过 await。 | 100/300/600 entries 完全一致；分支 floorOffset / inheritedThrough、开场、无日期身份、嵌套 swipe_info 改变、编辑/删除/部分历史。 |
| 2C：时间线按脏后缀重算、未变化消息复用指纹 | 后续独立时间线改动 | 中。不能仅凭 chat 数组引用、长度、message 引用判断未变化。ST 可原地修改 mes/swipe_id/extra、替换 swipe_info，缺宿主事件时需可靠回退；跨 await 来源必须复核。 | 明确失效清单、全量参考实现差分，覆盖 Roll、Swipe、插删与导入，冻结注入和交接回归。 |
| 2D：只对私有、不可变快照复用已算 digest | 单次持久化操作内小提交 | 中。首先区分同一 immutable clone 的重算与活 Store 的竞态检测。禁止全局 WeakMap 按可变对象引用缓存，也不改变 digest 字节协议、CAS、revision、备份或读回次数。 | 同步 / 异步中途编辑、相同引用嵌套变动、三方冲突、Tombstones、恢复快照损坏、断网重试与 readback。 |
| 3A：同步入口 in-flight 合并、轻量版本探测、后台优先级 | 单独持久化/服务器/调度评估 | 中至高。当前没有版本探测协议；不能用减少完整性校验、备份、读回、简单减少轮询次数替代设计。读必须按 chatId/epoch/authority 隔离。优先级不能破坏 CP/Long 依赖和提交顺序。 | foreground 与后台竞争、切聊、取消、不同设备并发、409、缺记录、失败恢复；另建 mock 延迟实验。 |
| 3B：低频管理 / 导入 / 分支 / 后台 UI 模块按需加载 | 单独 UI/模块提交 | 中。ui、summarizer、defaults、API 有共享依赖环；先分离纯展示与事件入口，保持已保存提示词/配置不变；确保首开和动态导入失败可恢复。 | 启用/禁用、热重载、首次与重复打开各 tab、消息组件不依赖管理模块加载、首开耗时复测。 |

阶段三另评估管理概览统计共享、CP/Long 分页及日志累计文本增量展示；本次没有证明“需要立即上虚拟列表”或“模块拆分一定更快”。不新增依赖，不迁移数据库，不重建旧记忆。

## 5. 最小必要验证

### 静态语法检查

`npm run check` 通过。审计 .mjs 文件另外执行 node --check，Python 夹具检查语法；不修改原 package scripts。

### 定向既有测试

`node --test test/summary-identity.test.js test/timeline-background.test.js test/message-ui.test.js test/persistence.test.js test/local-memory-storage.test.js test/server-memory-integrity.test.js test/request-integrity.test.js`：**44 通过，0 失败 / 跳过**。没有运行无关全套测试。

### 合成性能夹具断言

- 各档来源边界正确；completeBeforeInjection 齐全数据 remaining=0，模型 complete 从未被调用。
- 基准前后合成 Store 的 content digest 一致；多设备独立编辑三方合并无冲突。
- native 保存仍 1 次 save + 2 次 read；服务器读回和当前内容 digest 相同。
- 30 ms 队列 gate 未释放时注入未完成，释放后完成。
- DOM token 100 次变动无消息重绘；destroy 后无组件。
- 独立 IndexedDB 写入/读回 digest 一致，核验为 confirmed，测试数据库关闭并删除。
- 真实 index 初始化合成适配器每次只请求能力探测和 mock chat read，消息组件挂载且注入发布，随后 onHotUnload。

### 已有浏览器夹具差异（未修改）

`test/ui-message-fixture.html` 前 10 项通过；“合并宿主变动，无自触发重绘循环”断言失败（catch 将同一失败重复列出）。该断言要求 `firstRenders >= 1`，但 ui.js 当前明确过滤仅 Text 的 childList / characterData 变化。隔离复现：100 次 textContent 更新，首次/后续观察均为 **0 次** render，组件数 1；禁用组件数 0，重启 1，destroy 后 0。因此记录为“旧断言下界与当前 token 过滤行为不一致”，**不能称整份浏览器夹具通过**；后续主题/窄屏断言因提前退出未执行。本阶段不顺手修改既有测试或生产代码。

### 测量局限

没有真实 ST 服务端、模型、网络 RTT、磁盘 fsync、移动设备、跨真实设备测试；没有长时 heap 差分或全生命周期 heap 泄漏证明；未单测 SSE 吞吐与日志增长。初始化是原入口配合成宿主，不冒充真实用户环境。重跑和 CPU/GC 波动会改变数值，阶段二必须用同脚本和同数据做前后对照。

## 6. 修改文件、风险和复现

本阶段风险：新增工具仅手动执行，无生产 import，无新第三方依赖，无数据库迁移，插件版本保持 v1.27.44。loopback server 只开放源码/指定夹具；测试页不连接真实 ST、代理或第三方模型。原有未跟踪目录保持原样，不纳入提交。

文件清单：

- `REPORT.md`：架构、证据、基线、风险、阶段边界。
- `fixture.mjs`：确定性的合成数据与统计工具。
- `node.mjs`、`count-loader.mjs`：Node 基准与独立计数。
- `browser.html`、`browser.mjs`：真实 DOM / 私有 IDB 基准。
- `boot.html`、`boot.mjs`、`host-script.mjs`、`host-extensions.mjs`：原 index.js 的合成宿主初始化测量。
- `serve.py`：仅 loopback 的白名单只读源码 / 夹具服务器，以及合成宿主路由。
- `node-baseline.json`、`browser-baseline.json`、`boot-baseline.json`、`call-counts.json`：优化前原始统计。插桩文件中的耗时不用于报告比较。

在仓库根目录执行：

```sh
node audit/performance/node.mjs
node --experimental-loader ./audit/performance/count-loader.mjs audit/performance/node.mjs
python3 audit/performance/serve.py
```

使用独立浏览器 profile/context 打开 `http://127.0.0.1:8765/audit/performance/browser.html`，在控制台执行 `await runAudit()`；在 `boot.html?floors=100`（然后分别 300、600）执行 `await runBootAudit()`。每次 boot 重跑先刷新页面，避免 ES 模块缓存导致 onActivate 不再执行。浏览器 frame 类指标需前台标签页；测试后停止服务器。合成 host 请求在页面内 mock，不能将该适配器当成实际 ST 服务。
