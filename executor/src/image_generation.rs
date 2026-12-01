// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

mod artifacts;
mod client;

pub(crate) use artifacts::existing_image_artifact;
pub use artifacts::{materialize_generated_image, GeneratedImageArtifact};
pub use client::{generate_images, ImageGenerationClient};

use std::{path::PathBuf, time::Duration};

use serde::{Deserialize, Serialize};

pub const IMAGE_REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
pub const OUTPUT_PROCESSING_TIMEOUT: Duration = Duration::from_secs(120);

/// An OpenAI Images endpoint, independent of the conversation's text model.
#[derive(Clone, Deserialize, Serialize)]
pub struct ImageProvider {
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
}

/// Local image paths become ordered `image[]` multipart parts for image edits.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ImageRequest {
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub image: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub n: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_compression: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_fidelity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_identifier: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ImageGenerationResult {
    pub created: Option<u64>,
    pub images: Vec<GeneratedImageArtifact>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct OpenAiImageError {
    pub message: String,
    #[serde(rename = "type", default)]
    pub error_type: Option<String>,
    #[serde(default)]
    pub param: Option<String>,
    #[serde(default)]
    pub code: Option<serde_json::Value>,
}

#[derive(Debug, thiserror::Error)]
pub enum ImageGenerationError {
    #[error("{0}")]
    InvalidRequest(String),
    #[error("Image API request failed: {0}")]
    Transport(String),
    #[error("Image API returned HTTP {status}: {message}", message = .error.message)]
    Api {
        status: u16,
        error: Box<OpenAiImageError>,
    },
    #[error("Invalid image response: {0}")]
    InvalidResponse(String),
    #[error("Failed to save generated image: {0}")]
    Artifact(String),
    #[error(
        "Image output processing exceeded its {seconds}-second total budget{detail}",
        seconds = OUTPUT_PROCESSING_TIMEOUT.as_secs(),
        detail = .cause.as_ref().map(|cause| format!("; {cause}")).unwrap_or_default()
    )]
    OutputTimeout {
        #[source]
        cause: Option<Box<ImageGenerationError>>,
    },
    #[error(
        "Image provider completed; saved {saved} of {total} images. Processing image {image_index} reported: {cause}. Do not submit generation again",
        saved = .images.len()
    )]
    OutputProcessing {
        created: Option<u64>,
        images: Vec<GeneratedImageArtifact>,
        total: usize,
        image_index: usize,
        #[source]
        cause: Box<ImageGenerationError>,
    },
}

#[cfg(test)]
mod tests;
