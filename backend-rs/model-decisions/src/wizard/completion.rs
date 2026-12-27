// SPDX-License-Identifier: Apache-2.0
//! Collect only the first choice's content deltas, omitting reasoning and usage.

use super::{FastApiError, StatusCode, prompt};
use serde::Deserialize;
use serde_json::{Value, json};
use wegent_llm_proxy::model_config::ModelConfig;

fn payload(model: &str, message: &str) -> Value {
    json!({
    "model":model,
    "messages":[
    {"role":"system","content":prompt::SYSTEM},
    {"role":"user","content":message}
    ],
    "stream":true
    })
}

#[derive(Default, Deserialize)]
struct Delta {
    content: Option<String>,
}
#[derive(Deserialize)]
struct Choice {
    #[serde(default)]
    delta: Delta,
}
#[derive(Deserialize)]
struct Event {
    #[serde(default)]
    choices: Vec<Choice>,
    _error: Option<String>,
}

fn failure() -> FastApiError {
    FastApiError::detail(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Failed to iterate prompt: 500: Failed to generate response: Model request failed",
    )
}

/// The provider ends the completion on a data line containing [DONE].
/// Transport EOF may arrive later. Keep incomplete lines as bytes because
/// a network chunk can split even a single UTF-8 character.
#[derive(Default)]
pub(super) struct Content {
    text: String,
    lines: Lines,
}

/// Shared byte framing for the wizard's collected and streamed completions.
#[derive(Default)]
pub(super) struct Lines {
    line: Vec<u8>,
}

impl Lines {
    pub(super) fn push<E>(
        &mut self,
        chunk: &[u8],
        mut consume: impl FnMut(&[u8]) -> Result<bool, E>,
    ) -> Result<bool, E> {
        for part in chunk.split_inclusive(|b| matches!(b, b'\r' | b'\n')) {
            if let Some((b'\r' | b'\n', bytes)) = part.split_last() {
                self.line.extend_from_slice(bytes);
                let done = consume(&self.line)?;
                self.line.clear();
                if done {
                    return Ok(true);
                }
            } else {
                self.line.extend_from_slice(part);
            }
        }
        Ok(false)
    }

    pub(super) fn pending(&self) -> &[u8] {
        &self.line
    }
}

impl Content {
    pub(super) fn push(&mut self, chunk: &[u8]) -> Result<bool, FastApiError> {
        self.lines
            .push(chunk, |line| consume_line(line, &mut self.text))
    }

    pub(super) fn finish(mut self) -> Result<String, FastApiError> {
        // httpx also yields a final unterminated line on ordinary EOF.
        consume_line(self.lines.pending(), &mut self.text)?;
        Ok(self.text)
    }
}

fn consume_line(line: &[u8], text: &mut String) -> Result<bool, FastApiError> {
    let line = std::str::from_utf8(line).map_err(|_| failure())?;
    let Some(data) = line.strip_prefix("data:").map(str::trim_start) else {
        return Ok(false);
    };
    if data == "[DONE]" {
        return Ok(true);
    }
    let Ok(event) = serde_json::from_str::<Event>(data) else {
        return Ok(false);
    };
    if event._error.is_some() {
        return Err(failure());
    }
    if let Some(value) = event
        .choices
        .first()
        .and_then(|choice| choice.delta.content.as_deref())
    {
        text.push_str(value);
    }
    Ok(false)
}

pub(super) async fn generate(
    http: brz_http::RequestHttp<'_>,
    config: &ModelConfig,
    message: &str,
) -> Result<String, FastApiError> {
    let url = format!("{}/chat/completions", config.base_url.trim_end_matches('/'));
    let mut request = http
        .request(brz_http::Method::POST, &url)
        .map_err(|_| failure())?
        .header("User-Agent", "python-httpx/0.28.1");
    for (key, value) in &config.default_headers {
        if !key.eq_ignore_ascii_case("authorization") || config.api_key.is_empty() {
            request = request.header(key, value);
        }
    }
    if !config.api_key.is_empty() {
        request = request.header("Authorization", format!("Bearer {}", config.api_key));
    }
    let mut response = request
        .json(&payload(&config.model_id, message))
        .send()
        .await
        .map_err(|_| failure())?;
    if !response.status().is_success() {
        return Err(failure());
    }
    let mut content = Content::default();
    while let Some(chunk) = response.chunk().await.map_err(|_| failure())? {
        if content.push(&chunk)? {
            break;
        }
    }
    content.finish()
}
