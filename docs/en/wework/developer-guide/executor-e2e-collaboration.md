---
sidebar_position: 81
---

# Collaboration and Issue executor E2E coverage

The scenario inventory records the user action and device-specific evidence for each collaboration, Issue, group, and project-space scenario. See the [collaboration coverage inventory](../../../zh/wework/developer-guide/executor-e2e-collaboration.md).

The remote-agent-dispatch checkpoint also assigns an Issue to an agent on the initialized cloud device with a Git worktree policy. It checks native worker completion, private child evidence, a single parent execution, device and task ownership, and the worktree commit. The same task is then found by its device and task ID from a different Issue in personal home and linked through the existing task picker. Human assistance from the separate discovery checkpoint remains tied to the current computer even when the project targets another device.
