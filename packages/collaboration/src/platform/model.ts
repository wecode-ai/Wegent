// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  CollaborationAssignment,
  CollaborationIssue,
} from "../types";

export function visibleIssueAssignments(
  _issue: CollaborationIssue,
  assignments: CollaborationAssignment[] | undefined,
): CollaborationAssignment[] {
  return assignments ?? [];
}
