---
sidebar_position: 999
---

# 复制 Issue 答复 Markdown 验证

[English checklist](../../../en/wework/verification/copy-issue-reply-markdown.md)

本分支为 Wework Issue 动态中的已完成助理回复增加 **复制 Markdown**。

## 自动化覆盖

- 组件测试覆盖原始 Markdown 传递、复制成功与失败的访问名称、计时到期、重试、迟到结果隔离和同排操作组合。
- `collaboration-shared-core` 覆盖真实 renderer 到 Electron 的剪贴板链路。测试等待持久化助理回复，点击 **复制 Markdown**，检查 **已复制**，读取系统剪贴板并与该回复的持久化 Markdown 比较。
- 导航与内置文档契约测试覆盖中英文操作说明。

## 合并前必须完成

- [ ] 在隔离的真实 Electron 和代表性 Issue 中，于桌面及移动宽度检查回复操作行。确认 **复制 Markdown**、**创建子事项** 和 **回复** 同排，没有堆叠或错位。
- [ ] 确认成功粘贴后保留标题、列表、代码块中的围栏和链接。
- [ ] 模拟或人为触发剪贴板写入失败。确认 **复制失败** 同时是可访问名称和可见文本，失败状态保持显示，后续点击能够重试成功。
- [ ] 保存最终截图或短视频，作为 PR 证据。

自动化 E2E 证明正常桌面 IPC 链路。它不能替代上述隔离真实 Electron 视觉与失败路径验证。
