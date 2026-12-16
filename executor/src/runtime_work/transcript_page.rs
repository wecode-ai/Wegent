// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::ops::Range;

use serde_json::{json, Value};

const MAX_TRANSCRIPT_PAGE_SIZE: usize = 200;

pub(crate) struct TranscriptPage {
    pub messages: Vec<Value>,
    pub range_start: usize,
    pub range_end: usize,
    pub has_more_before: bool,
    pub before_cursor: Option<String>,
    pub has_more_after: bool,
    pub after_cursor: Option<String>,
}

pub(super) struct TranscriptPageWindow {
    pub range: Range<usize>,
    has_more_before: bool,
    has_more_after: bool,
}

impl TranscriptPageWindow {
    pub fn new(
        total: usize,
        limit: Option<usize>,
        before_cursor: Option<&str>,
        after_cursor: Option<&str>,
    ) -> Self {
        let page_limit = limit
            .filter(|value| *value > 0)
            .map(|value| value.min(MAX_TRANSCRIPT_PAGE_SIZE))
            .unwrap_or(total);

        if before_cursor.is_none() {
            if let Some(start) = after_cursor
                .and_then(cursor_offset)
                .map(|offset| offset.min(total))
            {
                let end = start.saturating_add(page_limit).min(total);
                return Self {
                    range: start..end,
                    has_more_before: false,
                    has_more_after: end < total,
                };
            }
        }

        let end = before_cursor
            .and_then(cursor_offset)
            .map(|offset| offset.min(total))
            .unwrap_or(total);
        let start = end.saturating_sub(page_limit);
        Self {
            range: start..end,
            has_more_before: start > 0,
            has_more_after: end < total,
        }
    }

    pub fn into_page(self, mut messages: Vec<Value>) -> TranscriptPage {
        let Range { start, end } = self.range;
        for (offset, message) in messages.iter_mut().enumerate() {
            if let Some(object) = message.as_object_mut() {
                object.insert("messageIndex".to_owned(), json!(start + offset));
            }
        }
        TranscriptPage {
            messages,
            range_start: start,
            range_end: end,
            has_more_before: self.has_more_before,
            before_cursor: self.has_more_before.then(|| format!("offset:{start}")),
            has_more_after: self.has_more_after,
            after_cursor: Some(format!("offset:{end}")),
        }
    }
}

pub(crate) fn transcript_page(
    mut messages: Vec<Value>,
    limit: Option<usize>,
    before_cursor: Option<&str>,
    after_cursor: Option<&str>,
) -> TranscriptPage {
    let window = TranscriptPageWindow::new(messages.len(), limit, before_cursor, after_cursor);
    let page = messages.drain(window.range.clone()).collect();
    window.into_page(page)
}

pub(super) fn cursor_offset(cursor: &str) -> Option<usize> {
    cursor
        .trim()
        .strip_prefix("offset:")
        .and_then(|value| value.parse::<usize>().ok())
}
