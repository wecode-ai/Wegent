// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{
    extract_claude_message_blocks, extract_text, ClaudeAsyncTaskTracker, ClaudeMessageBlock,
    ClaudePartialMessages, ClaudeStdoutJsonBuffer,
};

const MAX_PREFIX_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub(super) struct VisibleReportText {
    prefix: String,
    bytes: usize,
}

impl VisibleReportText {
    pub(super) fn observe(&mut self, text: &str) {
        let old_bytes = self.bytes;
        self.bytes = self.bytes.saturating_add(text.len());
        if old_bytes != self.prefix.len() {
            return;
        }
        let remaining = MAX_PREFIX_BYTES - self.prefix.len();
        let end = text.floor_char_boundary(remaining.min(text.len()));
        self.prefix.push_str(&text[..end]);
    }

    pub(super) async fn contains(
        self,
        report: &str,
        stdout: &mut String,
    ) -> Result<bool, tokio::task::JoinError> {
        if report.len() > self.bytes {
            return Ok(false);
        }
        if self.prefix.contains(report) {
            return Ok(true);
        }
        if self.prefix.len() == self.bytes {
            return Ok(false);
        }
        let report = report.to_owned();
        let transcript = std::mem::take(stdout);
        let (transcript, matched) = tokio::task::spawn_blocking(move || {
            let matched = replay_visible_text(&transcript, &report);
            (transcript, matched)
        })
        .await?;
        *stdout = transcript;
        Ok(matched)
    }
}

// On overflow, replay the stdout we already keep for the completion summary.
// Reuse frame normalization and foreground filtering without retaining a second transcript.
fn replay_visible_text(stdout: &str, report: &str) -> bool {
    let mut matcher = ReportMatcher::new(report);
    let mut buffer = ClaudeStdoutJsonBuffer::default();
    let mut tasks = ClaudeAsyncTaskTracker::default();
    let mut messages = ClaudePartialMessages::default();
    for (index, line) in stdout.lines().enumerate() {
        let Ok(Some(event)) = buffer.push_line(line, index + 1) else {
            continue;
        };
        tasks.observe(&event);
        let Ok(Some(event)) = messages.normalize(event) else {
            continue;
        };
        if tasks.has_active_task() {
            continue;
        }
        let blocks = extract_claude_message_blocks(&event);
        let matched = if blocks.is_empty() {
            extract_text(&event).is_some_and(|text| matcher.observe(&text))
        } else {
            blocks.into_iter().any(|block| match block {
                ClaudeMessageBlock::Root(block) if block.block_type == "text" => {
                    matcher.observe(&block.content)
                }
                ClaudeMessageBlock::OutputText(block) => matcher.observe(&block.content),
                _ => false,
            })
        };
        if matched {
            return true;
        }
    }
    false
}

// Knuth–Morris–Pratt matching carries only the matched length across text chunks.
struct ReportMatcher<'a> {
    text: &'a [u8],
    prefix_lengths: Vec<u32>,
    matched: usize,
}

impl<'a> ReportMatcher<'a> {
    fn new(report: &'a str) -> Self {
        let text = report.as_bytes();
        let mut prefix_lengths = vec![0; text.len()];
        let mut matched = 0;
        for index in 1..text.len() {
            matched = advance_match(text, &prefix_lengths, matched, text[index]);
            // Claude's per-frame size limit is below u32::MAX.
            prefix_lengths[index] = matched as u32;
        }
        Self {
            text,
            prefix_lengths,
            matched: 0,
        }
    }

    fn observe(&mut self, text: &str) -> bool {
        for byte in text.bytes() {
            self.matched = advance_match(self.text, &self.prefix_lengths, self.matched, byte);
            if self.matched == self.text.len() {
                return true;
            }
        }
        false
    }
}

fn advance_match(text: &[u8], prefix_lengths: &[u32], mut matched: usize, byte: u8) -> usize {
    while matched > 0 && text[matched] != byte {
        matched = prefix_lengths[matched - 1] as usize;
    }
    matched + usize::from(text[matched] == byte)
}
