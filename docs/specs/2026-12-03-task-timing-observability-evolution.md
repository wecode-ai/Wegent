---
sidebar_position: 21
---

# 任务耗时可观测性演进参考

## 定位

本文沉淀 2026-12-02 的四份外部调研，作为任务耗时分析后续演进的参照。它不是长期硬约束：
Agent observability、推理平台指标和 tracing 术语仍在演进，后续版本应重新核对当时的官方
资料，再决定是否替换本文结论。

当前实现已经引入 `TimingSpan` 表和采集链路，因此演进不排除新增埋点或调整数据库结构。
真正的边界是每一期都要有清晰的排障目标、可端到端验证、可 review 的切片；不能把主链路
一次性改成超大提交，也不能为了“全采集”给线上链路引入不可控风险。

## 调研结论

### Self Time / Exclusive Time

对于“父 span 扣除子 span 后的时间”，调研中证据最充分的术语是 **Self Time**；New Relic、
SAP HANA 等产品也使用 **Exclusive Time**。该指标基于 span 时间戳时是 wall-clock 时间，
不是 CPU time。缺失子 span、未被埋点的 I/O、锁等待、调度等待或内部重试都会留在 Self
Time 中，因此不能把它解释成确定的框架开销。

Wegent 的对应分类命名为 **Agent 自身耗时**：

> Agent 执行区间中，未被模型调用、工具调用或 Subagent 覆盖的时间。

它是诚实的剩余桶。后续继续细分 state I/O、context assembly、event processing 等采样点后，
这个剩余桶应逐步缩小。

### Tool / Model

OpenTelemetry GenAI、OpenInference、LangSmith、Langfuse、AgentOps 和 Braintrust 均把
工具执行称为 tool / tool call。Wegent 使用 **工具调用**，不再把 Bash 等命令提升为一级
类型。

模型调用通常与 Agent invocation 分层。Wegent 已有 `kind=agent` 且 `actor_type=model` 的
模型调用 span，并记录 first token 和输出阶段，因此第一版可以直接将其拆为 **模型调用**。
客户端可观测指标使用 Duration、TTFT 和 Generation Time；TTFT 不等于服务端 Prefill Time，
Generation Time 也不等于服务端 Decode Time。服务端指标缺失时不伪造。

### Queue / Environment Setup

Ray、Modal、RunPod、Baseten 等平台均区分排队等待和执行环境启动，但 Agent observability
产品尚无统一默认分类。Wegent 当前 `queue` 与 `provision` 的边界仍不够完整，第一版合并为
**排队与环境准备**；后续补齐 `dequeuedAt` 到 `taskDispatchedAt` 的可靠边界后，再拆为：

- **Queue Time / 排队耗时**
- **Environment Setup Time / 环境准备耗时**

环境准备应覆盖实例创建、ready、workspace 准备和 dispatch，避免出队后的等待落入未观测。

### Unobserved / Unclassified

Wegent 当前没有显式 sampler 决策，缺口主要来自埋点不完整。因此使用 **未观测**，而不是
暗示采样策略的“未采样”。有观测记录但前端无法映射到已知类型时使用 **未归类**。两者语义
不同，不能混用。

### Latency Attribution / Ownership

调研建议区分：

- **Time Breakdown / 时间构成**：客观耗时事实；
- **Latency Attribution / 耗时归因**：技术来源归因；
- **Ownership / 维护归属**：服务或团队的维护关系；
- **Next Steps / 下一步**：建议排查动作。

不要使用 Responsibility、Blame 或 Culprit。耗时长不等于故障，技术分类也不能直接等同于
组织责任。

## 第一版范围

第一版做低风险语义收口，不把调研中的完整模型一次性重构进当前 PR：

1. 基于既有 `kind=agent` + `actor_type=model` 拆出 **模型调用**；
2. Agent 剩余时间命名为 **Agent 自身耗时**；
3. UI 术语改为 **工具调用 / 等待用户 / 未观测 / 未归类**；
4. `queue` + `provision` 本期合并为 **排队与环境准备**；
5. 不改变 executor 事件协议，不把一期扩展为全链路重构。

该范围是本切片的实现选择，不是长期禁止改 schema 或加埋点。

## 后续迭代

1. **拆分排队与环境准备**：补齐出队到派发的完整边界，再拆成两个一级分类。
2. **模型调用详情**：展示 Duration、TTFT、Generation Time、输入/输出 token 和输出速度；
   仅在服务端提供指标时展示 Prefill/Decode。
3. **细分 Agent self time**：逐步增加 state I/O、context assembly、event processing、
   permission 等采样，使剩余桶缩小。
4. **执行主体维度**：保留 Main Agent / Subagent actor 维度；Subagent 内的模型调用和工具
   调用仍归对应操作类型。
5. **诊断分层**：在时间构成之后提供 Top Latency Contributors、Suspected Bottlenecks 和
   Suggested Investigations，不直接输出组织责任。

## 演进原则

1. 观测事实、诊断假设、维护归属和行动建议分层表达。
2. 汇总使用互斥 exclusive 归因；时间线保留 inclusive 区间。
3. 并行子区间先 union 再扣除，不简单相加 duration。
4. 缺失数据显式展示，不用零或估算填充。
5. 每次新增采样点必须说明它让哪个剩余桶缩小，并保持老任务可读。
