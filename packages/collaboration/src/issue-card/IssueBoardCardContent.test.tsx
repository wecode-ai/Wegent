// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { IssueBoardCardContent } from "./IssueBoardCardContent";
import { createCollaborationTranslator } from "../i18n";

const translate = createCollaborationTranslator("zh-CN");

const display = {
  showAssignee: true,
  showDate: false,
  showPriority: true,
  showTags: true,
};

const labels = {
  assignee: "负责人",
  createdAt: "创建时间",
  priority: {
    none: "普通",
    low: "低",
    medium: "中",
    high: "高",
    urgent: "紧急",
  },
  unassigned: "未指定",
  statuses: { in_review: "待确认" },
};

const badgeTestId = "cloud-todo-card-needs-execution-config-issue-1";
const waitingApprovalTestId = "cloud-todo-card-waiting-approval-issue-1";

function render(execution_state?: string | null, status?: string): string {
  return renderToStaticMarkup(
    <IssueBoardCardContent
      item={{
        id: "issue-1",
        title: "Owner assigned",
        priority: "none",
        execution_state,
        status,
      }}
      reference="PRJ-1"
      display={display}
      labels={labels}
      translate={translate}
    />,
  );
}

describe("issue board card execution configuration", () => {
  it("shows the reason a robot-owned Issue is not running", () => {
    const markup = render("waiting_runtime");
    expect(markup).toContain(badgeTestId);
    expect(markup).toContain("待配置");
  });

  it("stays hidden while the latest run is not waiting for a runtime", () => {
    expect(render("running")).not.toContain(badgeTestId);
    expect(render("queued")).not.toContain(badgeTestId);
    expect(render(null)).not.toContain(badgeTestId);
    expect(render(undefined)).not.toContain(badgeTestId);
  });

  it("preserves review status while showing a running continuation", () => {
    const runningTestId = "cloud-todo-card-execution-running-issue-1";
    const active = render("running", "in_review");
    expect(active).toContain("待确认");
    expect(active).toContain(runningTestId);
    expect(active).toContain("运行中");

    const settled = render("succeeded", "in_review");
    expect(settled).toContain("待确认");
    expect(settled).not.toContain(runningTestId);
  });

  it("shows a read-only hint for an execution awaiting approval", () => {
    const markup = render("waiting_approval");
    expect(markup).toContain(waitingApprovalTestId);
    expect(markup).toContain("等待批准");
    expect(markup).not.toContain(badgeTestId);
    expect(render("running")).not.toContain(waitingApprovalTestId);
  });
});
