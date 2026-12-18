# dsh-redo-ledger · 重做台账

一个 **DeepSeek Harness（DSH）宿主命令插件**，面向长任务中的“方案被否后整版重做”：
把**验收清单、被否决尝试的反馈、重点阶段标记**记成可按会话恢复的台账；用户明确要求重做时，向模型发送一张紧凑的重做提示。

当前版本 **v0.1.0**，Host-only，无 Web UI，无额外依赖，不发起网络请求。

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
/redo-ledger redo [反馈]
```

典型流程：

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
- `redo` 记录一次被用户否决的尝试（反馈可空），重置验收项的勾选状态，并向模型发送重做提示。
- `pin on/off` 记录“重点阶段”标记。**v0.1 只记录和显示，不会阻止 DSH 自带压缩。**
- `redo` **不删除、不摘要、不替换**任何历史消息，也不自行生成“对齐视图”；它只是显式重做请求 + 台账卡片。这符合当前方案中“默认保留原文”的结论。

### 状态放在哪里

不新建 Session 事件类型，不落额外 JSON，不写工作区文件。状态直接由本会话的
`command/run` 记录折叠出来，因此：

- 配置、重启、恢复会话后仍在；
- fork 出来的会话会继承已有台账；
- 没有隐藏状态或后台 LLM 调用。

实现入口在 [index.js](index.js)，纯规则在 [ledger.js](ledger.js)，测试在 [test/ledger.test.mjs](test/ledger.test.mjs)。

## 尚未实现

这个 v0.1 是**台账 + 显式重做提示**，不是完整 v0.6 的执行器：

- 不自动检测 token 压力，不自动压缩或替换上下文；
- 不自动对多版废案做 LLM 对齐视图，不按重要度跨阶段排序；
- `pin` 不会阻止 DSH 的 compaction，也不会自动改写上下文；
- 没有 Web UI、没有工作区快照、没有多 agent 管理。

这些在 [DESIGN.md](DESIGN.md) 的“差距”里逐项列明。请不要把 v0.1 当成“自动动态清除上下文”插件。
v0.6 的实现规格另见 [V0.6-SPEC.md](V0.6-SPEC.md)——那是待实现规格，不是已交付功能。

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

要求：DSH `^0.3.0-rc.3`。插件只用 `commands` 服务。

## 测试

```powershell
node test/ledger.test.mjs
```

测试覆盖阶段/验收/重点/作废状态机、从 command/run 折叠、重做提示，以及命令处理函数对 `agent.followup()` 的调用。

## 与已有工作的关系

不是原创概念。DSH 社区已有上下文删除/恢复、按轮 fork、自动压缩检查点、`clear_mind` 等插件；在发布前请阅读 [DESIGN.md](DESIGN.md) 的 prior-art 段落。本插件只做一个较窄的、以**显式重做**为中心的台账流程。

MIT License。
