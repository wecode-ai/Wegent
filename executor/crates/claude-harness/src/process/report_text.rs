// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[derive(Default)]
pub(super) struct VisibleReportText(String);

impl VisibleReportText {
    pub(super) fn observe(&mut self, text: &str) {
        self.0.push_str(text);
    }

    pub(super) fn contains(&self, report: &str) -> bool {
        self.0.contains(report)
    }
}
