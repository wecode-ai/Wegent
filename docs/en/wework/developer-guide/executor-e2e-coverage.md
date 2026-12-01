---
sidebar_position: 80
---

# Wework executor E2E coverage review

The file ledger records the requirement for cloud execution, its rationale and outstanding reviews. Run `node wework/scripts/desktop-executor-coverage.mjs` at the repository root to compare tracked files with the ledger. Review renamed and newly added files, including shared flow modules. For a task scenario, identify the device selected in Wework, the assertion against that executor and the CI entry that reaches the assertion. Core and Cloud lane names describe scheduling. A Cloud checkpoint can explicitly create a local project.

[Per-file decisions and evidence](../../../zh/wework/developer-guide/executor-e2e-coverage.md)
