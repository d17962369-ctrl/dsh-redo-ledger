# 文献思路与设计取舍记录

记录日期：2026-12-21（v0.6.0-alpha.8）

这份文件保留**哪些论文启发了哪些设计、哪些没有采用、哪些只是未验证的假设**。文献调研只用于
提出可检验的改动，不代表本插件已经获得论文级的质量或效率保证。本插件的实际对照见
`../experiments/context-rewind-pilot/round14-blind/` 与 `round15-v2-effect/`。

## 采用了哪些思路

| 来源 | 文献结论/提示 | 在插件中的落点 |
|---|---|---|
| *What Compression Preserves: Instruction Survival in Long-Horizon LLM Agents*（NeurIPS 2026 FAST Workshop poster） | 只出现一次的早期指令在压缩后遵守率明显下降；被重复提示的约束保持较稳。少量重述可能有帮助 | **永久硬约束寄存器**：`/redo-ledger invariant <原文>`；`buildInvariantsAppendix()` 在每个归档 checkpoint 末尾原样重申。这是行为启发，不是对本文效应量的复现 |
| *When Summaries Distort Decisions: Information Fidelity in LLM-Compressed Financial Analysis*（EMNLP 2026 Industry） | 摘要可能事实没错却丢掉限定条件，改变决策；仅保留“重要结论”不够 | prompt **v3** 要求每个结论有「适用」「前提/例外」，保留时间、数字、否定词；单列「适用边界与未判定」 |
| *The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management*（arXiv:2508.21433） | 简单删除旧观察结果可以和省钱摘要一样有效，且不应默认 LLM 摘要更好 | 新增 `compact --mechanical` **零 LLM 的确定性基线**：丢弃旧回答，仅保留用户反馈原文；用于以后同成本的有效性对照 |
| HiAgent（ACL 2025, *HiAgent: Hierarchical Working Memory Management for Solving Long-Horizon Agent Tasks with Large Language Model*） | 用子目标切分记忆，只保留当前子目标相关内容 | 阶段边界与“只压较早废案、保留最新一次尝试”的分段方式与之相近；属于设计先例，没有声称相同机制 |
| RECOMP（ICLR 2024） | 压缩器应只在有增益时加入；没有帮助可以返回空 | 设定 `minSavingRatio`（默认 0.10：至少 10% 才允许写入）；估算 `estimatedAfter >= shadowedTokenCount*(1-minSavingRatio)` 时跳过。数字是本实现的可调门槛，不是论文原值 |
| *Lost in the Middle: How Language Models Use Long Contexts*（TACL 2024） | 上下文中间的信息可能被忽略，开头/结尾更可利用 | 验收清单与永久硬约束作为**独立原文附录**放在摘要之后（末尾重申），而不是只依赖摘要正文复制 |

## 读过但**没有**照搬的思路

- **LLMLingua / LongLLMLingua / LLMLingua-2** 的 token 级压缩：节省率很高，但需要额外压缩器与
  可恢复性设计；对“硬约束、时间条件不能被改写”的台账语义风险大，当前版本不采用。
- **从模型自评/LLM 打分推导重要性**：会让台账的压缩顺序受不确定推断影响；当前只做显式的
  `importance`、`pin` 和“后续阶段文本是否引用本阶段”的可解释保守启发式。
- **让 LLM 生成新的临时任务或子目标**：会改写用户原始验收标准，不采用；仍以用户的阶段/清单/反馈为原文依据。

## 文献来源锚点

- NeurIPS 2026 FAST Workshop poster：<https://neurips.cc/virtual/2026/loc/paris/176245>
- EMNLP 2026 Industry：<https://aclanthology.org/2026.emnlp-industry.232/>
- The Complexity Trap：<https://arxiv.org/abs/2508.21433>
- HiAgent (ACL 2025)：<https://aclanthology.org/2025.acl-long.1575/>
- RECOMP (ICLR 2024)：<https://proceedings.iclr.cc/paper_files/paper/2024/hash/bda88ed2892f5e61c9a9bf215c566913-Abstract-Conference.html>
- Lost in the Middle (TACL 2024)：<https://aclanthology.org/2024.tacl-1.9/>
- Prompt Compression for LLMs: A Survey (NAACL 2025)：<https://aclanthology.org/2025.naacl-long.368/>
- A Survey on the Memory Mechanism of LLM-based Agents (ACM TOIS 2025)：<https://dl.acm.org/doi/full/10.1145/3748302>

## 版本历史

- v0.6.0-alpha.7：prompt v2，证据规则；把验收清单原文追加到 checkpoint。
- v0.6.0-alpha.8：prompt v3 的“适用/前提与例外”；`invariant` 永久硬约束及压缩后重申；
  `--mechanical` masking 基线；默认最低 10% 节省门槛。
- v0.6.0-alpha.9：新增只读回查工具 `redo_ledger_recall`（按阶段/attempt/seq/query 读 append-only 原文）。
- v0.6.0-alpha.10：query 命中标注旧尝试/最终段，并在多版本同时命中时提示按上下文选择。
- v0.6.0-alpha.11：省略 stage 的全会话原文 query；alpha.12：字面 0 命中时自动做有界编辑距离模糊回退。
  这些回查能力是本插件按“全文留日志、上下文默认读归档、需要时人工/模型回查”的架构自行实现的，
  不是上表某篇论文的直接实现。

本文件是设计来源记录，不是系统提示，也不会注入模型上下文。
