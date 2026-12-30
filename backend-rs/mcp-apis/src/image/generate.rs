// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Image provider requests. Seedream-compatible models receive their
//! OpenAI-compatible JSON payload, GPT Image reference inputs use multipart
//! edits, and provider failures flow back as MCP tool errors.
use super::{context, references, result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use wegent_identity::task_token;

const INTERNAL_PREFIX: &str = "/v1/image_generate/openai";
const DEFAULT_SEEDREAM_SIZE: &str = "2048x2048";
const TIMEOUT: Duration = Duration::from_secs(240);

pub fn client() -> Result<brz_http::Client, brz_http::Error> {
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

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Provider {
    Seedream,
    GptImage,
    InternalGptImage,
}

impl Provider {
    fn from_config(config: &Value) -> Result<Self, String> {
        match config["protocol"].as_str().unwrap_or("seedream") {
            "seedream" | "openai" | "doubao" => Ok(Self::Seedream),
            "gpt-image" => Ok(Self::GptImage),
            "internal-gpt-image" => Ok(Self::InternalGptImage),
            other => Err(format!("Unknown image provider: {other}")),
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::Seedream => "Seedream",
            Self::GptImage | Self::InternalGptImage => "GPT image",
        }
    }

    fn default_result_format(self) -> &'static str {
        match self {
            Self::Seedream | Self::InternalGptImage => "jpeg",
            Self::GptImage => "png",
        }
    }

    fn sends_api_key(self) -> bool {
        self != Self::InternalGptImage
    }
}

#[derive(Deserialize)]
struct Input {
    prompt: String,
    size: Option<String>,
    max_images: Option<i64>,
    reference_images: Option<Vec<references::Input>>,
}

pub(super) async fn call(
    state: &wegent_execution_request::RequestServices,
    image_http: &brz_http::Client,
    upload: &std::sync::Arc<dyn crate::attachments::upload::AttachmentUploadBackend>,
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
    generate(state, image_http, upload, &auth, input)
        .await
        .unwrap_or_else(|error| json!({"error":error}))
}

async fn generate(
    state: &wegent_execution_request::RequestServices,
    image_http: &brz_http::Client,
    upload: &std::sync::Arc<dyn crate::attachments::upload::AttachmentUploadBackend>,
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
    let provider = Provider::from_config(&config)?;
    let base = endpoint(&config, provider)?;
    let mut images = Vec::new();
    if let Some(inputs) = input.reference_images.filter(|values| !values.is_empty()) {
        images =
            references::resolve(&state.mysql, auth.user_id, &config["imageConfig"], inputs).await?;
    }

    let payload = payload(provider, &config, prompt, input.size.as_deref(), count)?;
    let response = if provider == Provider::GptImage && !images.is_empty() {
        let files = references::files(image_http, images).await?;
        let url = image_url(&base, provider, true);
        post_multipart(image_http, &config, &url, &payload, &files).await?
    } else {
        let payload = attach_json_references(provider, &config, payload.clone(), images);
        let url = image_url(&base, provider, false);
        post_json(image_http, &config, provider, &url, &payload).await?
    };
    result::persist(
        &state.mysql,
        &state.auth,
        image_http,
        upload,
        auth,
        &payload,
        &response,
        provider.default_result_format(),
    )
    .await
}

fn endpoint(config: &Value, provider: Provider) -> Result<String, String> {
    let base = config["base_url"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/');
    if base.is_empty() {
        return Err(format!(
            "{} provider requires base_url",
            provider.display_name()
        ));
    }
    if provider == Provider::InternalGptImage {
        let base = base.strip_suffix(INTERNAL_PREFIX).unwrap_or(base);
        Ok(format!("{base}{INTERNAL_PREFIX}"))
    } else {
        Ok(base.to_owned())
    }
}

fn image_url(base: &str, provider: Provider, has_references: bool) -> String {
    let operation =
        if has_references && matches!(provider, Provider::GptImage | Provider::InternalGptImage) {
            "edits"
        } else {
            "generations"
        };
    format!("{base}/images/{operation}")
}

fn payload(
    provider: Provider,
    config: &Value,
    prompt: &str,
    size: Option<&str>,
    count: i64,
) -> Result<Value, String> {
    match provider {
        Provider::Seedream => seedream_payload(config, prompt, size, count),
        Provider::GptImage | Provider::InternalGptImage => {
            gpt_image_payload(config, prompt, size, count)
        }
    }
}

fn seedream_payload(
    config: &Value,
    prompt: &str,
    size: Option<&str>,
    count: i64,
) -> Result<Value, String> {
    let model = model_id(config, "Seedream")?;
    let image_config = &config["imageConfig"];
    let size = size
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            image_config["size"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or(DEFAULT_SEEDREAM_SIZE);
    let response_format = image_config["response_format"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("url");
    let watermark = image_config
        .get("watermark")
        .cloned()
        .unwrap_or_else(|| json!(false));
    let sequential = if count > 1 { "auto" } else { "disabled" };

    let mut body = json!({
        "model": model,
        "prompt": prompt,
        "size": size,
        "response_format": response_format,
        "watermark": watermark,
        "sequential_image_generation": sequential,
    });
    if count > 1 {
        body["sequential_image_generation_options"] = json!({"max_images": count});
    }
    if let Some(output_format) = non_empty_string(&image_config["output_format"]) {
        body["output_format"] = json!(output_format);
    }
    if let Some(mode) = non_empty_string(&image_config["optimize_prompt_mode"]) {
        body["optimize_prompt_options"] = json!({"mode": mode});
    }
    Ok(body)
}

fn gpt_image_payload(
    config: &Value,
    prompt: &str,
    size: Option<&str>,
    count: i64,
) -> Result<Value, String> {
    let model = model_id(config, "GPT image")?;
    let image_config = &config["imageConfig"];
    let mut body = json!({
        "model": model,
        "prompt": prompt,
        "n": count.clamp(1, 10),
    });
    for key in [
        "size",
        "quality",
        "output_format",
        "output_compression",
        "moderation",
    ] {
        if key == "size"
            && let Some(value) = size.map(str::trim).filter(|value| !value.is_empty())
        {
            body[key] = json!(value);
        } else if let Some(value) = image_config
            .get(key)
            .filter(|value| !value.is_null() && **value != "")
        {
            body[key] = value.clone();
        }
    }
    if let Some(background) = non_empty_string(&image_config["background"]) {
        body["background"] = json!(background);
    }
    Ok(body)
}

fn model_id<'a>(config: &'a Value, provider: &str) -> Result<&'a str, String> {
    config["model_id"]
        .as_str()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .ok_or_else(|| format!("{provider} provider requires model"))
}

fn non_empty_string(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn seedream_supports_reference_image(model: &str) -> bool {
    !model.contains("3.0-t2i") && !model.contains("3-0-t2i")
}

fn attach_json_references(
    provider: Provider,
    config: &Value,
    mut payload: Value,
    images: Vec<references::ResolvedReference>,
) -> Value {
    if images.is_empty() {
        return payload;
    }
    match provider {
        Provider::Seedream => {
            let Some(model) = config["model_id"].as_str() else {
                return payload;
            };
            if !seedream_supports_reference_image(model) {
                return payload;
            }
            payload["image"] = reference_value(images);
        }
        Provider::InternalGptImage => {
            payload["image"] = reference_array(images);
        }
        Provider::GptImage => {}
    }
    payload
}

fn reference_value(images: Vec<references::ResolvedReference>) -> Value {
    let mut values = reference_values(images);
    if values.len() == 1 {
        values.pop().unwrap_or(Value::Null)
    } else {
        Value::Array(values)
    }
}

fn reference_array(images: Vec<references::ResolvedReference>) -> Value {
    Value::Array(reference_values(images))
}

fn reference_values(images: Vec<references::ResolvedReference>) -> Vec<Value> {
    images.into_iter().map(|image| image.into_value()).collect()
}

async fn post_json(
    client: &brz_http::Client,
    config: &Value,
    provider: Provider,
    url: &str,
    payload: &Value,
) -> Result<Value, String> {
    let request = provider_request(client, config, provider, url)?;
    let response = request
        .json(payload)
        .send()
        .await
        .map_err(|_| "Image provider request failed")?;
    read_response(provider, response).await
}

async fn post_multipart(
    client: &brz_http::Client,
    config: &Value,
    url: &str,
    payload: &Value,
    files: &[references::FilePart],
) -> Result<Value, String> {
    let boundary = multipart_boundary();
    let body = multipart_body(&boundary, payload, files);
    let request = provider_request(client, config, Provider::GptImage, url)?
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body);
    let response = request
        .send()
        .await
        .map_err(|_| "Image provider request failed")?;
    read_response(Provider::GptImage, response).await
}

fn provider_request(
    client: &brz_http::Client,
    config: &Value,
    provider: Provider,
    url: &str,
) -> Result<brz_http::RequestBuilder, String> {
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
    if provider.sends_api_key()
        && let Some(key) = config["api_key"].as_str().filter(|value| !value.is_empty())
    {
        request = request.header("authorization", format!("Bearer {key}"));
    }
    Ok(request)
}

async fn read_response(provider: Provider, response: brz_http::Response) -> Result<Value, String> {
    let status = response.status().as_u16();
    let body = read_body(response, 128 * 1024 * 1024).await?;
    decode(provider, status, &body)
}

fn multipart_boundary() -> String {
    let uuid = crate::socketio_emit::uuid4_hex();
    format!("----wegent-image-{}", &uuid[..32])
}

fn multipart_body(boundary: &str, payload: &Value, files: &[references::FilePart]) -> Vec<u8> {
    let mut body = Vec::new();
    if let Some(fields) = payload.as_object() {
        for (name, value) in fields {
            let Some(value) = multipart_field(value) else {
                continue;
            };
            body.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
                )
                .as_bytes(),
            );
        }
    }
    for (index, file) in files.iter().enumerate() {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"image[]\"; filename=\"{}\"\r\nContent-Type: {}\r\n\r\n",
                references::file_name(index, &file.mime),
                file.mime
            )
            .as_bytes(),
        );
        body.extend_from_slice(&file.bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

fn multipart_field(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(value) => Some(value.clone()),
        Value::Bool(value) => Some(value.to_string()),
        Value::Number(value) => Some(value.to_string()),
        Value::Array(_) | Value::Object(_) => serde_json::to_string(value).ok(),
    }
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
        if chunk.len() > limit.saturating_sub(data.len()) {
            return Err("Image provider response too large".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

fn decode(provider: Provider, status: u16, body: &[u8]) -> Result<Value, String> {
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
            format!("{} API error: {reason}", provider.display_name())
        } else {
            format!("{} API error ({status}): {reason}", provider.display_name())
        });
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_supported_protocols_select_the_expected_provider() {
        for protocol in ["seedream", "openai", "doubao"] {
            assert_eq!(
                Provider::from_config(&json!({"protocol": protocol})).unwrap(),
                Provider::Seedream
            );
        }
        assert_eq!(
            Provider::from_config(&json!({"protocol":"gpt-image"})).unwrap(),
            Provider::GptImage
        );
        assert_eq!(
            Provider::from_config(&json!({})).unwrap(),
            Provider::Seedream
        );
        assert_eq!(
            Provider::from_config(&json!({"protocol":"internal-gpt-image"})).unwrap(),
            Provider::InternalGptImage
        );
        assert!(Provider::from_config(&json!({"protocol":"unknown"})).is_err());
    }

    #[test]
    fn seedream_payload_matches_the_python_provider_defaults_and_options() {
        let config = json!({
            "model_id":"doubao-seedream-5-0-260128",
            "imageConfig": {}
        });
        assert_eq!(
            seedream_payload(&config, "sample", None, 1).unwrap(),
            json!({
                "model":"doubao-seedream-5-0-260128",
                "prompt":"sample",
                "size":"2048x2048",
                "response_format":"url",
                "watermark":false,
                "sequential_image_generation":"disabled"
            })
        );

        let configured = json!({
            "model_id":"doubao-seedream-5.0-lite",
            "imageConfig": {
                "size":"1024x1024",
                "response_format":"b64_json",
                "watermark":true,
                "output_format":"png",
                "optimize_prompt_mode":"fast"
            }
        });
        assert_eq!(
            seedream_payload(&configured, "sample", Some("1280x720"), 3).unwrap(),
            json!({
                "model":"doubao-seedream-5.0-lite",
                "prompt":"sample",
                "size":"1280x720",
                "response_format":"b64_json",
                "watermark":true,
                "sequential_image_generation":"auto",
                "sequential_image_generation_options":{"max_images":3},
                "output_format":"png",
                "optimize_prompt_options":{"mode":"fast"}
            })
        );
    }

    #[test]
    fn gpt_payload_keeps_its_image_count_and_reference_free_shape() {
        let cfg = json!({"model_id":"gpt-image-1","imageConfig":{"size":"old","quality":"high","output_compression":0,"moderation":null}});
        assert_eq!(
            gpt_image_payload(&cfg, "sample", Some(" 1024x1024 "), 15).unwrap(),
            json!({"model":"gpt-image-1","prompt":"sample","n":10,"size":"1024x1024","quality":"high","output_compression":0})
        );
    }

    #[test]
    fn seedream_references_use_a_string_for_one_and_an_array_for_many() {
        let config = json!({"model_id":"doubao-seedream-5.0-lite"});
        let one = vec![references::ResolvedReference::remote(
            "https://example.com/one.png".into(),
        )];
        let many = vec![
            references::ResolvedReference::remote("https://example.com/one.png".into()),
            references::ResolvedReference::remote("https://example.com/two.png".into()),
        ];
        let payload = attach_json_references(Provider::Seedream, &config, json!({}), one);
        assert_eq!(payload["image"], "https://example.com/one.png");
        let payload = attach_json_references(Provider::Seedream, &config, json!({}), many);
        assert_eq!(
            payload["image"],
            json!(["https://example.com/one.png", "https://example.com/two.png"])
        );

        let legacy = json!({"model_id":"doubao-seedream-3.0-t2i"});
        let payload = attach_json_references(
            Provider::Seedream,
            &legacy,
            json!({}),
            vec![references::ResolvedReference::remote(
                "https://example.com/one.png".into(),
            )],
        );
        assert!(payload.get("image").is_none());

        let payload = attach_json_references(
            Provider::InternalGptImage,
            &config,
            json!({}),
            vec![references::ResolvedReference::remote(
                "https://example.com/one.png".into(),
            )],
        );
        assert_eq!(payload["image"], json!(["https://example.com/one.png"]));
    }

    #[test]
    fn provider_endpoints_and_result_defaults_are_distinct() {
        assert_eq!(
            endpoint(
                &json!({"base_url":"https://example.invalid/v1/image_generate/openai/"}),
                Provider::InternalGptImage
            )
            .unwrap(),
            "https://example.invalid/v1/image_generate/openai"
        );
        assert_eq!(
            image_url("https://example.invalid/v1", Provider::GptImage, true),
            "https://example.invalid/v1/images/edits"
        );
        assert_eq!(
            image_url("https://example.invalid/v1", Provider::Seedream, true),
            "https://example.invalid/v1/images/generations"
        );
        assert_eq!(Provider::GptImage.default_result_format(), "png");
        for provider in [Provider::Seedream, Provider::InternalGptImage] {
            assert_eq!(provider.default_result_format(), "jpeg");
        }
    }

    #[test]
    fn multipart_contains_scalar_fields_and_repeated_image_file_parts() {
        let files = [
            references::FilePart {
                bytes: b"PNG".to_vec(),
                mime: "image/png".into(),
            },
            references::FilePart {
                bytes: b"JPG".to_vec(),
                mime: "image/jpeg".into(),
            },
        ];
        let body = multipart_body(
            "BOUNDARY",
            &json!({"model":"gpt-image-1","prompt":"sample","n":2}),
            &files,
        );
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"model\"\r\n\r\ngpt-image-1"));
        assert!(text.contains("name=\"prompt\"\r\n\r\nsample"));
        assert!(text.contains("name=\"n\"\r\n\r\n2"));
        assert!(
            text.contains(
                "name=\"image[]\"; filename=\"reference-1.png\"\r\nContent-Type: image/png"
            )
        );
        assert!(text.contains(
            "name=\"image[]\"; filename=\"reference-2.jpg\"\r\nContent-Type: image/jpeg"
        ));
        assert!(text.ends_with("--BOUNDARY--\r\n"));
    }

    #[tokio::test]
    async fn gpt_reference_request_uses_multipart_edits_and_provider_auth() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let config = json!({
            "base_url":base,
            "protocol":"gpt-image",
            "model_id":"gpt-image-1",
            "api_key":"provider-value"
        });
        let files = [references::FilePart {
            bytes: b"PNG".to_vec(),
            mime: "image/png".into(),
        }];
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut reader = BufReader::new(reader);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut headers).await.unwrap() > 0);
            }
            assert!(headers.starts_with("POST /images/edits HTTP/1.1"));
            let lower = headers.to_ascii_lowercase();
            assert!(lower.contains("content-type: multipart/form-data; boundary="));
            assert!(lower.contains("authorization: bearer provider-value"));
            let length = lower
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .unwrap()
                .parse()
                .unwrap();
            let mut body = vec![0; length];
            reader.read_exact(&mut body).await.unwrap();
            let body = String::from_utf8_lossy(&body);
            assert!(body.contains("name=\"image[]\"; filename=\"reference-1.png\""));
            assert!(!body.contains("\"image\":["));
            writer
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 30\r\nConnection: close\r\n\r\n{\"data\":[{\"b64_json\":\"YQ==\"}]}",
                )
                .await
                .unwrap();
        });
        let response = post_multipart(
            &client().unwrap(),
            &config,
            &format!("{}/images/edits", config["base_url"].as_str().unwrap()),
            &json!({"model":"gpt-image-1","prompt":"sample","n":1}),
            &files,
        )
        .await
        .unwrap();
        assert_eq!(response["data"][0]["b64_json"], "YQ==");
        server.await.unwrap();
    }

    #[test]
    fn provider_errors_propagate_with_the_protocol_name() {
        assert_eq!(
            decode(
                Provider::GptImage,
                400,
                br#"{"error":{"message":"bad size"}}"#
            )
            .unwrap_err(),
            "GPT image API error (400): bad size"
        );
        assert_eq!(
            decode(Provider::Seedream, 200, br#"{"error":"no quota"}"#).unwrap_err(),
            "Seedream API error: no quota"
        );
        assert_eq!(
            decode(
                Provider::Seedream,
                200,
                br#"{"data":[{"b64_json":"YWJj"}]}"#
            )
            .unwrap()["data"][0]["b64_json"],
            "YWJj"
        );
    }

    #[test]
    fn reference_arguments_accept_public_urls_and_owned_attachment_ids() {
        let input: Input = serde_json::from_value(json!({
            "prompt":"sample",
            "reference_images":["https://example.com/reference.png", 17]
        }))
        .unwrap();
        assert_eq!(input.reference_images.unwrap().len(), 2);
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
        let base = endpoint(&config, Provider::InternalGptImage).unwrap();
        let url = image_url(&base, Provider::InternalGptImage, false);
        let payload = payload(Provider::InternalGptImage, &config, "sample", None, 1).unwrap();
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
                writer
                    .write_all(
                        format!(
                            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
                            response.len()
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        });
        let client = client().unwrap();
        assert_eq!(
            post_json(&client, &config, Provider::InternalGptImage, &url, &payload)
                .await
                .unwrap_err(),
            "GPT image API error (422): unsupported format"
        );
        assert_eq!(
            post_json(&client, &config, Provider::InternalGptImage, &url, &payload)
                .await
                .unwrap()["data"][0]["b64_json"],
            "YQ=="
        );
        server.await.unwrap();
    }
}
