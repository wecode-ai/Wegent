// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Observe only provider-reported usage. Never persist prompts or completions.
use super::DelegatedUsage;
use brz_mysql::MysqlService;
use serde_json::Value;

pub(super) struct Recorder {
    mysql: MysqlService,
    ids: DelegatedUsage,
    meter: Meter,
}

impl Recorder {
    pub fn new(mysql: MysqlService, ids: DelegatedUsage) -> Self {
        Self {
            mysql,
            ids,
            meter: Meter::default(),
        }
    }
    pub fn observe(&mut self, chunk: &[u8], sse: bool) {
        self.meter.observe(chunk, sse)
    }
    // The caller never waits for the usage store. Bound both live jobs and their
    // lifetime; the optional history must not apply backpressure to inference.
    pub fn finish(mut self) {
        static WRITERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
        let Ok(permit) = WRITERS.try_acquire() else {
            tracing::warn!("Delegated usage writer capacity exhausted");
            return;
        };
        self.meter.parse();
        // Zero is a reported count. Only missing usage is stored as -1.
        let params = (
            self.ids.client,
            self.ids.grant,
            self.meter.tokens().unwrap_or(-1),
        );
        let mysql = self.mysql;
        tokio::spawn(async move {
            let _permit = permit;
            let write = mysql.execute(
                "INSERT INTO oauth_model_usage(client_kind_id,grant_id,tokens,completed_at)
                 VALUES(?,?,?,UTC_TIMESTAMP())",
                params,
            );
            if !matches!(
                tokio::time::timeout(std::time::Duration::from_secs(2), write).await,
                Ok(Ok(_))
            ) {
                tracing::warn!("Could not record delegated model usage");
            }
        });
    }
}

#[derive(Default)]
struct Meter {
    buffer: Vec<u8>,
    oversized: bool,
    total: Option<i64>,
    input: Option<i64>,
    output: Option<i64>,
}

impl Meter {
    fn observe(&mut self, bytes: &[u8], sse: bool) {
        if !sse {
            self.append(bytes);
            return;
        }
        for part in bytes.split_inclusive(|b| *b == b'\n') {
            self.append(part);
            if part.ends_with(b"\n") {
                self.parse();
                self.buffer.clear();
                self.oversized = false
            }
        }
    }
    fn append(&mut self, part: &[u8]) {
        if self.buffer.len() + part.len() > 256 * 1024 {
            self.oversized = true
        }
        if !self.oversized {
            self.buffer.extend_from_slice(part)
        }
    }
    fn parse(&mut self) {
        if self.oversized || !self.buffer.windows(7).any(|w| w == b"\"usage\"") {
            return;
        }
        let body = self.buffer.strip_prefix(b"data:").unwrap_or(&self.buffer);
        let Ok(event) = serde_json::from_slice::<Value>(body) else {
            return;
        };
        let Some(usage) = event
            .get("usage")
            .or_else(|| event.pointer("/response/usage"))
            .or_else(|| event.pointer("/message/usage"))
        else {
            return;
        };
        let count = |key: &str| usage.get(key).and_then(Value::as_i64).filter(|n| *n >= 0);
        self.total = count("total_tokens").or(self.total);
        self.input = count("input_tokens")
            .or_else(|| count("prompt_tokens"))
            .or(self.input);
        self.output = count("output_tokens")
            .or_else(|| count("completion_tokens"))
            .or(self.output);
    }
    fn tokens(&self) -> Option<i64> {
        self.total.or_else(|| self.input?.checked_add(self.output?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn respects_event_boundaries_and_missing_usage() {
        let mut meter = Meter::default();
        meter.observe(
            b"data: {\"message\":{\"usage\":{\"input_tokens\":7}}}\ndata: {\"us",
            true,
        );
        assert_eq!(meter.tokens(), None);
        meter.observe(b"age\":{\"output_tokens\":4}}\n\ndata: [DONE]\n", true);
        assert_eq!(meter.tokens(), Some(11));
        let mut json = Meter::default();
        json.observe(br#"{"usage":{"total_tokens":19}}"#, false);
        json.parse();
        assert_eq!(json.tokens(), Some(19));
    }
}
