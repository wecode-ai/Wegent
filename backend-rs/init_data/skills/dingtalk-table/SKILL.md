---
description: "Read and manage DingTalk spreadsheets through the DingTalk Table MCP. Use this skill when the user explicitly refers to a DingTalk spreadsheet, worksheet, cell, or formula."
displayName: "钉钉表格"
version: "1.2.1"
author: "Wegent Team"
tags: ["dingtalk", "table", "spreadsheet"]
bindShells:
  - Chat
  - ClaudeCode
mcpServers:
  dingtalk_table:
    type: streamable-http
    url: "${{task_data.user_mcps.dingtalk.services.table.credentials.url}}"
---

# DingTalk Tables

Use the `wegent-connectors` bridge for the published DingTalk spreadsheet connector, or the `dingtalk_table` personal MCP if the session already exposes it. When the application connector `dingtalk_sheet` requires authorization, use the authorization link supplied by the current session or end the turn with `connector_auth_required` and `connectorSlug=dingtalk_sheet`. Use personal MCP setup guidance only if the current session supplies it for an unpublished connector. Never request credentials or infer an authorization URL from chat history.

Operate only on the spreadsheet explicitly identified by the user.

- Read only the requested workbook, worksheet, cells, and formulas.
- Use create, update, or delete tools only when the user explicitly requests that mutation.
- Keep spreadsheet IDs separate from DingTalk AI Table IDs when both services are active.
- DingTalk remains the authority for the current user's permissions.
