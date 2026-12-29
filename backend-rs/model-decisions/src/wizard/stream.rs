// SPDX-License-Identifier: Apache-2.0
//! SimpleChatService.chat_stream for a prompt test. The response must start
//! before the provider request. Polling the body drives the HTTP client and
//! dropping the body cancels the in-flight request.

use super::{
    FastApiError, KIND_COLUMNS, KindRow, MysqlService, SessionUser, StatusCode, completion::Lines,
    extract_and_process_model_config, find_wizard_model,
};
use brz_http_server::{Bytes, HttpResponse};
use futures_util::{Stream, stream};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::VecDeque, io, pin::Pin};
use wegent_llm_proxy::model_config::ModelConfig;
use wegent_python_compat::json_compat::python_json_value;

type PromptStream = Pin<Box<dyn Stream<Item = Result<Bytes, io::Error>> + Send>>;

#[derive(Deserialize)]
struct TestPromptRequest {
    system_prompt: String,
    test_message: String,
    model_name: Option<String>,
}

async fn test_model(
    mysql: &MysqlService,
    uid: i64,
    name: Option<&str>,
) -> Result<KindRow, FastApiError> {
    if let Some(name) = name.filter(|s| !s.is_empty()) {
        let sql = format!(
            "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = ? AND kinds.is_active = true AND kinds.name = ? AND (kinds.user_id = ? OR kinds.user_id = 0) \n LIMIT 1"
        );
        let result = { mysql.fetch_optional(sql, ("Model", name, uid)).await };
        if let Some(model) = result.map_err(|_| FastApiError::unhandled())? {
            return Ok(model);
        }
    }
    find_wizard_model(mysql, uid).await?.ok_or_else(|| {
        FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "No available models found for testing.",
        )
    })
}

// Like SimpleChatService, share one connection pool across prompt tests.
// The storage client's read timeout is shorter than the model API timeout.
static CHAT_CLIENT: std::sync::LazyLock<brz_http::Result<brz_http::Client>> =
    std::sync::LazyLock::new(|| {
        let seconds = wegent_backend_config::env_or_dotenv("CHAT_API_TIMEOUT_SECONDS")
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(300);
        chat_client(std::time::Duration::from_secs(seconds))
    });

fn chat_client(read_timeout: std::time::Duration) -> brz_http::Result<brz_http::Client> {
    brz_http::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .read_timeout(read_timeout)
        .pool_max_idle_per_host(20)
        .build()
}

fn transport_error(error: brz_http::Error, fallback: &str) -> String {
    // httpx.ReadTimeout has an empty message, triggering the SSE fallback.
    // Never serialize a transport error with its upstream URL or credentials.
    if error.is_timeout() {
        String::new()
    } else {
        fallback.to_owned()
    }
}

#[brz_http_server::post("/api/wizard/test-prompt/stream")]
async fn test_prompt(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    body: TestPromptRequest,
) -> Result<HttpResponse<PromptStream>, FastApiError> {
    let uid = i64::from(user.id);
    let model = test_model(mysql, uid, body.model_name.as_deref()).await?;
    let spec = &model.json.0["spec"];
    let config = extract_and_process_model_config(spec, uid, &user.user_name)?;
    let provider = match spec["modelConfig"]["env"]["model"].as_str() {
        Some("claude") => Provider::Claude,
        Some("gemini") => Provider::Gemini,
        _ => Provider::OpenAi,
    };
    let (url, payload) = provider.request(&config, &body);
    let start = CHAT_CLIENT
        .as_ref()
        .ok()
        .and_then(|client| {
            client
                .with_context(&brz_http_server::Context::current())
                .post(&url)
                .ok()
        })
        .map(|builder| provider.authorize(builder, &config).json(&payload));
    let stream = Events::new(provider, start).stream();
    let mut response = HttpResponse::new(stream);
    for (name, value) in [
        ("content-type", "text/event-stream; charset=utf-8"),
        ("cache-control", "no-cache"),
        ("x-accel-buffering", "no"),
        ("content-encoding", "none"),
    ] {
        response = response
            .header(name, value)
            .map_err(|_| FastApiError::unhandled())?;
    }
    Ok(response)
}

#[derive(Clone, Copy)]
enum Provider {
    OpenAi,
    Claude,
    Gemini,
}

impl Provider {
    fn request(self, config: &ModelConfig, body: &TestPromptRequest) -> (String, Value) {
        let base = config.base_url.trim_end_matches('/');
        let model = &config.model_id;
        let system = &body.system_prompt;
        let message = &body.test_message;
        match self {
            Self::OpenAi => {
                let mut messages = vec![];
                if !system.is_empty() {
                    messages.push(json!({"role":"system","content":system}));
                }
                messages.push(json!({"role":"user","content":message}));
                (
                    format!("{base}/chat/completions"),
                    json!({"model":model,"messages":messages,"stream":true}),
                )
            }
            Self::Claude => {
                let mut payload = json!({"model":model,"messages":[{"role":"user","content":message}],"max_tokens":32768,"stream":true});
                if !system.is_empty() {
                    payload["system"] = json!(system);
                }
                (format!("{base}/v1/messages"), payload)
            }
            Self::Gemini => {
                let mut payload = json!({"contents":[{"role":"user","parts":[{"text":message}]}]});
                if !system.is_empty() {
                    payload["system_instruction"] = json!({"parts":[{"text":system}]});
                }
                (
                    format!("{base}/v1beta/models/{model}-preview:streamGenerateContent?alt=sse"),
                    payload,
                )
            }
        }
    }

    fn authorize(
        self,
        mut builder: brz_http::RequestBuilder,
        config: &ModelConfig,
    ) -> brz_http::RequestBuilder {
        let key = match self {
            Self::OpenAi => "authorization",
            Self::Claude => "x-api-key",
            Self::Gemini => "x-goog-api-key",
        };
        for (name, value) in &config.default_headers {
            if (!config.api_key.is_empty() && name.eq_ignore_ascii_case(key))
                || (matches!(self, Self::Claude) && name.eq_ignore_ascii_case("anthropic-version"))
            {
                continue;
            }
            builder = builder.header(name, value);
        }
        if !config
            .default_headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("user-agent"))
        {
            builder = builder.header("User-Agent", "python-httpx/0.28.1");
        }
        if matches!(self, Self::Claude) {
            builder = builder.header("anthropic-version", "2023-06-01");
        }
        if config.api_key.is_empty() {
            builder
        } else if matches!(self, Self::OpenAi) {
            builder.bearer_auth(&config.api_key)
        } else {
            builder.header(key, &config.api_key)
        }
    }

    fn consume(self, line: &[u8], queue: &mut VecDeque<Bytes>) -> Result<bool, String> {
        let Some(data) = line.strip_prefix(b"data:") else {
            return Ok(false);
        };
        let data = data.trim_ascii_start();
        if data == b"[DONE]" {
            return Ok(true);
        }
        let Ok(event) = serde_json::from_slice::<Value>(data) else {
            return Ok(false);
        };
        if let Some(error) = event.get("_error") {
            return Err(error.as_str().unwrap_or_default().to_owned());
        }
        let mut content = |part: &Value| {
            if let Some(text) = part.as_str().filter(|s| !s.is_empty()) {
                queue.push_back(frame(json!({"content":text,"done":false})));
            }
        };
        match self {
            Self::OpenAi => content(&event["choices"][0]["delta"]["content"]),
            Self::Claude if event["type"] == "error" => {
                return Err(event["error"]["message"]
                    .as_str()
                    .unwrap_or("Unknown Claude error")
                    .to_owned());
            }
            Self::Claude
                if event["type"] == "content_block_delta"
                    && event["delta"]["type"] == "text_delta" =>
            {
                content(&event["delta"]["text"])
            }
            Self::Claude => {}
            Self::Gemini => {
                if let Some(parts) = event["candidates"][0]["content"]["parts"].as_array() {
                    for part in parts {
                        content(&part["text"]);
                    }
                }
            }
        }
        Ok(false)
    }
}

fn frame(value: Value) -> Bytes {
    Bytes::from(format!("data: {}\n\n", python_json_value(&value)))
}

struct Events {
    provider: Provider,
    start: Option<brz_http::RequestBuilder>,
    response: Option<brz_http::Response>,
    lines: Lines,
    ready: VecDeque<Bytes>,
    ended: bool,
}

impl Events {
    fn new(provider: Provider, start: Option<brz_http::RequestBuilder>) -> Self {
        Self {
            provider,
            start,
            response: None,
            lines: Lines::default(),
            ready: VecDeque::new(),
            ended: false,
        }
    }
    fn stream(self) -> PromptStream {
        Box::pin(stream::unfold(self, |mut state| async move {
            loop {
                if let Some(event) = state.ready.pop_front() {
                    return Some((Ok(event), state));
                }
                if state.ended {
                    return None;
                }
                match state.read().await {
                    Ok(false) => continue,
                    Ok(true) => state
                        .ready
                        .push_back(frame(json!({"content":"","done":true}))),
                    Err(error) => {
                        let error = if error.is_empty() {
                            "Unknown error from LLM"
                        } else {
                            &error
                        };
                        state.ready.push_back(frame(json!({"error":error})));
                    }
                }
                state.response = None;
                state.ended = true;
            }
        }))
    }

    async fn read(&mut self) -> Result<bool, String> {
        if let Some(start) = self.start.take() {
            let response = start
                .send()
                .await
                .map_err(|error| transport_error(error, "Model request failed"))?;
            if response.status().as_u16() >= 400 {
                let body = response
                    .bytes()
                    .await
                    .map_err(|error| transport_error(error, "Model request failed"))?;
                return Err(String::from_utf8_lossy(&body).into_owned());
            }
            if !response.status().is_success() {
                return Err("Model request failed".into());
            }
            self.response = Some(response);
        }
        let response = self.response.as_mut().ok_or("Model request failed")?;
        if let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| transport_error(error, "Model stream failed"))?
        {
            self.lines
                .push(&chunk, |line| self.provider.consume(line, &mut self.ready))
        } else {
            self.provider
                .consume(self.lines.pending(), &mut self.ready)?;
            Ok(true)
        }
    }
}

#[cfg(test)]
#[path = "stream_tests.rs"]
mod tests;
