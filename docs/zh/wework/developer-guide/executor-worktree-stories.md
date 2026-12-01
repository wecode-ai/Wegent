---
sidebar_position: 81
---

# 执行器工作树故事

下表记录桌面用户通过已选设备的项目运行任务时，两种执行器对应的 CI 入口。共享断言位于 `wework/e2e/desktop/modules/cloud-worktree-flows.mjs` 和 `path-attachment-flows.mjs`。实际运行状态以对应提交的 checkpoint 日志为准。

| 用户故事 | 本地 checkpoint | 云端 checkpoint | 验收 |
| --- | --- | --- | --- |
| 从指定起始分支分别发起任务 | bulk-worktree-archive | cloud-worktree-create | 建立与默认分支不同的提交，用户在工作树菜单选择该分支。各任务工作目录彼此独立，实际 Git HEAD 等于所选提交。 |
| 在工作树任务获得槽位前撤回 | runtime-task-queue | cloud-worktree-queued-cancel | 保持另一任务运行，在界面确认工作树任务排队后归档；检查目标执行器索引中的任务 ID、已归档状态、模型请求计数以及预定目录和容器均未创建。 |
| 在执行任务的工作树使用终端与文件面板 | bulk-worktree-archive | cloud-worktree-tools | 本机终端计算当前目录专属文件的 Git 哈希；云端验证新终端的设备 ID、会话 ID 和路径。两端均在文件视图打开标记、核对预览与源码，并在 Git 面板核对同一项变更。 |
| 从侧栏拖入工作树文件作为任务上下文 | bulk-worktree-archive | cloud-worktree-tools | 从文件树拖入当前任务输入框，验证拖动面板出现和收起，输入框生成对应路径引用，附件上传列表保持为空。 |
| 撤销归档，再恢复有未提交文件的运行中任务 | bulk-worktree-archive | cloud-worktree-archive-restore | 在模型回复阻塞时写入标记、归档并撤销，再归档并查目标执行器快照引用和提交，从设置恢复后核对标记字节、工作树状态和原消息。 |
| 在项目任务的侧聊中发送图片 | workspace-attachments | workspace-attachments | 重开原任务，在右侧临时会话拖图并发送。共用断言验证模型收到文件与提示、助手回复和图片预览出现、主会话输入框无附件。云端额外核实目标设备新建的临时任务 ID、源任务目录及附件文件名与字节。 |

## 相邻场景的适用边界

- `remote-worktree-access` 验证远程读取本地执行器的权限。这里通过选择任务设备、核对执行器实际持久化的目录和 Git 状态验证执行归属。
- `local-terminal` 使用宿主预装的交互式 CLI。工作树工具验收使用工作台底部终端，本地验证实际命令结果，云端验证服务端会话目录。
- `archived-worktree-cleanup` 损坏隔离工作区的 Git 链接并修复，验证清理错误及重试；本表的恢复故事使用健康的 Git 工作树和真实未提交文件。
- `workspace-attachments` 验证剪贴板、上传附件与工作区路径引用；本表增加从运行任务的工作树拖文件到输入框的路径引用验收。
