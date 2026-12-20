// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! GPT image generation with optional reference attachments. Provider rejections
//! propagate as tool errors, never as authentication or transport errors.
use super::{AppState, context, result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use wegent_identity::task_token;

const INTERNAL_PREFIX: &str = "/v1/image_generate/openai";
const TIMEOUT: Duration = Duration::from_secs(240);
pub(crate) fn client() -> Result<brz_http::Client, brz_http::Error> {
    brz_http::Client::builder()
        .connect_timeout(TIMEOUT)
        .read_timeout(TIMEOUT)
        .timeout(TIMEOUT)
        .configure(|builder| {
            builder
                .redirect(brz_http::reqwest::redirect::Policy::none())
                .pool_max_idle_per_host(8)
        })
        .build()
}

#[derive(Deserialize)]
struct Input {
    prompt: String,
    size: Option<String>,
    max_images: Option<i64>,
    reference_images: Option<Vec<super::references::Input>>,
}

pub(super) async fn call(
    state: &AppState,
    authorization: Option<&str>,
    arguments: &Value,
) -> Value {
    let Some(auth) = task_token::verify(&state.auth, authorization) else {
        return json!({"error":"Authentication required"});
    };
    let input = match serde_json::from_value(arguments.clone()) {
        Ok(input) => input,
        Err(_) => return json!({"error":"Invalid arguments for tool: generate_image"}),
    };
    generate(state, &auth, input)
        .await
        .unwrap_or_else(|error| json!({"error":error}))
}

async fn generate(
    state: &AppState,
    auth: &task_token::TaskTokenIdentity,
    input: Input,
) -> Result<Value, String> {
    let count = input.max_images.unwrap_or(1);
    let prompt = input.prompt.trim();
    if prompt.is_empty() {
        return Err("prompt is required".into());
    }
    if !(1..=15).contains(&count) {
        return Err("max_images must be between 1 and 15".into());
    }
    let config = context::model(state, auth, prompt).await?;
    let (base, internal) = endpoint(&config)?;
    let mut payload = payload(&config, prompt, input.size.as_deref(), count)?;
    if let Some(inputs) = input.reference_images.filter(|values| !values.is_empty()) {
        if !internal {
            return Err("Reference images are not supported by this tool".into());
        }
        let images =
            super::references::resolve(&state.mysql, auth.user_id, &config["imageConfig"], inputs)
                .await?;
        if !images.is_empty() {
            payload["image"] = Value::Array(images);
        }
    }
    let url = image_url(&base, &payload);
    let response = post(&state.image_http, &config, &url, internal, &payload).await?;
    result::persist(state, auth, &payload, &response, internal).await
}

fn endpoint(config: &Value) -> Result<(String, bool), String> {
    let internal = match config["protocol"].as_str().unwrap_or("seedream") {
        "internal-gpt-image" => true,
        "gpt-image" => false,
        other => return Err(format!("Unknown image provider: {other}")),
    };
    let base = config["base_url"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/');
    if base.is_empty() {
        return Err("GPT image provider requires base_url".into());
    }
    let base = if internal {
        base.strip_suffix(INTERNAL_PREFIX).unwrap_or(base)
    } else {
        base
    };
    let path = if internal { INTERNAL_PREFIX } else { "" };
    Ok((format!("{base}{path}"), internal))
}

fn image_url(base: &str, payload: &Value) -> String {
    let operation = if payload["image"]
        .as_array()
        .is_some_and(|images| !images.is_empty())
    {
        "edits"
    } else {
        "generations"
    };
    format!("{base}/images/{operation}")
}

fn payload(config: &Value, prompt: &str, size: Option<&str>, count: i64) -> Result<Value, String> {
    let model = config["model_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("GPT image provider requires model")?;
    let img = &config["imageConfig"];
    let mut body = json!({"model":model,"prompt":prompt,"n":count.clamp(1,10)});
    for key in [
        "size",
        "quality",
        "output_format",
        "output_compression",
        "moderation",
    ] {
        if key == "size"
            && let Some(value) = size.map(str::trim).filter(|v| !v.is_empty())
        {
            body[key] = json!(value);
        } else if let Some(value) = img.get(key).filter(|v| !v.is_null() && **v != "") {
            body[key] = value.clone();
        }
    }
    if let Some(background) = img["background"].as_str().filter(|v| !v.is_empty()) {
        body["background"] = json!(background);
    }
    Ok(body)
}

pub(super) async fn read_body(
    mut response: brz_http::Response,
    limit: usize,
) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Image provider response unavailable")?
    {
        if chunk.len() > limit - data.len() {
            return Err("Image provider response too large".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

async fn post(
    client: &brz_http::Client,
    config: &Value,
    url: &str,
    internal: bool,
    payload: &Value,
) -> Result<Value, String> {
    let mut request = client
        .post(url)
        .map_err(|_| "Invalid image provider URL")?
        .header("accept", "*/*")
        .header("user-agent", "python-httpx/0.28.1");
    if let Some(headers) = config["default_headers"].as_object() {
        for (name, value) in headers {
            if let Some(value) = value.as_str() {
                request = request.header(name.as_str(), value);
            }
        }
    }
    if !internal && let Some(key) = config["api_key"].as_str().filter(|v| !v.is_empty()) {
        request = request.header("authorization", format!("Bearer {key}"));
    }
    let response = request
        .json(payload)
        .send()
        .await
        .map_err(|_| "Image provider request failed")?;
    let status = response.status().as_u16();
    let body = read_body(response, 128 * 1024 * 1024).await?;
    decode(status, &body)
}

fn decode(status: u16, body: &[u8]) -> Result<Value, String> {
    let data = serde_json::from_slice::<Value>(body).unwrap_or(Value::Null);
    let error = &data["error"];
    if status >= 400 || crate::json_compat::python_truthy(error) {
        let reason = if crate::json_compat::python_truthy(&error["message"]) {
            crate::json_compat::python_str(&error["message"])
        } else if crate::json_compat::python_truthy(error) {
            crate::json_compat::python_str(error)
        } else {
            String::from_utf8_lossy(body).into_owned()
        };
        return Err(if status < 400 {
            format!("GPT image API error: {reason}")
        } else {
            format!("GPT image API error ({status}): {reason}")
        });
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn internal_model_uses_one_prefix_and_exact_requested_dimensions() {
        let cfg = json!({"base_url":"https://example.invalid/v1/image_generate/openai/","model_id":"demo","protocol":"internal-gpt-image","imageConfig":{"size":"old","quality":"high","output_compression":0,"moderation":null}});
        assert_eq!(
            image_url(
                &endpoint(&cfg).unwrap().0,
                &json!({"image":["data:image/png;base64,AA=="]})
            ),
            "https://example.invalid/v1/image_generate/openai/images/edits"
        );
        assert_eq!(
            image_url(&endpoint(&cfg).unwrap().0, &json!({"image":[]})),
            "https://example.invalid/v1/image_generate/openai/images/generations"
        );
        assert_eq!(
            payload(&cfg, "sample", Some(" 1024x1024 "), 15).unwrap(),
            json!({"model":"demo","prompt":"sample","n":10,"size":"1024x1024","quality":"high","output_compression":0})
        );
    }
    #[test]
    fn provider_result_distinguishes_api_and_transport_failures() {
        assert_eq!(
            decode(400, br#"{"error":{"message":"bad size"}}"#).unwrap_err(),
            "GPT image API error (400): bad size"
        );
        assert_eq!(
            decode(200, br#"{"error":"no quota"}"#).unwrap_err(),
            "GPT image API error: no quota"
        );
        assert_eq!(
            decode(200, br#"{"data":[{"b64_json":"YWJj"}]}"#).unwrap()["data"][0]["b64_json"],
            "YWJj"
        );
    }

    #[tokio::test]
    async fn internal_provider_posts_json_and_preserves_upstream_errors_and_success() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = json!({
            "base_url":format!("http://{}",listener.local_addr().unwrap()),
            "protocol":"internal-gpt-image", "model_id":"demo",
            "default_headers":{"x-model":"example"}, "api_key":"unused"
        });
        let (base, internal) = endpoint(&config).unwrap();
        let url = image_url(&base, &json!({}));
        let payload = payload(&config, "sample", None, 1).unwrap();
        let server = tokio::spawn(async move {
            for (status, response) in [
                (
                    "422 Rejected",
                    r#"{"error":{"message":"unsupported format"}}"#,
                ),
                ("200 OK", r#"{"data":[{"b64_json":"YQ=="}]}"#),
            ] {
                let (stream, _) = listener.accept().await.unwrap();
                let (reader, mut writer) = stream.into_split();
                use tokio::io::{AsyncBufReadExt, BufReader};
                let mut reader = BufReader::new(reader);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert!(reader.read_line(&mut headers).await.unwrap() > 0);
                }
                assert!(
                    headers
                        .starts_with("POST /v1/image_generate/openai/images/generations HTTP/1.1")
                );
                let headers = headers.to_lowercase();
                assert!(headers.contains("x-model: example"));
                assert!(!headers.contains("authorization:"));
                let len = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .unwrap()
                    .parse()
                    .unwrap();
                let mut body = vec![0; len];
                reader.read_exact(&mut body).await.unwrap();
                assert_eq!(
                    serde_json::from_slice::<Value>(&body).unwrap(),
                    json!({"model":"demo","prompt":"sample","n":1})
                );
                writer.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",response.len()).as_bytes()).await.unwrap();
            }
        });
        let client = client().unwrap();
        assert_eq!(
            post(&client, &config, &url, internal, &payload)
                .await
                .unwrap_err(),
            "GPT image API error (422): unsupported format"
        );
        assert_eq!(
            post(&client, &config, &url, internal, &payload)
                .await
                .unwrap()["data"][0]["b64_json"],
            "YQ=="
        );
        server.await.unwrap();
    }
}
