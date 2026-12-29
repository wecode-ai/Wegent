// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { ConfirmationDialog } from "../controls/ConfirmationDialog";
import type { CollaborationProject } from "../types";

const copy = {
  "zh-CN": {
    title: "归档项目？",
    hint: "归档后，项目将从协作列表中移除。此操作不会删除本地代码目录。",
    cloudHint: "归档后，项目将从协作列表中移除，自动化将停用。系统会请求停止未完成的任务。即使设备离线，也能立即归档。本地代码会保留。",
    cancel: "取消",
    confirm: "归档项目",
    pending: "正在归档…",
    failed: "归档失败，请重试。",
  },
  en: {
    title: "Archive project?",
    hint: "The project will be removed from the collaboration list. Local code directories will not be deleted.",
    cloudHint: "The project will leave the collaboration list and automations will stop triggering. Cancellation will be requested for unfinished tasks without waiting for offline devices. Local code will be kept.",
    cancel: "Cancel",
    confirm: "Archive project",
    pending: "Archiving…",
    failed: "Could not archive the project. Please try again.",
  },
};

export function ProjectArchiveDialog({
  project,
  locale,
  onArchive,
  onClose,
}: {
  project: CollaborationProject;
  locale: "zh-CN" | "en";
  onArchive(): Promise<void>;
  onClose(): void;
}) {
  return (
    <ConfirmationDialog
      title={copy[locale].title}
      subject={project.name}
      description={project.project_store === "backend" ? copy[locale].cloudHint : copy[locale].hint}
      labels={copy[locale]}
      testIdPrefix="collaboration-project-archive"
      onConfirm={onArchive}
      onClose={onClose}
    />
  );
}
