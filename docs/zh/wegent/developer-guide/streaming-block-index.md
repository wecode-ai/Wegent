---
sidebar_position: 90
---

# 流式块索引

Python 和 Rust 共用 `chat:streaming:blocks:{subtask_id}` 列表，以及
`chat:streaming:blocks_index:{subtask_id}` 派生索引。索引的业务字段统一使用
`block:{完整业务 ID}`，水位字段为 `_watermark` 和 `_watermark_id`。
业务 ID 不设保留字：`_watermark_id`、`_watermark`、`block:a` 都是合法 ID。

Rust 写入端按 `RPUSH` 返回的位置推进连续水位。普通查找和按偏移追加文本共用索引恢复流程。
水位追上列表末尾后，最新的同 ID 块才会收到更新。索引和列表的有效期均为一小时，完成时一起清理。

恢复时 Rust 从一条记录开始，根据上一页最大的记录调整下一页大小，每页最多 256 条。
Rust 只提取 ID，Lua 核对水位和页尾后原子提交位置。大块边界另存摘要
`_large_boundary`，正文原位更新时先复核该位置的 ID。
Redis 4 的列表按条数读取，1 MiB 是分页目标，单个大块或大小突变都可能超过它。
访问列表中部仍需线性定位。每轮修复以首个提交时的列表长度为目标。并发写入造成的重新尝试最多 4096 次，正常翻页不占重试次数。

最低验证服务端版本为 Redis 4.0.11。租约确认在同一个 Lua 脚本中读取剩余
`PTTL`，再使用 `SET XX PX` 更新令牌，保持原来的过期时间；不依赖 Redis 6
才提供的 `KEEPTTL`，也不放宽过期租约或旧持有人的校验。

## 验收用户故事

作为用户，我希望长时间运行的智能体能持续更新工具结果，保留文本和思考顺序，
并在流式执行结束后仍能读到完整内容。

| 场景 | 关键断言 | CI 套件 |
| --- | --- | --- |
| 特殊 ID 的重复更新 | 只更新原位置，块数和顺序不变 | Python 单测、真实 Redis 集成、Rust Redis 集成 |
| Python/Rust 共用索引，旧端只追加列表 | 补齐遗漏索引，更新远离尾部的块不产生重复 | Python/Rust Redis 集成 |
| 索引过期和清理 | 过期后从原列表恢复，清理同时删除列表与索引 | Python/Rust Redis 集成 |
| 长流式 HTTP 回调 | 40 轮工具、思考、文本交替及特殊 ID 更新；最终 MySQL 内容、顺序和状态完整 | `responses_large_json` HTTP E2E |
| 长对话中索引过期、工具 ID 重用 | 流式阶段只更新最后一条，完成时按 ID 合并到首次出现的位置，保留最新结果、超大输出和后续文本顺序 | `responses_large_json` HTTP E2E |

测试复用现有 CI 的 MySQL、Redis 和 Responses HTTP 服务，不新增 CI 服务或分片。
