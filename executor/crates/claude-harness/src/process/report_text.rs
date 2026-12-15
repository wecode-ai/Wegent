// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

const INLINE_BYTES: usize = 64 * 1024;
const GRAM_BYTES: usize = 4;
const FILTER_WORDS: usize = 1024;

#[derive(Default)]
pub(super) struct VisibleReportText {
    text: String,
    grams: Option<GramFilter>,
}

impl VisibleReportText {
    pub(super) fn observe(&mut self, text: &str) {
        if let Some(grams) = &mut self.grams {
            grams.observe(text);
        } else if text.len() > INLINE_BYTES - self.text.len() {
            let mut grams = GramFilter::new();
            grams.observe(&self.text);
            grams.observe(text);
            self.grams = Some(grams);
        }
        self.text.push_str(text);
    }

    pub(super) async fn contains(&mut self, report: &str) -> Result<bool, tokio::task::JoinError> {
        if report.len() > self.text.len() {
            return Ok(false);
        }
        if self.text.ends_with(report) {
            return Ok(true);
        }
        let Some(grams) = &self.grams else {
            return Ok(self.text.contains(report));
        };
        if !grams.might_contain(report) {
            return Ok(false);
        }
        // A possible match needs an exact check, but only on the already
        // decoded visible text. Leave the async reader free for other turns.
        let report = report.to_owned();
        let text = std::mem::take(&mut self.text);
        let (text, matched) = tokio::task::spawn_blocking(move || {
            let matched = text.contains(&report);
            (text, matched)
        })
        .await?;
        self.text = text;
        Ok(matched)
    }
}

// Recording four-byte windows as visible text arrives can prove absence using
// only the report bytes. Hash collisions never suppress a visible report.
struct GramFilter {
    words: Box<[u64]>,
    rolling: u32,
}

impl GramFilter {
    fn new() -> Self {
        Self {
            words: vec![0; FILTER_WORDS].into_boxed_slice(),
            rolling: 0,
        }
    }

    fn observe(&mut self, text: &str) {
        for byte in text.bytes() {
            self.rolling = (self.rolling << 8) | u32::from(byte);
            let (word, flag) = gram_slot(self.rolling);
            self.words[word] |= flag;
        }
    }

    fn might_contain(&self, text: &str) -> bool {
        text.as_bytes().windows(GRAM_BYTES).all(|bytes| {
            let gram = u32::from_be_bytes(bytes.try_into().unwrap());
            let (word, flag) = gram_slot(gram);
            self.words[word] & flag != 0
        })
    }
}

fn gram_slot(gram: u32) -> (usize, u64) {
    let slot = (gram.wrapping_mul(0x9e37_79b9) >> 16) as usize;
    (slot / 64, 1 << (slot % 64))
}

#[cfg(test)]
mod tests {
    use super::{VisibleReportText, INLINE_BYTES};

    #[tokio::test]
    async fn large_visible_text_matches_earlier_and_split_text_exactly() {
        let mut visible = VisibleReportText::default();
        visible.observe(&"x".repeat(INLINE_BYTES - 1));
        visible.observe("报告");
        visible.observe("完成");
        visible.observe(" and then repeated text");
        assert!(visible.contains("报告完成").await.unwrap());
        assert!(visible.contains("repeated text").await.unwrap());
        assert!(visible.contains("报告完").await.unwrap());
        assert!(!visible.contains("待处理").await.unwrap());
        // Both four-byte windows occur in the transcript but never as one
        // contiguous string. This must take the exact-check path.
        visible.observe("abcd bcdz");
        assert!(!visible.contains("abcdz").await.unwrap());
    }
}
