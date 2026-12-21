// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import section from "../platform/CollaborationSection.module.css";

export const projectSettingsPageClassName = `min-h-0 flex-1 ${section.body}`;
export const projectSettingsContentClassName = "w-full min-w-0 text-sm";

export function ProjectSettingsPage({
  actions,
  count,
  children,
  contentWidth = "default",
  description,
  testId,
  title,
}: {
  actions?: ReactNode;
  count?: number;
  children: ReactNode;
  contentWidth?: "default" | "wide";
  description: string;
  testId: string;
  title: string;
}) {
  return (
    <div className={projectSettingsPageClassName} data-testid={testId}>
      <div
        className={
          contentWidth === "wide"
            ? "mx-auto max-w-5xl"
            : projectSettingsContentClassName
        }
      >
        <header className="mb-5 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2 text-base font-medium text-text-primary">
              {title}
              {count != null && <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-text-secondary">{count}</span>}
            </h1>
            <p className="mt-1 text-sm text-text-secondary">{description}</p>
          </div>
          {actions ? (
            <div className="flex shrink-0 items-center gap-2">{actions}</div>
          ) : null}
        </header>
        {children}
      </div>
    </div>
  );
}
