# 设计说明与差距

## 来源

本插件从一份关于“长任务多次方案被否后如何保留有效上下文”的实验性方案（v0.6 阶段边界对齐修订）落地。
实验的关键结论是：

- n=5 个废案时，全留 8.0 > 同位置对齐 7.0 > 只留最新 5.0；
- “成功案例 + 分点负面”在交接任务中 8.0，接近全史 8.5，明显好于“一句话”6.5 或“只有成功”6.0；
- 因此默认保留原文，不要一被否就清除。

这些只是小样本实验，不是定律。

## v0.1 映射

| v0.6 概念 | 本插件 | 状态 |
|---|---|---|
| 改改 vs 整版作废 | 用户自己决定是否输入 `/redo-ledger redo` | 手动 |
| 验收清单 | `check` / `tick` / `accept` | 已实现 |
| 失败尝试记录 | `redo` 追加一条反馈并计数 | 已实现（只存用户反馈，不存自动对齐） |
| 重点阶段 | `pin on/off` | 只记录，不阻断压缩 |
| 最新反馈 | 存在当前阶段 attempts 和重做提示里 | 已实现 |
| 默认保留上下文 | 插件从不删除/替换消息 | 已实现 |
| 阶段收口生成对齐视图 | 无 | 未实现 |
| token 预算检测/按重要度跨阶段压缩 | 无 | 未实现 |
| 用户验收/失败卡生命周期 | 简化为阶段 accepted 布尔值 | 部分实现 |
| Web UI / 工作区快照 / 多 agent | 无 | 未实现 |

## 关键设计

### 为什么状态来自 command/run

DSH 的 session log 是唯一真源。第三方插件不应写新的事件类型（未知类型会让会话无法重开），也不应把状态偷偷放在内存里。
`/redo-ledger` 命令本身会追加 `command/run` 事件，带 `name` 和原样 `args`；本插件只读这些记录并确定性重放，因此状态随会话持久化、fork 继承，且不需要新事件/数据库。

这条方案也有代价：命令参数留在日志里；状态折叠需要读会话事件（v0.1 每次调用读全部事件，日志很长时应改成 session projection）。

### 为什么不自动注入

`redo` 是用户主动输入的 slash command；它用 `agent.followup()` 发一条普通用户消息，带明确 `redo-ledger` 前缀。没有定时器、没有隐藏调用、没有自动 token 检测。
`agent.followup()` 会提升并启动下一轮，因此执行 `redo` 后会开始一次真实模型调用。

### 为什么不自动清上下文

当前实验不支持“默认清除”。v0.1 没有自动清理，避免误删原文；需要清理时请用 DSH 自带 compaction 或其他插件。本插件的 `pin` 目前只是状态，不能避免 DSH 自己压缩；这一点不要误读。

## Prior art 与致谢

本实现没有复制下列项目的源码，但概念上大量相邻，产品说明不应声称原创：

- [xian-yu-zhao/dsh-context-manager](https://github.com/xian-yu-zhao/dsh-context-manager) — 模型上下文按条/按轮删除与恢复，保留原日志；
- [ZHAOPENGqin/dsh-context-cleaner](https://github.com/ZHAOPENGqin/dsh-context-cleaner) — 按轮清理与从已完成轮次 fork；
- [royan0596/dsh-session-context-cleaner](https://github.com/royan0596/dsh-session-context-cleaner) — 同 Session 原地清理；
- [john-walks-slow/dsh-clear-mind](https://github.com/john-walks-slow/dsh-clear-mind) — mind_map/clear_mind 检查点压缩；
- [Leafstory/dsh-context-checkpoint](https://github.com/Leafstory/dsh-context-checkpoint) — 检查点落盘、压缩后回注，skill 里明确记录“被否决方案 / Known Pitfalls / Do Not Repeat”；
- [deepseek-ai/deepseek-harness client-ui-rewind](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/experimental/client-ui-rewind) — 官方实验性的轮次 fork。

## 后续

1. 把状态折叠改为 `ctx.sessionProjections` 单元，避免全日志扫描；
2. 增加真正受 budget 触发的“旧废案对齐视图”（需先解决如何生成、如何安全替换、不碰最新反馈/清单）；
3. 把 pin 状态接入保护逻辑（目前只是展示）；
4. 添加 Web 面板显示台账。

在 v0.1 基础能力被真实会话验证之前，不应把这些 roadmap 写进功能卖点。
