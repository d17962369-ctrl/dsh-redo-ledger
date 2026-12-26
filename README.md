# dsh-redo-ledger · 重做台账

一个 **DeepSeek Harness（DSH）宿主命令插件**，面向长任务中的“方案被否后整版重做”：
把**验收清单、被否决尝试的反馈、重点阶段标记**记成可按会话恢复的台账；用户明确要求重做时，向模型发送一张紧凑的重做提示。

当前版本 **v0.6.0-alpha.20**，Host 插件 + DSH Web 客户端只读面板，无额外依赖。**默认开启**：本会话出现第一条用户消息后会自动建立阶段 #1「当前阶段」，不需要先发 `/redo-ledger stage` 才能开始。v0.6 alpha 已有旧阶段归档压缩：
可在 `/redo-ledger compact` 手动触发，也可由 `agent/pre-step` 在超过压力阈值时自动触发。`restore` 默认创建压缩前的精确回滚分支，`--text` 是文本级回退。

### 信息架构：全文存日志，上下文默认看归档

1. **全文永不删除**：历史消息、工具输出和 compaction 摘要都留在 append-only 会话日志里。
2. **模型默认只读当前 surface**：已验收旧阶段在 surface 上被替换为对齐归档（视图 + 原样追加的验收清单/永久约束）；最新废案、当前阶段仍保留原文。
3. **上下文统计只看当前 surface**：`tokenMeter.measure(session)` / `contextPressure(session)` 不计被替换到日志里的原文；日志大小不是上下文占用。
4. **需要查证时手动 restore**：默认 `sessionController.fork` 从压缩前 seq 切出精确全史分支，原压缩会话不变；`--text` 是在当前会话把 checkpoint 换回一条原文文本消息的应急回退。
5. **模型拿不准时可按需回查原文**：调用只读工具 `redo_ledger_recall`，按阶段、废案编号、关键词或 seq 范围读取 append-only 日志中的原文片段。它不把全文默认拼回上下文；插件也不会自动判断“拿不准”并强制调用，模型需主动使用。

### 右侧只读 UI（alpha.20：阶段概括优先 + 全屏方案地图）

客户端文件 [client.js](client.js) 通过 `window.__ModuleLoader__` 加载，注册到 DSH 自带的会话面板：
`conversation.session.panel.section` / `id: redo-ledger-context` / `order: 60`，标题「重做台账 · 对齐上下文」。
点击会话标题栏的**会话面板**按钮即可在右侧查看；加载插件后需要完整刷新/重载以加载客户端 bundle。

面板包含：

- **上下文概览卡**：surface 节点数、归档 checkpoint 数，说明“当前只发 surface，原文仍在日志”；
- **阶段卡片**：与子代理/任务卡相同的两段式结构——`cardTop` 身份区（badge、阶段名和**这个阶段实际交付的概括**）+ 22px `cardBar` 状态条（状态点、当前/已验收状态）；采用 DSH 的 `--dsw-*` 颜色 token，当前阶段高亮、已验收 badge 用主题色；
- 阶段概括由浏览器端从该阶段最后一条 assistant 交付回答中取首段并截断（最多 420 字符，不调用 LLM），只展示“做了什么”，不把验收步骤、废案反馈、归档过程混进正文；
- 点击阶段卡片先看到「这个阶段做了什么」；若要看验收备注、验收清单、被否尝试 feedback 或「对齐归档 checkpoint（点击展开范围）」，再点二级开关「查看详细过程（验收清单、被否尝试、归档）」；
- 永久硬约束（若有）与错误框架：原文证据优先，未写出的原因标「未判定」，禁止补造；需要精确原文时提示用 `redo_ledger_recall`。
- **全屏方案地图**：右栏顶部有「方案地图 ↗」按钮，每张阶段卡右上角有「详情」按钮。阶段**自上而下**排列并整体居中；每个阶段上方是正确方案卡片，下方是该阶段的错误方案卡片。每张卡片带全局 **轨迹编号（轨迹 #n）**；所有方案（旧尝试 + 每阶段正确/当前方案）按轨迹顺序**从 #1 到 #N 首尾相连**：同阶段相邻废案用水平线相连，最后一次废案经直角折线回到本阶段正确方案，再经折线进入下一阶段的首个方案；没有废案的相邻阶段才直接以竖直线相连。正确方案卡展示“这个阶段做了什么”的概括，错误方案卡展示用户反馈的“错误原因”。点卡片右下角的展开图标依次切换：① 已对齐的「用户的对话与你的产出」→ ② 原版未对齐的 append-only 上下文（带 seq 与来源）→ ③ 收起。地图覆盖层阻止点击穿透 DSH 面板的“点外关闭”，支持滚轮滚动、拖动滚动条，以及**在空白处按住鼠标左键拖动平移**（卡片/按钮上的点击仍用于展开详情）；「← 返回台账」移到左上标题旁，并给覆盖层加 `-webkit-app-region:no-drag`，避免落在 Electron 标题栏拖拽区/窗口关闭按钮旁。从某阶段的「详情」进入时，会自动将该阶段整组滚动到屏幕正中心；从顶部按钮进入时以当前选中的阶段为中心。方案地图只读事件窗口，不写日志、不改 surface。

面板**只读**：通过 `ctx.sessions.binding(sessionId).eventSource` + `useSyncExternalStore` 订阅事件窗口，
在浏览器里重放 `command/run` 台账和 surface `append/replace`，不写事件、不发命令、不改摘要。

## 它真实实现了什么

命令：`/redo-ledger`（中间是连字符）

```text
/redo-ledger help
/redo-ledger status
/redo-ledger stage <阶段名>
/redo-ledger check <验收要求>
/redo-ledger tick <序号>
/redo-ledger untick <序号>
/redo-ledger accept [备注]
/redo-ledger pin [on|off]
/redo-ledger importance <low|normal|high>
/redo-ledger invariant <要求原文>
/redo-ledger redo [反馈]
/redo-ledger compact [--dry-run] [--force] [--mechanical]
/redo-ledger restore <阶段编号> [--text]
```

典型流程（默认已自动建立阶段；下面的 `stage` 只是给自动阶段命名的可选写法。若想从一开始就用自定义名字，可在任何 check/redo 之前发 `stage`；已有记录后需先 `accept` 才能开始新阶段）：

```text
/redo-ledger stage 切换 Runbook
/redo-ledger check 开写前必须停正向复制并校正全部序列
/redo-ledger check 写停不得超过同一 T0 的 30 分钟硬上限
/redo-ledger check RPO ≤ 1 分钟，不丢已确认订单

/redo-ledger redo 上次方案仍然先开写后校序列
    → 记录第 1 次作废；发出重做提示

/redo-ledger tick 1
/redo-ledger tick 2
/redo-ledger tick 3
/redo-ledger accept 2026-12-18 用户验收通过
/redo-ledger stage 切换后观察
/redo-ledger pin on
```

### 规则

- `check` 添加一条可判定的验收要求；`tick` / `untick` 勾选。
- `accept` 只有在**至少有一条验收项且全部已勾选**时才能通过。
- `accept` 后阶段已验收；`stage <新名字>` 才能开始下一阶段。
- **默认开启**：会话的第一条普通用户消息会自动成为阶段 #1「当前阶段」的起点，直接 `check` / `redo` 即可，不需要先发 `stage`。如果这个自动阶段还是空的（没有 check，也没有 redo），`stage <名称>` 会把它改名并保留起点；若已有记录，则不再允许改名，需先 `accept`。
- `redo` 记录一次被用户否决的尝试（反馈可空），重置验收项的勾选状态，并向模型发送重做提示。
- `pin on/off` 记录“重点阶段”保护：pin 阶段不会进入本插件的自动/手动压缩候选；但不会阻止 DSH 自带 compaction。
- `importance <low|normal|high>` 手动设置阶段重要度；压缩候选按 low → normal → high 排序，pin 仍是独立的硬保护。
- `invariant <要求原文>` 记录永久硬约束（不依赖阶段，不参与摘要）；`compact` 的每条归档都会原样重申它。
- 未手动设置时，若**后续阶段**的验收清单、验收备注或废案反馈提到了本阶段名称或编号（如 `认证方案`、`#1`），
  会自动把本阶段重要度保守提升为 `high`；用户手动设置的值永远优先。
- `redo` **不删除、不摘要、不替换**任何历史消息，也不自行生成“对齐视图”；它只是显式重做请求 + 台账卡片。这符合当前方案中“默认保留原文”的结论。

### v0.6 alpha：阶段归档压缩（手动与自动）

前提：有一个**已验收的旧阶段**，它在历史中有 >=3 次 `redo` 记录、没有 `pin`，并且不是当前阶段。

```text
/redo-ledger compact --dry-run  报告压力、阈值和候选，不写任何东西
/redo-ledger compact            只有超过阈值（默认 contextWindow 的 80%）才压
/redo-ledger compact --force    无视阈值，手动压一个候选（用于验证）
/redo-ledger compact --mechanical  不调用 LLM，生成确定性的旧回答丢弃基线（masking baseline）
```

自动触发：插件在 `agent/pre-step` 检查 `tokenMeter.measure(session).totalTokens`；如果超过
`contextWindow * thresholdRatio`（默认 0.8）并且存在合格旧阶段，就在进入该步前执行同一次压缩。
`auto: false` 可关闭自动触发，`thresholdRatio` 是 cordis 配置项。
`minSavingRatio`（默认 0.10）是写入压缩前要求的最低预估节省比例；达不到就跳过并报告。该门槛是
本实现的保守设置，不是文献效应量。

并发保护：若会话日志里存在未闭合的 `compaction/start`（本插件或 DSH 自带 compaction），
会拒绝再启动一次压缩，等它闭合；生成对齐视图前记录 surface 快照，异步生成期间
surface 若发生变化就放弃这次替换，不写事务事件。

执行时，插件会：

1. 读取该阶段**较早废案区段**的原始对话：从 `stage` 命令到**最新一次 `redo` 命令**之前，用 user / assistant 文本；
   最新一次 `redo` 之后的内容（最新回答、验收上下文）留在原 surface 上，不进入归档输入；
2. 尝试调用 `ctx.llm.stream()` 生成“阶段对齐视图”；如果无路由或调用失败，会退化为
   **机械归档**（仅列用户反馈，并在输出中明确标 mechanical；清单仍由归档原样附录保留）；
3. 通过 Session 的公开事件词汇执行自己的 compaction 事务：
   `compaction/start → compaction/summary → user/message(surface replace) → compaction/end`；
4. 用新归档替换**较早废案的 surface 段**；**最新一次尝试的全文及之后的所有节点原样保留**；
5. 打印压缩前后 `totalTokens`，并标注 `(llm)` 或 `(mechanical)`。

对齐视图 prompt v3（`VIEW_PROMPT_VERSION=3`）强制的规则：

- 每个“违”或“共同错误”必须附 `证据：用户反馈第 N 条：…` 或 `证据：验收清单第 N 条：…`；
  找不到直接证据时只能标“未判定”，不得编造证据。
- 验收清单不交给 LLM 改写：`buildChecklistAppendix()` 把阶段 `checks` 原文作为独立附录
  强制追加到每条 checkpoint（对齐视图末尾），并注明“与视图冲突时以清单原文为准”。
- 每个结论带 `适用：<版本/范围>` 与 `前提/例外：<原文条件>`，必须保留原文的时间、数字、否定词和限定语；
  最后一节固定为「适用边界与未判定」。
- 永久硬约束用独立命令记录，`buildInvariantsAppendix()` 原样追加到每条 checkpoint 末尾（不是模型摘要）。
  旧版本生成的视图缓存因 `promptVersion` 不是 3 会自动失效。

文献来源、采用了什么/没采用什么，见 [LITERATURE.md](LITERATURE.md)。这些是设计启发，
不等于已经证明本插件有效；真实对照结果仍以实验记录为准。

阶段收口：`accept` 成功且该阶段有 >=3 次废案时，会当场尝试生成并缓存对齐视图到
`$DSH_HOME/redo-ledger/views/<session>/<stage>.json`。`compact` 优先读取该缓存；
缓存缺失、损坏或 start/accepted 边界不匹配时重新生成。缓存是派生数据，不替代 command/run 台账。

它**不调用** `ctx.compaction.compactRegion` 的自动摘要（它不能注入自定义视图），而是遵守
同一套 compaction 事件契约直接 append；`compaction/summary` 记录 provider/model/usage。
所有被替换的原文仍在 append-only 日志中。

### restore：精确回滚分支与文本回退

默认 `/redo-ledger restore <阶段编号>` 调用 DSH 的 `sessionController.fork`，从
**compact 命令之前**的 seq 切出一个普通新会话分支：逐条消息、角色、工具输出、台账命令记录
都精确保留，而当前会话不变。命令返回新分支的 `sessionId`，之后在会话列表打开它继续即可。

- 真实测试：对阶段 #1 调用后创建了 `session-34f1baa1-e306-4184-8fcd-55d5de04a39b`
  （从 `compact --force` 命令之前切出，72 条事件，0 个 compaction 事件）。
- `/redo-ledger restore <阶段编号> --text` 是回退方案：把当前 checkpoint 替换为一条
  `shadowedSeqs` 对应的 user/assistant 文本消息（不还原角色/顺序/工具输出），当前会话立即变化。
- fork 的精确分支需要 DSH 的 `sessionController` 服务；没有该服务或 fork 失败时自动退回文本级恢复并说明原因。

**尚未实现：**

- 自动重要度目前只是后续阶段文本的名称/编号引用启发式，尚没有完整的依赖图、未解决依赖或“已被取代”判定；
  与官方 compaction 已共享“未闭合事务”锁与 surface 快照保护，但还没有用它自己的 API 做更深的互斥/恢复协调；
- 机械归档不是语义槽位对齐，只能作为无 LLM 时的 fallback。

详见 [V0.6-SPEC.md](V0.6-SPEC.md)。

### 按需回查原文工具 `redo_ledger_recall`

这是普通 agent 工具（不是 slash 命令；模型在需要精确原文时主动调用），不改 session、不改 surface：

```json
{"stage": 2}                         // 只列可回查的原文段、范围与反馈
{"stage": 2, "attempt": 1}           // 读第 1 个被否尝试的原文
{"stage": 2, "query": "回退 05:00"}    // 按关键词回查，最多 6 条命中
{"stage": 2, "startSeq": 34, "endSeq": 45}  // 回查指定原文 seq 区间
{"query": "只读点验"}                  // 不给 stage：在全会话各阶段原文中检索，命中带阶段/尝试归属
```

`stage` 可填编号（建议）或阶段名。返回的清单会显示每个尝试的 seq 范围、反馈、消息数和字符数；
原文以 `【seq 42 · ASSISTANT】…` 形式返回，跳过摘要 checkpoint。单次最多 8000 字符，超限会截断并提示缩小范围。
每个 `/redo-ledger` 新生成的归档 checkpoint 都带一段简短使用提示。

alpha.10 起，`query` 的每个命中都会标注归属：`尝试 #n（被第 n 次 redo 否决，旧尝试）` 或
`最后一次 redo 之后至阶段结束（最终段）`。如果同一关键词命中了多个历史段，工具会额外警告：
被否尝试是旧稿，问最终/当前方案时优先最终段；只有明确问旧版本时才用对应旧尝试。模型仍需
结合命中的上下文判断，不能按第一条命中直接采用。

alpha.11 起，`stage` 可省略但必须带 `query`：会在该会话的 append-only 全文日志（所有已登记阶段）
中检索；每条命中同时标注 `阶段 #n「…」`、seq、角色和所属尝试/最终段。若归档连阶段都无法确定，
模型可以先只传 query 搜索全阶段，再按命中结果回到 stage + seq 范围细查。

alpha.12 起，`query` 字面匹配 0 条时**自动启动有界模糊匹配**：忽略大小写与标点，用编辑距离的
滑动窗口找最相近片段（规范化查询长度 3–40；相似度阈值 60%），返回候选并标注 `近似 NN%`。
例如搜“只读点检”可以找到原文“只读点验”。模糊只是检索候选，不是语义改写；结果会明确标注
“近似候选，不是字面命中”，仍需模型核对阶段/尝试归属和上下文。字面有命中时不会混入模糊结果；
长度不足 3 或相似度不足的查询仍返回没有命中。

alpha.9 真实调用验证（2026-12-21）：在测试分支 `session-34f1baa1-e306-4184-8fcd-55d5de04a39b` 中，
模型先调用 `redo_ledger_recall(stage=1, attempt=1)`，返回该段 0 条（这个测试分支在第一次
`redo` 前没有 assistant 回答，不是工具报错）；再调用 `attempt=2`，返回 3 条原文（USER seq 34、35，
ASSISTANT seq 37）并正确引出原 assistant 回答开头。证明真实 root agent 已注册该工具，且能读取
已被 surface 替换到 append-only 日志里的原文。

### 真实会话 smoke test（2026-12-18）

在 DSH 0.3.0-rc.3 的测试会话里，通过真实输入命令完成了：stage → check → 3 次 redo → tick → accept → stage 2 → compact --force。

- 第 1 次：`25518 → 23290 tokens`，7 个 surface 节点替换为 1 条归档（LLM 视图生成失败时降级为 `mechanical`）。
- 第 2 次：`24557 → 23631 tokens`，6 个 surface 节点替换为 1 条 `llm` 对齐视图（provider=deepseek-account, model=deepseek-flash）。
- 会话日志出现完整的 `compaction/start → compaction/summary → user/message(compact-checkpoint) → compaction/end` 事务；原文仍保存在日志。
- 自动触发实测：临时把 `thresholdRatio` 设为 0.01 后，在普通用户消息的 `agent/pre-step` 里触发第三次压缩（事务 seq 286–289，包含 31 个被遮蔽的 surface 节点）；之后恢复默认配置。

修复过的真实缺陷：command/run 已包含当前命令时被重复应用；一次压缩后，系统提示刷新/旧摘要占高位 seq 导致 numeric seq 范围选错。当前实现排除系统消息和旧 checkpoint，并要求所选节点在 surface 中连续。

这验证了**手动压缩与自动 pre-step 触发的链路真实可执行**。Round 14 的匿名盲评（每臂 3 份、2 名评审）中，旧对齐视图 7.33/9，全史 7.67/9；Round 15 加上 prompt v2 证据规则与验收清单附录后仍为 7.00 vs 全史 8.00，没有测出质量提升。Round 16 测 alpha.8（prompt v3 + 不变量 + 机械基线），之后把评审从 2 名追加到 5 名以降低噪声：alpha.8 **7.80**、机械归档 **5.20**、全史 **7.93**；归档压缩约 80.6%。alpha.8 与全史在噪声内基本打平，机械基线明显更低。详见 `../experiments/context-rewind-pilot/round16-alpha8-effect/report.md`。

### 状态放在哪里

不新建 Session 事件类型，不写工作区文件。台账状态直接由本会话的
`command/run` 记录折叠出来；对齐视图另存为 `$DSH_HOME/redo-ledger/views/` 下的派生缓存
（丢失可重建）。因此：

- 配置、重启、恢复会话后仍在；
- fork 出来的会话会继承已有台账；
- 除了对齐视图生成所需的模型调用（手动 compact 或自动 pre-step 触发），没有隐藏调用。

实现入口在 [index.js](index.js)，台账规则在 [ledger.js](ledger.js)，v0.6 alpha
选择/转录/提示在 [v06.js](v06.js)，按需回查在 [recall.js](recall.js)。

## 仍未完成（相对于完整 v0.6）

完整的依赖与取代关系重要度判定、独立 Web 页面、工作区快照、多 agent 管理仍未实现（目前 UI 为会话面板内的只读 section 加全屏方案地图 overlay）。**请不要把这版当成完整 v0.6，更不是自动
动态清除上下文插件。** 后续计划见 [DESIGN.md](DESIGN.md) 与 [V0.6-SPEC.md](V0.6-SPEC.md)。

## 安装（DSH 0.3.0-rc.3）

从本地目录安装（开发时）：

```powershell
dsh plugin --profile desktop add "link:<绝对路径>\dsh-redo-ledger"
```

或发布后从 GitHub 安装：

```powershell
dsh plugin --profile desktop add github:d17962369-ctrl/dsh-redo-ledger
```

也可以在 DSH 的 **Plugins → Add plugin** 里添加仓库或本地目录。安装/重载后，新开一个会话，在输入框里输入 `/redo-ledger help`。

要求：DSH `^0.3.0-rc.3`。插件使用 `commands`、`agents` 与 agent 的 tool registry 注册回查工具。

## 测试

```powershell
cmd /c npm test
```

测试覆盖阶段/验收/重点/作废状态机、从 command/run 折叠、重做提示、候选过滤、阶段选择与
surface 范围、较早废案选区、对齐 prompt、视图缓存、阶段收口预生成，以及用模拟 Session
验证自定义 compaction 事务的顺序与字段、fork 恢复与文本回退、invariant 原文附录与
`--mechanical` 基线、`redo_ledger_recall` 的选段/查询/边界与多版本归属标注、全阶段 query、模糊回退。当前共 **43 项通过**。

## 与已有工作的关系

不是原创概念。DSH 社区已有上下文删除/恢复、按轮 fork、自动压缩检查点、`clear_mind` 等插件；在发布前请阅读 [DESIGN.md](DESIGN.md) 的 prior-art 段落。本插件只做一个较窄的、以**显式重做**为中心的台账流程。

## 功能详述

### 1. 显式重做台账

`/redo-ledger` 提供 `stage`、`check`、`tick`、`untick`、`accept`、`redo`、`pin`、`importance`、`invariant`、`status` 与 `help`。`redo` 记录一次被否尝试，向模型发送当前阶段、历次废案反馈、生效验收清单和执行约束；它本身不删除、不摘要、不改写历史。

### 2. 对齐归档压缩

手动入口是 `/redo-ledger compact [--dry-run] [--force] [--mechanical]`；自动入口在 `agent/pre-step` 检查 `tokenMeter.measure(session).totalTokens` 是否超过 `contextWindow * thresholdRatio`（默认 0.8），有合格旧阶段时在下一步前压缩。

- 候选：已验收、废案 ≥3、未 `pin`、非当前阶段；按重要度排序。
- 粒度：**只替换最新一次尝试之前的较早废案**，最新一次尝试、当前阶段、验收上下文保留原文。
- 阶段收口：`accept` 且废案 ≥3 时提前生成并缓存对齐视图；缓存带 `startSeq/acceptedSeq` 校验。
- LLM 对齐视图要求保留证据、适用边界与未判定；失败时可退化到明确标记的 `mechanical` 机械归档，`--mechanical` 可显式走零 LLM 基线。
- 默认要求至少 10% 的预估节省（`minSavingRatio` 可配），否则不替换。
- 使用公开的 `compaction/start → compaction/summary → user/message replace → compaction/end` 事务；有未闭合事务锁和异步生成期间的 surface 快照保护。
- 所有被替换原文一直保留在 append-only 日志中。

### 3. 按需回查原文 `redo_ledger_recall`

模型认为归档信息不足时主动调用的只读 agent 工具，不改会话、surface 或台账：

- `{"stage":1}`：查看该阶段每次尝试和最终段的 seq 范围、消息数、字符数、feedback。
- `{"stage":1,"attempt":2}`：读被第 2 次 redo 否决的尝试原文。
- `{"stage":1,"startSeq":28,"endSeq":39}`：读指定 seq 区间（含端点）。
- `{"stage":1,"query":"关键词"}`：在该阶段原文内检索；先字面匹配，0 条时自动用有界编辑距离近似匹配并标 `近似 NN%`。
- `{"query":"只读点验"}`：省略 `stage`，一次检索**当前会话所有已登记阶段的原文**。

命中会带阶段、尝试/最终段（旧稿或最终候选）、seq、角色；多段同时命中时工具会提示按上下文选择。单次返回上限约 8,000 字符；模糊回退不做语义搜索或同义词扩展。

### 4. 恢复

- `/redo-ledger restore <阶段编号>`：默认调用 `sessionController.fork`，从 compact 命令前切出**精确全史分支**，逐条保留消息、工具输出和命令记录；原压缩会话不变。
- `/redo-ledger restore <阶段编号> --text`：在当前会话把 checkpoint 换成一条拼回的原文文本消息。
- 两种方式都不删除原日志或原 compaction 事件。

### 5. 实测与当前边界

- 43 项测试通过；在真实 DSH 会话验证了手动/自动压缩、`restore`、按需 recall，以及被压缩后模型**自主**调用 `redo_ledger_recall`。
- Round 16 五名评审匿名盲评：alpha.8 对齐归档 7.80、全史 7.93、机械基线 5.20；归档相对全史在噪声内基本打平，主要价值是压缩上下文（约 80.6%）。
- D4 长对话 recall 对照：无回查 0/4，有回查 4/4。
- 仍是 alpha：没有自动检测摘要错误并自动回查、没有完整依赖图/取代关系判定，模糊回退只做字面近似。

## 参考文献

以下论文用于提出假设和设计取舍，不代表本插件复现论文效果；逐项取舍见 [LITERATURE.md](LITERATURE.md)。

1. *What Compression Preserves: Instruction Survival in Long-Horizon LLM Agents*（NeurIPS 2026 FAST Workshop poster）— 启发早期约束被重复更稳，对应 `invariant` 与归档末尾重申。  
   https://neurips.cc/virtual/2026/loc/paris/176245
2. *When Summaries Distort Decisions: Information Fidelity in LLM-Compressed Financial Analysis*（EMNLP 2026 Industry）— 启发摘要可能丢掉限定条件，对应 prompt v3 的「适用 / 前提与例外」。  
   https://aclanthology.org/2026.emnlp-industry.232/
3. *The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management*（arXiv:2508.21433）— 启发要有零 LLM 的简单基线，对应 `compact --mechanical`。  
   https://arxiv.org/abs/2508.21433
4. *HiAgent: Hierarchical Working Memory Management for Solving Long-Horizon Agent Tasks with Large Language Model*（ACL 2025）— 启发按阶段组织记忆边界。  
   https://aclanthology.org/2025.acl-long.1575/
5. RECOMP（ICLR 2024）— 启发压缩只在有增益时加入，对应最低 10% 预估节省门槛。  
   https://proceedings.iclr.cc/paper_files/paper/2024/hash/bda88ed2892f5e61c9a9bf215c566913-Abstract-Conference.html
6. *Lost in the Middle: How Language Models Use Long Contexts*（TACL 2024）— 启发把清单与永久约束作为原文附录放在摘要之后。  
   https://aclanthology.org/2024.tacl-1.9/
7. *Prompt Compression for LLMs: A Survey*（NAACL 2025）— 背景与替代方案参考。  
   https://aclanthology.org/2025.naacl-long.368/
8. *A Survey on the Memory Mechanism of LLM-based Agents*（ACM TOIS 2025）— 背景参考。  
   https://dl.acm.org/doi/full/10.1145/3748302

MIT License。
