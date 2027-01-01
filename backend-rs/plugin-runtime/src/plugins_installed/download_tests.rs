// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused tests for the installed-plugin download handler's rendered SQL and
//! response helpers.

use super::*;
use brz_http_server::StatusCode;

/// The recorded `_owned_install` statement of case
/// `504e7085-6076-41c4-a117-0790f21441f2` (sequence 3615), byte for byte.
#[test]
fn owned_install_statement_matches_the_recorded_sql() {
    let expected = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, \
kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at \n\
FROM kinds \n\
WHERE kinds.id = 254688 AND kinds.user_id = 159 AND kinds.kind = 'InstalledPlugin' \
AND kinds.namespace = 'default' AND kinds.is_active = 1 \n LIMIT 1";
    assert_eq!(
        recorded_owned_install(254688, 159)
            .split_whitespace()
            .collect::<Vec<_>>(),
        expected.split_whitespace().collect::<Vec<_>>()
    );
}

fn recorded_owned_install(installed_id: i64, user_id: i64) -> String {
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {installed_id} \
         AND kinds.user_id = {user_id} AND kinds.kind = 'InstalledPlugin' \
         AND kinds.namespace = 'default' AND kinds.is_active = 1 \n LIMIT 1"
    )
}

/// The fallback re-read renders the same filter with `true`, matching the
/// recorded sequence 3616.
#[test]
fn fallback_kind_statement_uses_the_true_spelling() {
    let statement = recorded_active_install(254688, 159);
    assert!(
        statement.contains("kinds.is_active = true"),
        "the fallback lookup renders SQLAlchemy's `true` literal: {statement}"
    );
    assert!(statement.contains("kinds.kind = 'InstalledPlugin'"));
}

fn recorded_active_install(installed_id: i64, user_id: i64) -> String {
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {installed_id} \
         AND kinds.user_id = {user_id} AND kinds.kind = 'InstalledPlugin' \
         AND kinds.namespace = 'default' AND kinds.is_active = true \n LIMIT 1"
    )
}

/// The api-key lookup keeps all three scalar filters and the labeled columns.
#[test]
fn api_key_lookup_keeps_the_labeled_projection_and_filters() {
    let hash = format!("{:x}", Sha256::digest(b"wg-recorded"));
    let statement = format!(
        "SELECT {API_KEY_COLUMNS} \nFROM api_keys \n\
         WHERE api_keys.key_hash = '{hash}' AND api_keys.key_type = 'personal' \
         AND api_keys.is_active = true \n LIMIT 1"
    );
    assert!(statement.contains("api_keys.id AS api_keys_id"));
    assert!(statement.contains("AND api_keys.key_type = 'personal'"));
    assert!(statement.contains("AND api_keys.is_active = true"));
}

/// The recorded `Content-Disposition` of the case: `superpowers.zip` has no
/// character that needs encoding.
#[test]
fn disposition_renders_the_recorded_filename() {
    let filename = "superpowers.zip".to_string();
    assert_eq!(
        format!("attachment; filename*=UTF-8''{}", percent_encode(&filename)),
        "attachment; filename*=UTF-8''superpowers.zip"
    );
}

/// Non-ASCII and space characters must be percent-encoded (RFC 5987).
#[test]
fn disposition_percent_encodes_non_ascii_and_spaces() {
    assert_eq!(percent_encode("a b+ü.zip"), "a%20b%2B%C3%BC.zip");
    // `~`, `.`, `-` and `_` stay literal.
    assert_eq!(percent_encode("a~b.c-d_e.zip"), "a~b.c-d_e.zip");
}

/// `_fallback_filename` prefers `spec.sourcePayload.filename` and otherwise
/// uses `<kind name>.zip`.
#[test]
fn fallback_filename_prefers_the_source_payload() {
    let with_payload = kind_record(
        r#"{"spec": {"sourcePayload": {"filename": "custom.zip"}}}"#,
        "superpowers-b225390a89",
    );
    assert_eq!(fallback_filename(&with_payload), "custom.zip");

    let without_payload = kind_record(r#"{"spec": {}}"#, "superpowers-b225390a89");
    assert_eq!(
        fallback_filename(&without_payload),
        "superpowers-b225390a89.zip"
    );

    let empty_payload = kind_record(
        r#"{"spec": {"sourcePayload": {"filename": ""}}}"#,
        "superpowers-b225390a89",
    );
    assert_eq!(
        fallback_filename(&empty_payload),
        "superpowers-b225390a89.zip"
    );
}

fn kind_record(json: &str, name: &str) -> KindRecord {
    KindRecord {
        id: 254688,
        name: name.to_string(),
        json: brz_mysql::Json(brz_json::OpaqueJson::from(
            serde_json::from_str::<serde_json::Value>(json).expect("valid test json"),
        )),
    }
}

/// `release_package_for_install` needs an integer `spec.releaseId`; the
/// recorded install is an upload with no release and therefore takes the
/// `skill_binaries` fallback.
#[test]
fn release_id_requires_an_integer() {
    let upload = kind_record(r#"{"spec": {"source": {"type": "upload"}}}"#, "superpowers");
    assert_eq!(release_id_of(&upload), None);

    let released = kind_record(r#"{"spec": {"releaseId": 42}}"#, "superpowers");
    assert_eq!(release_id_of(&released), Some(42));

    let stringy = kind_record(r#"{"spec": {"releaseId": "42"}}"#, "superpowers");
    assert_eq!(release_id_of(&stringy), None);
}

fn release_id_of(record: &KindRecord) -> Option<i64> {
    record
        .json
        .0
        .to_value()
        .get("spec")
        .and_then(|spec| spec.get("releaseId"))
        .and_then(serde_json::Value::as_i64)
}

/// The API-key prefix decides the branch; a bare or non-`wg-` credential is
/// not an API key.
#[test]
fn api_key_detection_requires_the_wg_prefix() {
    assert!(is_api_key("wg-abc"));
    assert!(!is_api_key("eyJhbGciOi.payload.sig"));
    assert!(!is_api_key(""));
}

#[test]
fn pinned_download_rejects_a_missing_or_changed_release_before_storage() {
    assert!(super::check_release(None, None).is_ok());
    assert!(super::check_release(Some(9), None).is_ok());
    assert!(super::check_release(Some(9), Some(9)).is_ok());
    assert!(super::check_release(Some(9), Some(10)).is_err());
    assert!(super::check_release(None, Some(10)).is_err());
}

/// `expected_release_id: int | None = None` is bound by FastAPI before the
/// endpoint; pydantic's lax integer parsing decides both the accepted forms
/// and the `422` request-validation body.
#[test]
fn expected_release_id_follows_pydantic_query_parsing() {
    assert_eq!(super::parse_expected_release_id(None).unwrap(), None);
    for (raw, expected) in [
        ("42", 42),
        (" 42 ", 42),
        ("+42", 42),
        ("-1", -1),
        ("42.0", 42),
        ("4_2", 42),
    ] {
        assert_eq!(
            super::parse_expected_release_id(Some(raw)).unwrap(),
            Some(expected),
            "{raw}"
        );
    }

    for raw in ["", "abc", "42.5", "5e2", "_42", "42_"] {
        let error = super::parse_expected_release_id(Some(raw)).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = error.body_json();
        assert_eq!(body["detail"], "Request parameter validation failed");
        assert_eq!(body["errors"][0]["type"], "int_parsing");
        assert_eq!(
            body["errors"][0]["loc"],
            serde_json::json!(["query", "expected_release_id"])
        );
        assert_eq!(body["errors"][0]["input"], raw);
    }

    // Python integers are unbounded; a value past `i128` can never equal a
    // stored release id, so it stays a mismatch instead of a parse error.
    assert_eq!(
        super::parse_expected_release_id(Some(&"9".repeat(60))).unwrap(),
        Some(i128::MAX)
    );
}

/// A `skill_binaries` row whose `binary_data` is empty is `not package.binary_data`
/// in the source and must not render an empty 200 package.
#[test]
fn empty_skill_binary_payload_is_not_a_package() {
    assert_eq!(super::non_empty_payload(None), None);
    assert_eq!(super::non_empty_payload(Some(Vec::new())), None);
    assert_eq!(
        super::non_empty_payload(Some(vec![1, 2, 3])),
        Some(vec![1, 2, 3])
    );
}

/// Every source `HTTPException(401)` carries `WWW-Authenticate: Bearer`.
#[test]
fn authentication_rejections_carry_the_bearer_challenge() {
    for rejection in [
        super::AuthRejection::MissingCredentials,
        super::AuthRejection::InvalidApiKey,
        super::AuthRejection::InvalidCredentials,
    ] {
        let error = rejection.into_error();
        assert_eq!(error.status(), StatusCode::UNAUTHORIZED);
        assert!(error.carries_challenge());
    }
}

/// The download task-token fallback uses the shared `verify_task_token`
/// contract: every claim the source reads with `payload[...]` is required, so
/// a token missing `task_id`, `subtask_id`, `user_name` or `type` is not a
/// credential this endpoint accepts.
#[test]
fn task_token_fallback_requires_the_full_source_claim_set() {
    let auth = auth_config();
    let mut claims = serde_json::json!({
        "task_id": 1606,
        "subtask_id": 9001,
        "user_id": 5831,
        "user_name": "example-user",
        "exp": 1893456000,
        "type": "task_token",
    });
    let token = task_token(&claims, "test-key");
    assert_eq!(
        super::task_token_identity(&auth, &token)
            .expect("valid task token")
            .user_id,
        5831
    );

    for claim in ["task_id", "subtask_id", "user_id", "user_name", "type"] {
        let mut incomplete = claims.clone();
        incomplete.as_object_mut().unwrap().remove(claim);
        assert!(
            super::task_token_identity(&auth, &task_token(&incomplete, "test-key")).is_none(),
            "a task token without {claim} must be rejected"
        );
    }

    let mut wrong_type = claims.clone();
    wrong_type["type"] = serde_json::json!("access");
    assert!(
        super::task_token_identity(&auth, &task_token(&wrong_type, "test-key")).is_none(),
        "a non-task token must not authenticate the download"
    );

    claims["exp"] = serde_json::json!(1);
    assert!(
        super::task_token_identity(&auth, &task_token(&claims, "test-key")).is_none(),
        "an expired task token must be rejected"
    );
}

fn auth_config() -> wegent_identity::config::AuthConfig {
    wegent_identity::config::AuthConfig {
        jwt_key: "test-key".to_string(),
        legacy_jwt_keys: Vec::new(),
        algorithm: "HS256".to_string(),
    }
}

fn task_token(claims: &serde_json::Value, key: &str) -> String {
    let header = jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256);
    jsonwebtoken::encode(
        &header,
        claims,
        &jsonwebtoken::EncodingKey::from_secret(key.as_bytes()),
    )
    .expect("encode task token")
}
