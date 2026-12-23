---
sidebar_position: 91
---

# 知识库精排

知识库精排默认关闭。系统管理员在“系统管理 → 系统配置”中打开总开关，选择默认模型，并逐个批准允许处理全站问题与候选片段的自托管公共 Rerank 模型。批准记录绑定模型资源身份、`base_url`、`model_id`、模型版本快照与资源更新时间；任一字段变化都会使旧批准失效，需要重新批准。关闭时不执行候选查询，也不调用模型。

## 配置与目标范围

部署方通过 `KNOWLEDGE_RERANK_ALLOWED_TARGETS` 显式声明受控的精确源站（`scheme://host[:port]`，可逗号分隔或 JSON 字符串列表），未设置或为空时不信任任何目标。模型 `base_url` 解析后的源站必须与允许项在 scheme、归一化主机名和端口上完全一致；移除允许项会使原批准模型立即不可用并回退普通检索，新增允许项不会自动批准模型。应用层只强制精确源站、单一 `/rerank` 协议、无重定向、无用户自定义地址或请求头以及凭据保护；DNS 解析、网络策略与出口隔离由部署方负责。

智能体（Team）支持继承系统设置、关闭或覆盖为另一个已批准且可用的受信模型；被禁用、隐藏或失效的引用会保留但不会调用，也不会静默切换模型。智能体编辑器通过 `GET /api/knowledge-bases/rerank-options` 读取安全引用，策略随 Team 创建/更新提交。管理端接口为 `GET/PUT /api/admin/system-config/knowledge-rerank`，使用版本号防止并发覆盖。混合网关中这些管理端和选项路由由 Rust（`backend-rs/admin-api/src/knowledge_rerank.rs`）处理，Python/Legacy 运行保留对应 Python 端点；Team CRD 的 `knowledgeRerank` 在 Python 与 Rust 的读写、归一化和校验中保持一致。检索编排与精排调用仍在 Python。

## 外发、授权与故障处理

- 仅调用管理员明确批准的自托管公共 Rerank 模型，固定使用 `POST {base_url}/rerank` 通用协议，发送 `model`、`query`、`documents` 与 `return_documents: false`。凭据只在请求时从模型配置解密，不写入批准记录或日志。
- 覆盖聊天检索、原生知识库搜索（`POST /api/knowledge/search`）和可核验身份的知识库 MCP 工具；调试页使用的 `/api/rag/retrieve` 保持原始召回。直接注入、受保护内容、外部来源或混合请求沿原逻辑，不参与精排。
- 聊天入口校验真实提问者、任务成员、Team 关联与当前 Team 可使用权；MCP 任务令牌还校验执行子任务对应的触发用户消息。委托读取不扩大外发权。
- 候选前、发出前、结果返回前和历史落库前使用新事务复核账号、任务/Team、各库读权与文档范围、索引实际加载的嵌入/检索资源身份及精排模型批准状态。读权或文档范围失效时按原读取规则拒绝，不执行普通查询，也不复用已准备的 spec；仅精排模型资格失效且读取仍有效时，在重新校验并刷新授权后的 spec 上回退普通检索。普通回退与旧 Runtime 回退共用绝对截止时间，保留并继续传递 `query_deadline` 余量，到期后不再发出 Runtime 请求。
- 进程内仅保留基本并发上限。满载时不排队，直接沿同批公平候选顺序降级；模型超时、异常或响应不合法不重试，也保留同批公平候选和原始分数。日志只记录数量、耗时、状态等聚合信息。

## Runtime 候选与顺序

Backend 通过版本化端点 `POST /internal/rag/candidates` 请求候选，协议为 `candidate-v1`。旧 Runtime 的 404/405 或额外字段 422 会被识别为不支持，并在剩余总截止时间内回退一次普通 `/internal/rag/query`；授权错误、来源越界或业务异常不会伪装成兼容降级。

请求携带每个权限组内每库的候选窗口，Runtime 保留各库原始检索参数、阈值和文档范围，只扩大 `top_k`。跨权限组共享全局候选预算：候选总量上限 200 条、回传总量上限 8 MiB；模型送审上限受模型容量、100 条和 `max(4K, N)` 共同约束。候选按库简单轮转合并，短库空位可由去重后的溢出候选按轮转补齐；去重保留同文不同片段，文档去重模式优先不同文档首块。Backend 校验协议版本、库集合、计数、来源、窗口、实际 UTF-8 编码字节预算和响应大小；模型请求按编码后的真实字节裁剪，连接池与 Runtime 隔离。

跨权限组最多调用一次 Rerank，按模型结果截取最终 Top K。结果只附加 `rerank_rank` 表示本次顺序，不修改原始召回分、片段、文档或引用匹配；聊天工具在该字段有效时按 `rerank_rank` 保持顺序，避免下游按原始分重排。该信息只用于当次检索结果。

持久化复用上游 `subtask_contexts`、每库最新结果覆盖和原引用编号逻辑：同一知识库后续检索覆盖最新上下文，引用表按当次记录生成；本次不引入跨调用全局编号、引用注册表、`citation_state`、回答/批次持久化标记、历史严格保序或额外事务/锁，也不改表结构。旧路径已有历史仍按库回放，跨次编号局限保持原状。历史相关代码与上游基线保持一致，不增加历史正文存储。

## 验证

常用命令：

```bash
(cd backend && uv run pytest -q tests/services/rag/test_knowledge_rerank_*.py)
(cd knowledge_runtime && uv run pytest -q tests/test_query_executor.py)
pnpm --dir frontend exec jest src/__tests__/features/admin/KnowledgeRerankSection.test.tsx src/__tests__/features/settings/components/KnowledgeRerankSection.test.tsx src/__tests__/features/settings/components/SimpleTeamEditDialog.test.tsx --runInBand
```

Rust 路由、共享向量与 Team 校验测试位于 `backend-rs/admin-api/src/knowledge_rerank_tests.rs`、`backend-rs/admin-api/src/lib.rs` 和 `backend-rs/teams/src/teams/team_detail/update/validation.rs`，由现有 CI 作业执行。实际模型超时、不可用、满载、撤权、旧 Runtime 与多库消费者行为由 Backend 离线测试和模拟模型验证；大规模评测、极端负载以及真实自托管模型效果需在获得授权并具备隔离测试模型的目标环境另行测量。
