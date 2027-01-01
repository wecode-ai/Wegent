---
sidebar_position: 36
---

# Wework built-in tool inputs, results and errors

Review each tool from the perspective of the next call. A model should be able to select a tool from the session's `tools/list`, build an object from its `inputSchema` and reuse the returned IDs, versions or cursors. On failure, establish which effects took place before deciding whether a corrected call is safe.

## From discovery to the next call

| Tool                             | Values to reuse                                                                                                                                                                                          | Recovery and interpretation                                                                                                                               |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wework_control`                 | When `resolve_model` returns `resolution=unique`, pass `device_id`, `model.runtime` and `model.selection` to `create_conversation` as `options.deviceId`, `options.runtime` and `options.modelSelection` | Check candidates when `model=null`. A successful `get_operation` lookup may still report a pending message. Check the conversation first                  |
| `wework_space`                   | Copy `items[].space` from `list_spaces` into the search scope. Pass the `version` from `get_board_item` as `item.version` for a single update                                                            | Use `continuation_cursor` while collecting. For subsequent pages pass `next_cursor` as `cursor`. Check `coverage.complete` before reporting full coverage |
| `wework_notifications`           | For another recipient, use `members[].user_id` from `list_space_members` as `recipient_user_id`                                                                                                          | `recipient_id` is rejected. Check that `space_id` identifies the cloud project containing `item_id`                                                       |
| `wework_stand_in` and connectors | Use action names discovered in the private assistant session. For deferred apps, use the discovered `rawToolName` as `name` with an `arguments` object matching its schema                               | Discovery is scoped to the session and its permissions. Providers interpret their own action arguments                                                    |
| `wework_browser`                 | Each batch step selects fields by `action`. Combined tools report action, wait and inspection separately                                                                                                 | Validate steps before execution. If the action succeeded and observation failed, inspect the page again without repeating the action                      |
| `wework_computer`                | Use current window element tokens in `run_script`                                                                                                                                                        | Correct invalid fields and reread ambiguous controls. Arbitrary script exceptions cannot supply host diagnostics                                          |
| `wework_diagnostics`             | When `get_feedback_destination` reports `configured`, pass `project_id` and `destination_id` as `projectId` and `destinationId`                                                                          | For `unknown` submission status, check `get_feedback_receipt` with the original `reportId`                                                                |
| Bundled search and image plugins | Copy a configured `providers[].id` into `provider`. Put image parameters under `options`                                                                                                                 | `effective_max_results` is the applied search cap. Keep saved files on partial image success to avoid duplicate charges                                   |

## Implementation and verification

1. Declare required fields, bounds, units, null semantics, ID sources and the next step. Pass `{}` for no arguments. For example, omitting `due_at` preserves the local Issue's date and passing `null` clears it.
2. Use `executor/src/tool_schema.rs` for the field types, bounds, arrays and alternatives used in built-in catalogs. It covers only this vocabulary. Handlers retain responsibility for authorization, ownership and domain rules. Flat Electron host tools share `tool-arguments.ts`.
3. Project tools pass `Result<Value, String>` internally. MCP, Codex and Claude adapters each encode the result once. When translating failures for a chat model, preserve the failure indicator, guidance and partial data without duplicating identical JSON text. Keep host `_meta` in the protocol layer.
4. Test a real field handoff and a failure. For example, a missing `arguments.scope.spaces[1].device_id` should identify the array index and required field. For an interrupted or partial write, check the operation key or target state. Keep submitted values, credentials and raw service responses out of diagnostics.

See [collaboration batch tools](./wework-collaboration-batch-tools-design.md) and [MCP Apps](./mcp-apps.md).
