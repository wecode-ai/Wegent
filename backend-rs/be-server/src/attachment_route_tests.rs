// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Attachment route selection and registration in the public gateway.

#[test]
fn attachment_detail_is_registered() {
    const PATH: &str = "/api/attachments/:attachment_id";

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered = wegent_attachments::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn attachment_download_is_registered() {
    const PATH: &str = "/api/attachments/:attachment_id/download";

    // `method_bit`: GET.
    const GET: u16 = 1 << 1;
    let registered = wegent_attachments::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn attachment_playback_is_registered() {
    const PATH: &str = "/api/attachments/:attachment_id/playback";

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered = wegent_attachments::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn attachment_video_metadata_is_registered() {
    let registered = wegent_attachments::registered_routes()
        .into_iter()
        .any(|(path, methods)| {
            path == "/api/attachments/upload-video-metadata" && methods & (1 << 5) != 0
        });
    assert!(registered);
}

#[test]
fn internal_attachment_download_is_registered() {
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered = wegent_attachments::registered_routes()
        .into_iter()
        .any(|(path, methods)| {
            path == "/api/internal/attachments/:attachment_id/download" && methods & GET != 0
        });
    assert!(
        registered,
        "GET /api/internal/attachments/:attachment_id/download must be registered"
    );
}

#[test]
fn open_attachment_upload_is_selected() {
    let table = crate::app_test_support::cutover_route_table(&[
        ("/api/v1/attachments/upload", &["POST"]),
        ("/api/attachments/upload", &["POST"]),
    ]);
    assert!(table.matches(&http::Method::POST, "/api/v1/attachments/upload"));
    assert!(!table.matches(&http::Method::GET, "/api/v1/attachments/upload"));
    assert!(table.matches(&http::Method::POST, "/api/attachments/upload"));
}
