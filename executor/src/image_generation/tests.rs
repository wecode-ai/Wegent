use std::{
    io::Cursor,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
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
    assert!(PathBuf::from(&image.absolute_path)
        .canonicalize()
        .unwrap()
        .starts_with(workspace.path().canonicalize().unwrap()));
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
    for (status_code, uncertain) in [
        (StatusCode::TOO_MANY_REQUESTS, false),
        (StatusCode::BAD_GATEWAY, true),
        (StatusCode::GATEWAY_TIMEOUT, true),
    ] {
        let calls = Arc::new(AtomicUsize::new(0));
        let received = calls.clone();
        let fixture = spawn_fixture(Router::new().route(
            "/v1/images/generations",
            post(move || async move {
                received.fetch_add(1, Ordering::SeqCst);
                (
                    status_code,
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
        assert_eq!(
            error.to_string().contains("result may be unknown"),
            uncertain
        );
        assert_eq!(
            error
                .to_string()
                .contains("do not automatically resend generation"),
            uncertain
        );
        match error {
            ImageGenerationError::Api { status, error } => {
                assert_eq!(status, status_code.as_u16());
                assert_eq!(error.error_type.as_deref(), Some("rate_limit_error"));
                assert_eq!(error.param.as_deref(), Some("n"));
                assert_eq!(error.code, Some(json!("quota_exceeded")));
            }
            other => panic!("Expected a standard API error, got {other}"),
        }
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
    for (failed_first, invalid_item) in [(false, false), (true, false), (false, true), (true, true)]
    {
        let bytes = png(2, 3);
        let good = json!({"b64_json":STANDARD.encode(&bytes)});
        let bad = if invalid_item {
            Value::Null
        } else {
            json!({"b64_json":STANDARD.encode(b"not an image")})
        };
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
                image_index,
                cause,
            } => {
                assert_eq!(created, Some(7));
                assert_eq!((images.len(), total), (1, 2));
                assert_eq!(image_index, if failed_first { 1 } else { 2 });
                assert_eq!(std::fs::read(&images[0].absolute_path).unwrap(), bytes);
                assert!(if invalid_item {
                    matches!(*cause, ImageGenerationError::InvalidResponse(_))
                } else {
                    matches!(*cause, ImageGenerationError::Artifact(_))
                });
            }
            other => panic!("Expected saved results and a processing failure, got {other}"),
        }
    }
    assert!(
        serde_json::from_value::<ImageRequest>(json!({"prompt":"Draw","stream":true})).is_err()
    );
}

#[tokio::test]
async fn image_processing_deadline_preserves_saved_images_and_stops_remaining_downloads() {
    let inline_bytes = png(2, 3);
    let downloaded_bytes = png(4, 5);
    let output = downloaded_bytes.clone();
    let downloads = Arc::new(AtomicUsize::new(0));
    let first_download = downloads.clone();
    let blocked_download = downloads.clone();
    let unused_download = downloads.clone();
    let (events, mut received) = tokio::sync::mpsc::unbounded_channel();
    let first_started = events.clone();
    let release = Arc::new(tokio::sync::Notify::new());
    let first_release = release.clone();
    let files = spawn_fixture(
        Router::new()
            .route(
                "/first.png",
                get(move || async move {
                    first_download.fetch_add(1, Ordering::SeqCst);
                    first_started.send("first").unwrap();
                    first_release.notified().await;
                    ([(header::CONTENT_TYPE, "image/png")], output)
                }),
            )
            .route(
                "/blocked.png",
                get(move || async move {
                    blocked_download.fetch_add(1, Ordering::SeqCst);
                    events.send("blocked").unwrap();
                    std::future::pending::<()>().await;
                    Vec::<u8>::new()
                }),
            )
            .route(
                "/unused.png",
                get(move || async move {
                    unused_download.fetch_add(1, Ordering::SeqCst);
                    Vec::<u8>::new()
                }),
            ),
    )
    .await;
    let file_base = files.base_url.trim_end_matches("/v1");
    let receipt = json!({"created":7,"data":[
        {"b64_json":STANDARD.encode(&inline_bytes)},
        {"url":format!("{file_base}/first.png")},
        {"url":format!("{file_base}/blocked.png")},
        {"url":format!("{file_base}/unused.png")}
    ]});
    let calls = Arc::new(AtomicUsize::new(0));
    let generation = calls.clone();
    let api = spawn_fixture(Router::new().route(
        "/v1/images/generations",
        post(move || async move {
            generation.fetch_add(1, Ordering::SeqCst);
            Json(receipt)
        }),
    ))
    .await;
    let workspace = tempfile::tempdir().unwrap();
    let output_path = workspace.path().to_owned();
    let configured = provider(&api.base_url);
    let result = tokio::spawn(async move {
        generate_images(
            &configured,
            &ImageRequest {
                prompt: "Draw".to_owned(),
                ..Default::default()
            },
            &output_path,
        )
        .await
    });
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), received.recv())
            .await
            .expect("first download started"),
        Some("first")
    );
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(80)).await;
    tokio::time::resume();
    release.notify_one();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), received.recv())
            .await
            .expect("second download started"),
        Some("blocked")
    );
    tokio::time::pause();
    tokio::time::advance(
        OUTPUT_PROCESSING_TIMEOUT - Duration::from_secs(80) + Duration::from_secs(1),
    )
    .await;
    tokio::time::resume();
    let error = tokio::time::timeout(Duration::from_secs(2), result)
        .await
        .expect("aggregate deadline returned partial artifacts")
        .unwrap()
        .unwrap_err();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(downloads.load(Ordering::SeqCst), 2);
    match error {
        ImageGenerationError::OutputProcessing {
            created,
            images,
            total,
            image_index,
            cause,
        } => {
            assert_eq!(created, Some(7));
            assert_eq!((images.len(), total, image_index), (2, 4, 3));
            assert_eq!(
                std::fs::read(&images[0].absolute_path).unwrap(),
                inline_bytes
            );
            assert_eq!(
                std::fs::read(&images[1].absolute_path).unwrap(),
                downloaded_bytes
            );
            assert!(cause.to_string().contains("total budget"));
            assert!(matches!(*cause, ImageGenerationError::OutputTimeout { .. }));
        }
        other => panic!("Expected saved results at the aggregate deadline, got {other}"),
    }
}

#[tokio::test(start_paused = true)]
async fn expired_prepared_image_is_discarded_without_publishing_or_leaving_staging_files() {
    let workspace = tempfile::tempdir().unwrap();
    let path = artifacts::canonical_workspace(workspace.path()).unwrap();
    let prepared = artifacts::prepare_generated_image(&png(2, 3), &path).unwrap();
    let output = path.join("outputs/generated-images");
    assert_eq!(std::fs::read_dir(&output).unwrap().count(), 1);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    tokio::time::advance(Duration::from_secs(2)).await;
    let error = client::publish_prepared(prepared, deadline)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("total budget"));
    assert_eq!(std::fs::read_dir(output).unwrap().count(), 0);
}

#[tokio::test(start_paused = true)]
async fn image_output_deadline_reports_keep_committed_files_and_original_error_types() {
    let workspace = tempfile::tempdir().unwrap();
    let path = artifacts::canonical_workspace(workspace.path()).unwrap();
    let bytes = png(2, 3);
    let prepared = artifacts::prepare_generated_image(&bytes, &path).unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    let committed = client::publish_prepared(prepared, deadline).await.unwrap();
    tokio::time::advance(Duration::from_secs(2)).await;
    let mut images = Vec::new();
    let (image_index, cause) = client::record_output_result(
        &mut images,
        None,
        Ok(committed),
        1,
        tokio::time::Instant::now() >= deadline,
    )
    .unwrap();
    assert_eq!((images.len(), image_index), (1, 1));
    assert_eq!(std::fs::read(&images[0].absolute_path).unwrap(), bytes);
    assert!(matches!(
        cause,
        ImageGenerationError::OutputTimeout { cause: None }
    ));
    let reported = ImageGenerationError::OutputProcessing {
        created: Some(7),
        images,
        total: 1,
        image_index,
        cause: Box::new(cause),
    }
    .to_string();
    assert!(reported.contains("saved 1 of 1"));
    assert!(reported.contains("Processing image 1 reported"));
    assert!(reported.contains("total budget"));
    assert!(!reported.contains("remaining"));

    let originals = [
        ImageGenerationError::Artifact("disk failure".into()),
        ImageGenerationError::InvalidResponse("bad item".into()),
        ImageGenerationError::Api {
            status: 504,
            error: Box::new(OpenAiImageError {
                message: "gateway receipt".into(),
                error_type: Some("gateway_error".into()),
                param: Some("n".into()),
                code: Some(json!("gateway_timeout")),
            }),
        },
    ];
    for (kind, original) in originals.into_iter().enumerate() {
        let original_message = original.to_string();
        let mut images = Vec::new();
        let (index, failure) =
            client::record_output_result(&mut images, None, Err(original), 3, true).unwrap();
        let message = failure.to_string();
        assert!(message.ends_with(&original_message));
        assert_eq!(message.matches("total budget").count(), 1);
        let (repeated_index, repeated) = client::record_output_result(
            &mut images,
            Some((index, failure)),
            Err(ImageGenerationError::InvalidResponse(
                "later failure".into(),
            )),
            4,
            true,
        )
        .unwrap();
        assert_eq!(repeated_index, 3);
        assert_eq!(repeated.to_string(), message);
        let ImageGenerationError::OutputTimeout {
            cause: Some(source),
        } = repeated
        else {
            panic!("Expected one deadline report with the original typed source");
        };
        match (kind, *source) {
            (0, ImageGenerationError::Artifact(message)) => assert_eq!(message, "disk failure"),
            (1, ImageGenerationError::InvalidResponse(message)) => assert_eq!(message, "bad item"),
            (2, ImageGenerationError::Api { status, error }) => {
                assert_eq!(status, 504);
                assert_eq!(error.error_type.as_deref(), Some("gateway_error"));
                assert_eq!(error.param.as_deref(), Some("n"));
                assert_eq!(error.code, Some(json!("gateway_timeout")));
            }
            _ => panic!("The original image error type changed"),
        }
    }
}
