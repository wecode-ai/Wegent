use std::{
    io::Cursor,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

use axum::{
    extract::Multipart,
    http::{header, HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::{DynamicImage, ImageFormat};
use serde_json::{json, Value};

use super::*;

struct Fixture {
    base_url: String,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn spawn_fixture(router: Router) -> Fixture {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind image fixture");
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    Fixture { base_url, server }
}

fn provider(base_url: &str) -> ImageProvider {
    ImageProvider {
        base_url: base_url.to_owned(),
        api_key: Some("fixture-secret".to_owned()),
        default_model: Some("fixture-image".to_owned()),
    }
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut output = Cursor::new(Vec::new());
    DynamicImage::new_rgba8(width, height)
        .write_to(&mut output, ImageFormat::Png)
        .unwrap();
    output.into_inner()
}

#[tokio::test]
async fn image_generation_json_response_is_materialized_as_a_validated_artifact() {
    let bytes = png(2, 3);
    let expected_bytes = bytes.clone();
    let fixture = spawn_fixture(Router::new().route(
        "/v1/images/generations",
        post(
            move |headers: HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(headers[header::AUTHORIZATION], "Bearer fixture-secret");
                assert_eq!(
                    body,
                    json!({"model":"fixture-image","prompt":"Draw a tree", "size":"2x3", "n":1})
                );
                Json(json!({
                    "created": 7,
                    "data": [{"b64_json":STANDARD.encode(bytes),"revised_prompt":"A tree"}]
                }))
            },
        ),
    ))
    .await;
    let workspace = tempfile::tempdir().unwrap();
    let request = ImageRequest {
        prompt: "Draw a tree".to_owned(),
        n: Some(1),
        size: Some("2x3".to_owned()),
        ..Default::default()
    };
    let result = generate_images(&provider(&fixture.base_url), &request, workspace.path())
        .await
        .unwrap();
    assert_eq!(result.created, Some(7));
    assert_eq!(result.images.len(), 1);
    let image = &result.images[0];
    assert_eq!((image.width, image.height), (2, 3));
    assert_eq!(image.mime_type, "image/png");
    assert_eq!(image.revised_prompt.as_deref(), Some("A tree"));
    assert_eq!(std::fs::read(&image.absolute_path).unwrap(), expected_bytes);
    assert!(
        PathBuf::from(&image.absolute_path).starts_with(workspace.path().canonicalize().unwrap())
    );
    let mut modified = expected_bytes;
    modified[30] ^= 1;
    std::fs::write(&image.absolute_path, &modified).unwrap();
    let error = generate_images(&provider(&fixture.base_url), &request, workspace.path())
        .await
        .unwrap_err();
    assert!(error.to_string().contains("existing file was preserved"));
    assert_eq!(std::fs::read(&image.absolute_path).unwrap(), modified);
}

#[tokio::test]
async fn image_edit_sends_original_ordered_images_and_mask_as_multipart() {
    let first = png(2, 3);
    let second = png(4, 5);
    let mask = png(2, 3);
    let expected_parts = vec![
        ("image[]".to_owned(), first.clone()),
        ("image[]".to_owned(), second.clone()),
        ("mask".to_owned(), mask.clone()),
    ];
    let output = png(6, 7);
    let fixture = spawn_fixture(Router::new().route(
        "/v1/images/edits",
        post(move |mut multipart: Multipart| async move {
            let mut parts = Vec::new();
            while let Some(field) = multipart.next_field().await.unwrap() {
                let name = field.name().unwrap().to_owned();
                if field.file_name().is_some() {
                    assert_eq!(field.content_type(), Some("image/png"));
                    parts.push((name, field.bytes().await.unwrap().to_vec()));
                } else {
                    let value = field.text().await.unwrap();
                    match name.as_str() {
                        "model" => assert_eq!(value, "custom-image"),
                        "prompt" => assert_eq!(value, "Edit the first image"),
                        "quality" => assert_eq!(value, "high"),
                        _ => panic!("Unexpected multipart field {name}"),
                    }
                }
            }
            assert_eq!(parts, expected_parts);
            Json(json!({"data":[{"b64_json":STANDARD.encode(output)}]}))
        }),
    ))
    .await;
    let workspace = tempfile::tempdir().unwrap();
    let first_path = workspace.path().join("original.png");
    let second_path = workspace.path().join("reference.png");
    let mask_path = workspace.path().join("mask.png");
    std::fs::write(&first_path, &first).unwrap();
    std::fs::write(&second_path, second).unwrap();
    std::fs::write(&mask_path, mask).unwrap();
    let error = generate_images(
        &provider(&fixture.base_url),
        &ImageRequest {
            prompt: "Edit".to_owned(),
            image: vec![workspace.path().to_path_buf()],
            ..Default::default()
        },
        workspace.path(),
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("regular file"));
    let result = generate_images(
        &provider(&fixture.base_url),
        &ImageRequest {
            prompt: "Edit the first image".to_owned(),
            model: Some("custom-image".to_owned()),
            image: vec![first_path.clone(), second_path],
            mask: Some(mask_path),
            quality: Some("high".to_owned()),
            ..Default::default()
        },
        workspace.path(),
    )
    .await
    .unwrap();
    assert_eq!((result.images[0].width, result.images[0].height), (6, 7));
    assert_eq!(std::fs::read(first_path).unwrap(), first);
}

#[tokio::test]
async fn image_api_error_preserves_standard_fields_without_retry_or_secret() {
    let calls = Arc::new(AtomicUsize::new(0));
    let received = calls.clone();
    let fixture = spawn_fixture(Router::new().route(
        "/v1/images/generations",
        post(move || async move {
            received.fetch_add(1, Ordering::SeqCst);
            (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({"error": {
                    "message":"Quota exceeded for fixture-secret", "type":"rate_limit_error",
                    "param":"n", "code":"quota_exceeded"
                }})),
            )
        }),
    ))
    .await;
    let workspace = tempfile::tempdir().unwrap();
    let error = generate_images(
        &provider(&fixture.base_url),
        &ImageRequest {
            prompt: "Draw a tree".to_owned(),
            ..Default::default()
        },
        workspace.path(),
    )
    .await
    .unwrap_err();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(!error.to_string().contains("fixture-secret"));
    match error {
        ImageGenerationError::Api { status, error } => {
            assert_eq!(status, 429);
            assert_eq!(error.error_type.as_deref(), Some("rate_limit_error"));
            assert_eq!(error.param.as_deref(), Some("n"));
            assert_eq!(error.code, Some(json!("quota_exceeded")));
        }
        other => panic!("Expected a standard API error, got {other}"),
    }
}

#[tokio::test]
async fn image_generation_invalid_receipts_report_unknown_outcomes_without_retry() {
    for body in ["not JSON", "{}", r#"{"data":[]}"#] {
        let calls = Arc::new(AtomicUsize::new(0));
        let received = calls.clone();
        let fixture = spawn_fixture(Router::new().route(
            "/v1/images/generations",
            post(move || async move {
                received.fetch_add(1, Ordering::SeqCst);
                (StatusCode::OK, body)
            }),
        ))
        .await;
        let workspace = tempfile::tempdir().unwrap();
        let error = generate_images(
            &provider(&fixture.base_url),
            &ImageRequest {
                prompt: "Draw".to_owned(),
                ..Default::default()
            },
            workspace.path(),
        )
        .await
        .unwrap_err();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(error.to_string().contains("Invalid image response"));
        assert!(error
            .to_string()
            .contains("result may be unknown; do not automatically resend generation"));
    }
}

#[tokio::test]
async fn image_url_download_never_receives_provider_authentication() {
    let bytes = png(3, 4);
    let output = bytes.clone();
    let fixture = spawn_fixture(Router::new().route(
        "/image.png",
        get(move |headers: HeaderMap| async move {
            assert!(!headers.contains_key(header::AUTHORIZATION));
            ([(header::CONTENT_TYPE, "image/png")], output)
        }),
    ))
    .await;
    let image_url = format!("{}/image.png", fixture.base_url.trim_end_matches("/v1"));
    let api = spawn_fixture(Router::new().route(
        "/v1/images/generations",
        post(move || async move { Json(json!({"data":[{"url":image_url}]})) }),
    ))
    .await;
    let workspace = tempfile::tempdir().unwrap();
    let result = generate_images(
        &provider(&api.base_url),
        &ImageRequest {
            prompt: "Draw".to_owned(),
            ..Default::default()
        },
        workspace.path(),
    )
    .await
    .unwrap();
    assert_eq!(
        std::fs::read(&result.images[0].absolute_path).unwrap(),
        bytes
    );
}

#[tokio::test]
async fn image_processing_failure_preserves_completed_images_and_never_regenerates() {
    for failed_first in [false, true] {
        let bytes = png(2, 3);
        let good = json!({"b64_json":STANDARD.encode(&bytes)});
        let bad = json!({"b64_json":STANDARD.encode(b"not an image")});
        let data = if failed_first {
            vec![bad, good]
        } else {
            vec![good, bad]
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let received = calls.clone();
        let fixture = spawn_fixture(Router::new().route(
            "/v1/images/generations",
            post(move || async move {
                received.fetch_add(1, Ordering::SeqCst);
                Json(json!({"created":7,"data":data}))
            }),
        ))
        .await;
        let workspace = tempfile::tempdir().unwrap();
        let error = generate_images(
            &provider(&fixture.base_url),
            &ImageRequest {
                prompt: "Draw".to_owned(),
                n: Some(2),
                ..Default::default()
            },
            workspace.path(),
        )
        .await
        .unwrap_err();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(error.to_string().contains("Do not submit generation again"));
        match error {
            ImageGenerationError::OutputProcessing {
                created,
                images,
                total,
                failed_index,
                cause,
            } => {
                assert_eq!(created, Some(7));
                assert_eq!((images.len(), total), (1, 2));
                assert_eq!(failed_index, if failed_first { 1 } else { 2 });
                assert_eq!(std::fs::read(&images[0].absolute_path).unwrap(), bytes);
                assert!(matches!(*cause, ImageGenerationError::Artifact(_)));
            }
            other => panic!("Expected saved results and a processing failure, got {other}"),
        }
    }
    assert!(
        serde_json::from_value::<ImageRequest>(json!({"prompt":"Draw","stream":true})).is_err()
    );
}
