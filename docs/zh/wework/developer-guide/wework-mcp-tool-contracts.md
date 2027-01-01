---
sidebar_position: 36
---

# Wework 内置工具的参数、结果与错误

设计一个工具时，从模型的下一次调用检查接口。模型应当能从当前会话的 `tools/list` 选定工具，按 `inputSchema` 构造对象，直接取用返回的 ID、版本或游标。调用失败时，先判断操作是否已生效，再决定能否改参重试。

## 从发现到调用

| 工具                       | 下一次调用如何取值                                                                                                                                                                                | 易错点和处理方式                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `wework_control`           | `resolve_model` 返回 `resolution=unique` 时，将 `device_id`、`model.runtime`、`model.selection` 分别传给 `create_conversation` 的 `options.deviceId`、`options.runtime`、`options.modelSelection` | `model=null` 时检查候选项。查询 `get_operation` 成功时，原消息仍可能是 `pending`，先核对会话                        |
| `wework_space`             | 将 `list_spaces` 的 `items[].space` 原样传入搜索范围。单条更新使用 `get_board_item` 返回的 `version` 填写 `item.version`                                                                          | 收集阶段使用 `continuation_cursor`。分页时将 `next_cursor` 作为 `cursor`，检查 `coverage.complete` 后再判断是否查全 |
| `wework_notifications`     | 向其他人发送时填写 `recipient_user_id`，从 `list_space_members` 取 `members[].user_id`                                                                                                            | `recipient_id` 会报错。指定事项时核对所属云项目的 `space_id` 与 `item_id`                                           |
| `wework_stand_in` 和连接器 | 私有助手使用当前会话发现的动作名。延迟加载的应用使用发现结果中的 `rawToolName` 作为 `name`，并按该工具的声明填写 `arguments`                                                                      | 发现结果受会话和授权约束。提供方负责解释业务参数                                                                    |
| `wework_browser`           | 批量步骤由 `action` 选择参数。组合工具分别返回动作、等待和页面检查的结果                                                                                                                          | 批量调用前先检查各步参数。动作已成功而观察失败时，只重新获取页面状态，避免重复提交                                  |
| `wework_computer`          | 在 `run_script` 中使用当前窗口状态返回的元素标识                                                                                                                                                  | 脚本参数错误按字段修正。元素不明确时重新读取控件，脚本抛出的任意文本不作为宿主诊断                                  |
| `wework_diagnostics`       | `get_feedback_destination` 返回 `configured` 后，将 `project_id`、`destination_id` 传给 `projectId`、`destinationId`                                                                              | 提交状态为 `unknown` 时沿用原始 `reportId` 查询 `get_feedback_receipt`                                              |
| 内置搜索和图片插件         | 配置查询返回的可用 `providers[].id` 可以直接填入 `provider`。图片参数放在 `options`                                                                                                               | 搜索的 `effective_max_results` 是本次上限。图片部分成功时保留已生成文件，避免重复计费                               |

## 实现和验证

1. 在工具声明中写明必填字段、取值范围、时间单位、空值含义、ID 来源和下一步。无参数使用 `{}`。例如本地事项更新省略 `due_at` 会保留原值，传 `null` 会清空。
2. 在执行器中复用 `executor/src/tool_schema.rs` 校验内置声明使用的字段类型、边界、数组和互斥分支。它只覆盖内部使用的词汇。权限、资源归属和业务规则仍由各自的处理器检查。Electron 宿主的扁平工具复用 `tool-arguments.ts`。
3. 项目工具内部传递 `Result<Value, String>`。MCP、Codex 和 Claude 适配器各自编码一次。向聊天模型转换失败结果时保留错误标记、修正提示和部分数据，避免重复相同的 JSON 文本。宿主使用的 `_meta` 留在协议层。
4. 测试一次真实的字段传递和一次失败恢复。例如 `arguments.scope.spaces[1].device_id` 缺失时，应指出索引和必填字段。传输中断或只完成部分写入时，先按操作键或目标状态核对结果。错误中避免回显调用值、凭据或原始服务响应。

参见[协作批量工具](./wework-collaboration-batch-tools-design.md)和 [MCP Apps](./mcp-apps.md)。
