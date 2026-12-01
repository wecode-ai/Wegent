// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use futures_util::StreamExt;
use reqwest::{multipart, Client, Response, Url};
use serde::Deserialize;
use serde_json::Value;
use tokio::time::{timeout_at, Instant};

use super::{
    artifacts::{
        canonical_workspace, prepare_generated_image, PreparedArtifact, PublishedArtifact,
        MAX_GENERATED_IMAGE_BYTES,
    },
    ImageGenerationError, ImageGenerationResult, ImageProvider, ImageRequest, OpenAiImageError,
    IMAGE_REQUEST_TIMEOUT, OUTPUT_PROCESSING_TIMEOUT,
};

const MAX_RESPONSE_BODY_BYTES: usize = 256 * 1024 * 1024;

pub struct ImageGenerationClient {
    provider: ImageProvider,
    client: Client,
    direct_client: Client,
}

#[derive(Deserialize)]
struct ImagesResponse {
    #[serde(default)]
    created: Option<u64>,
    data: Vec<Value>,
}

#[derive(Deserialize)]
struct ImageData {
    #[serde(default)]
    b64_json: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    revised_prompt: Option<String>,
}

/// Perform one generation or edit without retrying a potentially billable request.
pub async fn generate_images(
    provider: &ImageProvider,
    request: &ImageRequest,
    workspace: &Path,
) -> Result<ImageGenerationResult, ImageGenerationError> {
    ImageGenerationClient::new(provider.clone())?
        .generate(request, workspace)
        .await
}

impl ImageGenerationClient {
    pub fn new(provider: ImageProvider) -> Result<Self, ImageGenerationError> {
        endpoint(&provider.base_url, false)?;
        let client = Client::builder()
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(10))
            .timeout(IMAGE_REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(transport_error)?;
        let direct_client = Client::builder()
            .retry(reqwest::retry::never())
            .no_proxy()
            .connect_timeout(Duration::from_secs(10))
            .timeout(IMAGE_REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(transport_error)?;
        Ok(Self {
            provider,
            client,
            direct_client,
        })
    }

    pub async fn generate(
        &self,
        request: &ImageRequest,
        workspace: &Path,
    ) -> Result<ImageGenerationResult, ImageGenerationError> {
        let payload = request_payload(&self.provider, request)?;
        let workspace = canonical_workspace(workspace).map_err(ImageGenerationError::Artifact)?;
        let editing = !request.image.is_empty();
        let url = endpoint(&self.provider.base_url, editing)?;
        let mut outgoing = self.client_for(&url).post(url);
        if let Some(key) = self
            .provider
            .api_key
            .as_deref()
            .filter(|key| !key.is_empty())
        {
            outgoing = outgoing.bearer_auth(key);
        }
        outgoing = if editing {
            outgoing.multipart(edit_form(request, payload).await?)
        } else {
            outgoing.json(&payload)
        };
        let incoming = outgoing
            .send()
            .await
            .map_err(transport_error)
            .map_err(uncertain_generation_outcome)?;
        let status = incoming.status();
        let body = read_body(incoming, MAX_RESPONSE_BODY_BYTES)
            .await
            .map_err(uncertain_generation_outcome)?;
        if !status.is_success() {
            let mut error = api_error(status.as_u16(), &body);
            if let ImageGenerationError::Api { error, .. } = &mut error {
                if let Some(key) = self
                    .provider
                    .api_key
                    .as_deref()
                    .filter(|key| !key.is_empty())
                {
                    redact_error(error, key);
                }
            }
            return Err(if matches!(status.as_u16(), 502 | 504) {
                uncertain_generation_outcome(error)
            } else {
                error
            });
        }
        let response: ImagesResponse = serde_json::from_slice(&body)
            .map_err(|_| invalid_response("expected an OpenAI Images response with data[]"))
            .map_err(uncertain_generation_outcome)?;
        drop(body);
        if response.data.is_empty() {
            return Err(uncertain_generation_outcome(invalid_response(
                "data[] contains no generated images",
            )));
        }
        self.materialize(response, &workspace).await
    }

    async fn materialize(
        &self,
        response: ImagesResponse,
        workspace: &Path,
    ) -> Result<ImageGenerationResult, ImageGenerationError> {
        let total = response.data.len();
        let mut images = Vec::with_capacity(total);
        let mut first_failure = None;
        let deadline = Instant::now() + OUTPUT_PROCESSING_TIMEOUT;
        for (index, image) in response.data.into_iter().enumerate() {
            if Instant::now() >= deadline {
                first_failure = Some(output_timeout_failure(first_failure, index + 1));
                break;
            }
            let outcome = self.materialize_image(image, workspace, deadline).await;
            let expired = Instant::now() >= deadline;
            first_failure =
                record_output_result(&mut images, first_failure, outcome, index + 1, expired);
            if expired {
                break;
            }
        }
        if let Some((image_index, cause)) = first_failure {
            return Err(ImageGenerationError::OutputProcessing {
                created: response.created,
                images,
                total,
                image_index,
                cause: Box::new(cause),
            });
        }
        Ok(ImageGenerationResult {
            created: response.created,
            images,
        })
    }

    async fn materialize_image(
        &self,
        image: Value,
        workspace: &Path,
        deadline: Instant,
    ) -> Result<super::GeneratedImageArtifact, ImageGenerationError> {
        let mut image: ImageData = serde_json::from_value(image)
            .map_err(|_| invalid_response("data[] contains an invalid image item"))?;
        let bytes = timeout_at(deadline, self.image_bytes(&mut image))
            .await
            .map_err(|_| output_processing_timeout())??;
        if Instant::now() >= deadline {
            return Err(output_processing_timeout());
        }
        let workspace = workspace.to_owned();
        let prepared = timeout_at(
            deadline,
            tokio::task::spawn_blocking(move || prepare_generated_image(&bytes, &workspace)),
        )
        .await
        .map_err(|_| output_processing_timeout())?
        .map_err(|_| ImageGenerationError::Artifact("Image preparation worker failed".into()))?
        .map_err(ImageGenerationError::Artifact)?;
        let mut artifact = publish_prepared(prepared, deadline).await?;
        artifact.revised_prompt = image.revised_prompt;
        Ok(artifact)
    }

    async fn image_bytes(&self, image: &mut ImageData) -> Result<Vec<u8>, ImageGenerationError> {
        if let Some(encoded) = image.b64_json.take().filter(|value| !value.is_empty()) {
            let max_encoded = MAX_GENERATED_IMAGE_BYTES.div_ceil(3) * 4;
            if encoded.len() as u64 > max_encoded {
                return Err(invalid_response("generated image exceeds the 50 MiB limit"));
            }
            return tokio::task::spawn_blocking(move || {
                STANDARD
                    .decode(encoded)
                    .map_err(|_| invalid_response("b64_json is not valid base64"))
            })
            .await
            .map_err(|_| invalid_response("Image decoding worker failed"))?;
        }
        let url = image
            .url
            .as_deref()
            .and_then(|value| Url::parse(value).ok())
            .filter(safe_http_url)
            .ok_or_else(|| invalid_response("image needs valid b64_json or an HTTP(S) url"))?;
        // Never attach provider authentication to an image download URL.
        let incoming = self
            .client_for(&url)
            .get(url)
            .timeout(OUTPUT_PROCESSING_TIMEOUT)
            .send()
            .await
            .map_err(transport_error)?;
        if !incoming.status().is_success() {
            return Err(invalid_response(&format!(
                "image download returned HTTP {}",
                incoming.status().as_u16()
            )));
        }
        read_body(incoming, MAX_GENERATED_IMAGE_BYTES as usize).await
    }

    fn client_for(&self, url: &Url) -> &Client {
        if url.host_str().is_some_and(|host| {
            host.eq_ignore_ascii_case("localhost")
                || host
                    .trim_matches(['[', ']'])
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|address| address.is_loopback())
        }) {
            &self.direct_client
        } else {
            &self.client
        }
    }
}

pub(super) async fn publish_prepared(
    prepared: PreparedArtifact,
    deadline: Instant,
) -> Result<super::GeneratedImageArtifact, ImageGenerationError> {
    if Instant::now() >= deadline {
        return Err(output_processing_timeout());
    }
    match prepared.publish().map_err(ImageGenerationError::Artifact)? {
        PublishedArtifact::Created(artifact) => Ok(artifact),
        PublishedArtifact::Existing(output) => timeout_at(
            deadline,
            tokio::task::spawn_blocking(move || output.verify_existing()),
        )
        .await
        .map_err(|_| output_processing_timeout())?
        .map_err(|_| ImageGenerationError::Artifact("Image verification worker failed".into()))?
        .map_err(ImageGenerationError::Artifact),
    }
}

fn request_payload(
    provider: &ImageProvider,
    request: &ImageRequest,
) -> Result<Value, ImageGenerationError> {
    let invalid = |message: &str| ImageGenerationError::InvalidRequest(message.to_owned());
    if request.prompt.trim().is_empty() {
        return Err(invalid("prompt is required"));
    }
    if request.n == Some(0) {
        return Err(invalid("n must be greater than zero"));
    }
    if request.mask.is_some() && request.image.is_empty() {
        return Err(invalid("mask requires an input image"));
    }
    let model = request
        .model
        .as_deref()
        .or(provider.default_model.as_deref())
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| invalid("model or a provider default_model is required"))?;
    let mut payload =
        serde_json::to_value(request).map_err(|_| invalid("image request could not be encoded"))?;
    let object = payload.as_object_mut().expect("ImageRequest is an object");
    object.remove("image");
    object.remove("mask");
    object.insert("model".to_owned(), Value::String(model.to_owned()));
    Ok(payload)
}

async fn edit_form(
    request: &ImageRequest,
    payload: Value,
) -> Result<multipart::Form, ImageGenerationError> {
    let images = request.image.clone();
    let mask = request.mask.clone();
    // Dropping this future prevents submission; bounded regular-file reads may finish in the worker.
    tokio::task::spawn_blocking(move || edit_form_parts(&images, mask.as_deref(), payload))
        .await
        .map_err(|_| {
            ImageGenerationError::InvalidRequest("Input image preparation failed".to_owned())
        })?
}

fn edit_form_parts(
    images: &[PathBuf],
    mask: Option<&Path>,
    payload: Value,
) -> Result<multipart::Form, ImageGenerationError> {
    let mut form = multipart::Form::new();
    for (key, value) in payload.as_object().expect("ImageRequest is an object") {
        let text = match value {
            Value::String(value) => value.clone(),
            _ => value.to_string(),
        };
        form = form.text(key.clone(), text);
    }
    let mut total_bytes = 0_usize;
    for path in images {
        let (part, size) = image_part(path)?;
        check_input_budget(&mut total_bytes, size)?;
        form = form.part("image[]", part);
    }
    if let Some(mask) = mask {
        let (part, size) = image_part(mask)?;
        check_input_budget(&mut total_bytes, size)?;
        form = form.part("mask", part);
    }
    Ok(form)
}

fn image_part(path: &Path) -> Result<(multipart::Part, usize), ImageGenerationError> {
    let metadata = std::fs::metadata(path).map_err(|error| {
        ImageGenerationError::InvalidRequest(format!("Cannot inspect input image: {error}"))
    })?;
    validate_input_file(&metadata)?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|error| {
        ImageGenerationError::InvalidRequest(format!("Cannot open input image: {error}"))
    })?;
    validate_input_file(&file.metadata().map_err(|error| {
        ImageGenerationError::InvalidRequest(format!("Cannot inspect opened input image: {error}"))
    })?)?;
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(
        &mut std::io::Read::take(file, MAX_GENERATED_IMAGE_BYTES + 1),
        &mut bytes,
    )
    .map_err(|error| {
        ImageGenerationError::InvalidRequest(format!("Cannot read input image: {error}"))
    })?;
    if bytes.len() as u64 > MAX_GENERATED_IMAGE_BYTES {
        return Err(ImageGenerationError::InvalidRequest(
            "Input image exceeds the 50 MiB limit".to_owned(),
        ));
    }
    let format = image::guess_format(&bytes).map_err(|_| {
        ImageGenerationError::InvalidRequest("Input image format is invalid".to_owned())
    })?;
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("image");
    let size = bytes.len();
    let part = multipart::Part::bytes(bytes)
        .file_name(filename.to_owned())
        .mime_str(format.to_mime_type())
        .map_err(transport_error)?;
    Ok((part, size))
}

fn validate_input_file(metadata: &std::fs::Metadata) -> Result<(), ImageGenerationError> {
    if !metadata.is_file() {
        return Err(ImageGenerationError::InvalidRequest(
            "Input image must be a regular file".to_owned(),
        ));
    }
    if metadata.len() > MAX_GENERATED_IMAGE_BYTES {
        return Err(ImageGenerationError::InvalidRequest(
            "Input image exceeds the 50 MiB limit".to_owned(),
        ));
    }
    Ok(())
}

fn check_input_budget(total: &mut usize, size: usize) -> Result<(), ImageGenerationError> {
    *total = total.saturating_add(size);
    if *total > MAX_RESPONSE_BODY_BYTES {
        return Err(ImageGenerationError::InvalidRequest(
            "Combined input images exceed the 256 MiB memory limit".to_owned(),
        ));
    }
    Ok(())
}

fn endpoint(base_url: &str, editing: bool) -> Result<Url, ImageGenerationError> {
    let mut url = Url::parse(base_url).map_err(|_| {
        ImageGenerationError::InvalidRequest("Image provider base_url is invalid".to_owned())
    })?;
    if !safe_http_url(&url) || url.query().is_some() || url.fragment().is_some() {
        return Err(ImageGenerationError::InvalidRequest(
            "Image provider base_url must be HTTP(S) without credentials, query or fragment"
                .to_owned(),
        ));
    }
    let operation = if editing { "edits" } else { "generations" };
    url.set_path(&format!(
        "{}/images/{operation}",
        url.path().trim_end_matches('/')
    ));
    Ok(url)
}

fn safe_http_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
}

async fn read_body(response: Response, limit: usize) -> Result<Vec<u8>, ImageGenerationError> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(invalid_response("response exceeds the image memory limit"));
    }
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(transport_error)?;
        if body.len().saturating_add(chunk.len()) > limit {
            return Err(invalid_response("response exceeds the image memory limit"));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn api_error(status: u16, body: &[u8]) -> ImageGenerationError {
    #[derive(Deserialize)]
    struct ErrorResponse {
        error: OpenAiImageError,
    }
    let error = serde_json::from_slice::<ErrorResponse>(body)
        .map(|body| body.error)
        .unwrap_or_else(|_| OpenAiImageError {
            message: "Provider returned an unsuccessful image response".to_owned(),
            error_type: None,
            param: None,
            code: None,
        });
    ImageGenerationError::Api {
        status,
        error: Box::new(error),
    }
}

fn redact_error(error: &mut OpenAiImageError, key: &str) {
    error.message = error.message.replace(key, "[redacted]");
    if let Some(value) = error.error_type.as_mut() {
        *value = value.replace(key, "[redacted]");
    }
    if let Some(value) = error.param.as_mut() {
        *value = value.replace(key, "[redacted]");
    }
    if let Some(value) = error.code.as_mut() {
        redact_value(value, key);
    }
}

fn redact_value(value: &mut Value, key: &str) {
    match value {
        Value::String(value) => *value = value.replace(key, "[redacted]"),
        Value::Array(values) => values.iter_mut().for_each(|value| redact_value(value, key)),
        Value::Object(values) => values
            .values_mut()
            .for_each(|value| redact_value(value, key)),
        _ => {}
    }
}

fn transport_error(error: reqwest::Error) -> ImageGenerationError {
    ImageGenerationError::Transport(error.without_url().to_string())
}

fn uncertain_generation_outcome(error: ImageGenerationError) -> ImageGenerationError {
    let hint = "generation result may be unknown; do not automatically resend generation";
    let message = match error {
        ImageGenerationError::Api { status, mut error } => {
            error.message = format!("{}; {hint}", error.message);
            return ImageGenerationError::Api { status, error };
        }
        ImageGenerationError::Transport(message) => message,
        other => other.to_string(),
    };
    ImageGenerationError::Transport(format!("{message}; {hint}"))
}

fn output_processing_timeout() -> ImageGenerationError {
    ImageGenerationError::OutputTimeout { cause: None }
}

pub(super) fn record_output_result(
    images: &mut Vec<super::GeneratedImageArtifact>,
    previous: Option<(usize, ImageGenerationError)>,
    outcome: Result<super::GeneratedImageArtifact, ImageGenerationError>,
    index: usize,
    expired: bool,
) -> Option<(usize, ImageGenerationError)> {
    let failure = match outcome {
        Ok(image) => {
            images.push(image);
            previous
        }
        Err(cause) => previous.or(Some((index, cause))),
    };
    if expired {
        Some(output_timeout_failure(failure, index))
    } else {
        failure
    }
}

fn output_timeout_failure(
    previous: Option<(usize, ImageGenerationError)>,
    index: usize,
) -> (usize, ImageGenerationError) {
    match previous {
        Some((index, cause @ ImageGenerationError::OutputTimeout { .. })) => (index, cause),
        Some((index, cause)) => (
            index,
            ImageGenerationError::OutputTimeout {
                cause: Some(Box::new(cause)),
            },
        ),
        None => (index, output_processing_timeout()),
    }
}

fn invalid_response(message: &str) -> ImageGenerationError {
    ImageGenerationError::InvalidResponse(message.to_owned())
}
