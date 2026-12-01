---
sidebar_position: 81
---

# Executor worktree stories

The desktop suite exercises these stories in both local and cloud projects. The local checkpoints are `bulk-worktree-archive` and `runtime-task-queue`. The cloud checkpoints are `cloud-worktree-create`, `cloud-worktree-queued-cancel`, `cloud-worktree-tools` and `cloud-worktree-archive-restore`.

The assertions cover the selected Git starting commit, independent task directories, cancelling a queued task before workspace creation, terminal and Git panel workspace selection, dragging a file reference into the task composer, and undoing and restoring an archive with uncommitted files. See the [per-story checkpoint and assertion inventory](../../../zh/wework/developer-guide/executor-worktree-stories.md).
