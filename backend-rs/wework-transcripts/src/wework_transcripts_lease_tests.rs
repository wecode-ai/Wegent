// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Tests for the wework transcript lease request parsing and lease rules.
#![cfg(test)]

use super::*;

use chrono::NaiveDate;

fn datetime(year: i32, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> NaiveDateTime {
    NaiveDate::from_ymd_opt(year, month, day)
        .unwrap()
        .and_hms_opt(hour, minute, second)
        .unwrap()
}

fn request() -> LeaseRequest {
    LeaseRequest {
        client_id: "electron-716693d1-7392-4770-9212-bfc8bb04e2ea".to_string(),
        ttl_seconds: 300,
        title: Some("title".to_string()),
        parent_transcript_id: None,
        forked_at_sequence: None,
    }
}

fn stored() -> StoredLease {
    StoredLease {
        row_id: 307,
        parent_transcript_id: String::new(),
        forked_at_sequence: 0,
        title: "title".to_string(),
        writer_client_id: "electron-716693d1-7392-4770-9212-bfc8bb04e2ea".to_string(),
        writer_fencing_token: 13296,
        writer_lease_expires_at: EPOCH_TIME,
    }
}

fn now() -> NaiveDateTime {
    datetime(2026, 10, 10, 5, 58, 0)
}

#[test]
fn lease_sql_matches_pymysql_datetime_precision() {
    assert_eq!(sql_datetime(now()), "2026-10-10 05:58:00");
    assert_eq!(
        sql_datetime(now() + chrono::Duration::milliseconds(1)),
        "2026-10-10 05:58:00.001000"
    );
}

#[test]
fn expired_lease_increments_the_fencing_token_and_writes_three_columns() {
    let plan = apply_lease_rules(&stored(), &request(), "", 0, now()).unwrap();
    assert_eq!(
        plan.set_clause,
        "writer_fencing_token=13297, \
         writer_lease_expires_at='2026-10-10 06:03:00', \
         updated_at='2026-10-10 05:58:00'"
    );
    assert_eq!(plan.row_id, 307);
}

#[test]
fn active_lease_for_the_same_client_writes_only_the_audit_columns() {
    let mut stored = stored();
    stored.writer_lease_expires_at = datetime(2026, 10, 10, 6, 11, 5);
    let plan = apply_lease_rules(&stored, &request(), "", 0, now()).unwrap();
    assert_eq!(
        plan.set_clause,
        "writer_lease_expires_at='2026-10-10 06:03:00', \
         updated_at='2026-10-10 05:58:00'"
    );
}

#[test]
fn changed_client_and_title_are_written_in_mapper_order() {
    let mut stored = stored();
    stored.writer_client_id = "device-a".to_string();
    stored.title = "old".to_string();
    let mut request = request();
    request.title = Some("new".to_string());
    let plan = apply_lease_rules(&stored, &request, "", 0, now()).unwrap();
    assert_eq!(
        plan.set_clause,
        "title='new', \
         writer_client_id='electron-716693d1-7392-4770-9212-bfc8bb04e2ea', \
         writer_fencing_token=13297, \
         writer_lease_expires_at='2026-10-10 06:03:00', \
         updated_at='2026-10-10 05:58:00'"
    );
}

#[test]
fn active_lease_held_by_another_client_is_rejected() {
    let mut stored = stored();
    stored.writer_lease_expires_at = datetime(2026, 10, 10, 6, 11, 5);
    stored.writer_client_id = "device-a".to_string();
    assert_eq!(
        apply_lease_rules(&stored, &request(), "", 0, now()),
        Err(LeaseError::LeaseHeld)
    );
}

#[test]
fn mismatched_fork_identity_is_rejected() {
    let mut stored = stored();
    stored.parent_transcript_id = "parent-a".to_string();
    stored.forked_at_sequence = 3;
    assert_eq!(
        apply_lease_rules(&stored, &request(), "", 0, now()),
        Err(LeaseError::ForkIdentityConflict)
    );
}

#[test]
fn min_parent_sequence_limits_the_requested_fork_point() {
    let mut stored = stored();
    stored.parent_transcript_id = "parent-a".to_string();
    stored.forked_at_sequence = 4;
    let mut request = request();
    request.parent_transcript_id = Some("parent-a".to_string());
    request.forked_at_sequence = Some(10);
    let plan = apply_lease_rules(&stored, &request, "parent-a", 4, now()).unwrap();
    assert_eq!(
        plan.set_clause,
        "writer_fencing_token=13297, \
         writer_lease_expires_at='2026-10-10 06:03:00', \
         updated_at='2026-10-10 05:58:00'"
    );
}

#[test]
fn missing_client_id_renders_the_pydantic_422_body() {
    let error = parse_lease_request(&json!({"ttlSeconds": 300})).unwrap_err();
    assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let body = error.body_json();
    assert_eq!(body["error_code"], json!(422));
    assert_eq!(body["detail"], json!("Request parameter validation failed"));
    let detail = &body["errors"];
    assert_eq!(detail[0]["type"], "missing");
    assert_eq!(detail[0]["loc"], json!(["body", "clientId"]));
    assert_eq!(detail[0]["msg"], "Field required");
}

#[test]
fn valid_body_parses_with_the_source_defaults() {
    let parsed = parse_lease_request(&json!({"clientId": "device"})).unwrap();
    assert_eq!(parsed.client_id, "device");
    assert_eq!(parsed.ttl_seconds, DEFAULT_TTL_SECONDS);
    assert_eq!(parsed.title, None);
    assert_eq!(parsed.parent_transcript_id, None);
    assert_eq!(parsed.forked_at_sequence, None);
}

#[test]
fn explicit_null_fork_fields_stay_absent() {
    let parsed = parse_lease_request(&json!({"clientId": "device", "title": null,
         "parentTranscriptId": null, "forkedAtSequence": null}))
    .unwrap();
    assert_eq!(parsed.title, None);
    assert_eq!(parsed.parent_transcript_id, None);
    assert_eq!(parsed.forked_at_sequence, None);
}

#[test]
fn ttl_out_of_range_renders_a_422() {
    let error = parse_lease_request(&json!({"clientId": "device", "ttlSeconds": 10})).unwrap_err();
    assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let body = error.body_json();
    assert_eq!(body["detail"], json!("Request parameter validation failed"));
    assert_eq!(body["errors"][0]["type"], "greater_than_equal");
    assert_eq!(body["errors"][0]["loc"], json!(["body", "ttlSeconds"]));
}

#[test]
fn response_renders_camel_case_with_the_source_field_order() {
    let body = wegent_backend_test_support::serialized(TranscriptLeaseResponse {
        transcript_id: "runtime-255518794".to_string(),
        client_id: "electron".to_string(),
        fencing_token: 13297,
        expires_at: "2026-10-10T06:03:00.056044".to_string(),
        current_sequence: 0,
        portable_turn_format: PORTABLE_FORMAT,
        portable_preview: false,
    })
    .unwrap();
    assert_eq!(body["transcriptId"], "runtime-255518794");
    assert_eq!(body["clientId"], "electron");
    assert_eq!(body["fencingToken"], 13297);
    assert_eq!(body["expiresAt"], "2026-10-10T06:03:00.056044");
    assert_eq!(body["currentSequence"], 0);
    assert_eq!(body["portableTurnFormat"], "history-turn.v1.json.aes256gcm");
    assert_eq!(body["portablePreview"], false);
}

#[test]
fn lock_query_appends_for_update_to_the_shared_lookup() {
    let lock_query =
        crate::text_protocol::transcript_by_id_for_update_text_statement(7, "runtime-1");
    assert!(lock_query.ends_with("LIMIT 1 FOR UPDATE"));
    assert!(!lock_query.contains('?'));
}

/// The locked lookup, the insert, and the dirty flush run on one writer
/// transaction: `brz-mysql` rejects a pool-level `FOR UPDATE` read, and the
/// row lock has to span the flush. `db.refresh` follows the commit.
#[test]
fn locking_read_and_flush_run_on_the_writer_transaction() {
    let source = include_str!("wework_transcripts_lease.rs");
    assert!(
        !source.contains("execute(\"COMMIT\", ()"),
        "the scoped transaction commits on return; no bare pool-level COMMIT call"
    );
    let handler = source
        .split("async fn acquire_lease_impl")
        .nth(1)
        .unwrap()
        .split("enum LeaseAttempt")
        .next()
        .unwrap();
    assert!(handler.contains("transaction::run"));
    assert!(
        !handler.contains("FOR_UPDATE"),
        "a pool-level FOR UPDATE read is rejected before reaching MySQL"
    );
    assert!(handler.contains("transcript_refresh_text_statement"));
    // The source endpoint and `get_current_user` share one
    // `Depends(get_db)` session, so the user read is the transaction's
    // first statement, before the row lock.
    let session_read = handler
        .find("session_user_in_transaction")
        .expect("the source session user read belongs to the lease transaction");
    let lock = handler
        .find("acquire_lease_on")
        .expect("the locked attempt runs in the same transaction");
    assert!(
        session_read < lock,
        "the session user read must precede the business statements"
    );
    let worker = source
        .split("async fn acquire_lease_on")
        .nth(1)
        .unwrap()
        .split("fn apply_lease_rules")
        .next()
        .unwrap();
    assert!(worker.contains("transcript_by_id_for_update_text_statement"));
    assert!(worker.contains("transcript_insert_text_statement"));
}

#[test]
fn refresh_query_selects_the_unaliased_row_by_primary_key() {
    assert!(REFRESH_TRANSCRIPT_QUERY.starts_with("SELECT wework_transcripts.id,"));
    assert!(REFRESH_TRANSCRIPT_QUERY.ends_with("WHERE wework_transcripts.id = ?"));
}

#[test]
fn insert_query_uses_the_model_defaults() {
    let sql = text_protocol::transcript_insert_text_statement(
        42,
        "runtime-1",
        "",
        0,
        "Bob's ?",
        "2026-01-01 00:00:01.123456",
        "2026-01-01 00:00:01.123457",
    );
    assert!(sql.ends_with(
        "VALUES (42, 'runtime-1', '', 0, 'Bob\\'s ?', 'active', 0, 0, '', 0, \
         '1970-01-01 00:00:00', '1970-01-01 00:00:00', \
         '2026-01-01 00:00:01.123456', '2026-01-01 00:00:01.123457')"
    ));
}

fn response_bytes(response: &Response) -> &[u8] {
    match response.body() {
        brz_http_server::ResponseBody::Owned(bytes) => bytes,
        other => panic!("unexpected response body: {other:?}"),
    }
}

fn lease_body() -> TranscriptLeaseResponse {
    TranscriptLeaseResponse {
        transcript_id: "runtime-645857292".to_string(),
        client_id: "b51d310d-0c53-4d7d-86c6-5d5b0e0f2ea1".to_string(),
        fencing_token: 13296,
        expires_at: "2026-11-11T05:03:18.000000".to_string(),
        current_sequence: 7,
        portable_turn_format: PORTABLE_FORMAT,
        portable_preview: false,
    }
}

/// The recorded lease cases carry no `Origin` header, and the source
/// `CORSMiddleware` returns before installing its response wrapper, so the
/// source answer carries no `Vary: Origin`. Both the `200` body and the
/// `409` error must leave the gateway CORS boundary for such a request.
#[test]
fn headerless_lease_responses_skip_the_gateway_cors_boundary() {
    let granted = lease_response(Ok(lease_body()), None).unwrap();
    assert_eq!(
        granted.cors_policy(),
        brz_http_server::ResponseCors::Skip,
        "a headerless 200 must not add Vary: Origin"
    );
    let rejected = lease_response(
        Err(transcript_error(
            StatusCode::CONFLICT,
            "fork_identity_conflict",
            "Wework transcript already exists with a different parent",
        )),
        None,
    )
    .unwrap();
    assert_eq!(rejected.status(), StatusCode::CONFLICT);
    assert_eq!(
        rejected.cors_policy(),
        brz_http_server::ResponseCors::Skip,
        "a headerless 409 must not add Vary: Origin"
    );
}

/// A cross-origin request keeps the source's CORS permission set, so the
/// skip above must be keyed on the request's `Origin`, not on the method.
#[test]
fn cross_origin_lease_responses_keep_the_source_cors_policy() {
    for reply in [
        Ok(lease_body()),
        Err(transcript_error(
            StatusCode::CONFLICT,
            "fork_identity_conflict",
            "Wework transcript already exists with a different parent",
        )),
    ] {
        let response = lease_response(reply, Some("https://app.example.test")).unwrap();
        assert_eq!(response.cors_policy(), brz_http_server::ResponseCors::Apply);
    }
}

/// Moving the success body to `Response` must not change its bytes: the
/// recorded answers are the camelCase `TranscriptLeaseResponse` fields.
#[test]
fn rendered_lease_response_keeps_the_model_bytes() {
    let rendered = lease_response(Ok(lease_body()), None).unwrap();
    assert_eq!(rendered.status(), StatusCode::OK);
    assert_eq!(
        String::from_utf8_lossy(response_bytes(&rendered)).as_ref(),
        "{\"transcriptId\":\"runtime-645857292\",\"clientId\":\"b51d310d-0c53-4d7d-86c6-5d5b0e0f2ea1\",\"fencingToken\":13296,\"expiresAt\":\"2026-11-11T05:03:18.000000\",\"currentSequence\":7,\"portableTurnFormat\":\"history-turn.v1.json.aes256gcm\",\"portablePreview\":false}"
    );
}

#[test]
fn snake_case_fork_is_preserved_and_alias_wins() {
    let request = parse_lease_request(&json!({
        "clientId": "device", "client_id": "other",
        "ttl_seconds": "120", "parent_transcript_id": "parent", "forked_at_sequence": 2.0
    }))
    .unwrap();
    assert_eq!(request.client_id, "device");
    assert_eq!(request.ttl_seconds, 120);
    assert_eq!(request.parent_transcript_id.as_deref(), Some("parent"));
    assert_eq!(request.forked_at_sequence, Some(2));
}

#[test]
fn renewal_registers_put_and_validates_the_fencing_token_path() {
    const PUT: u16 = 1 << 6;
    assert!(
        crate::registered_routes()
            .iter()
            .any(|(path, methods)| *path
                == "/api/wework-transcripts/:transcript_id/lease/:fencing_token"
                && methods & PUT != 0)
    );
    assert_eq!(parse_fencing_token("19").unwrap(), 19);
    let err = parse_fencing_token("invalid").unwrap_err();
    assert_eq!(err.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        err.body_json()["errors"][0]["loc"],
        json!(["path", "fencing_token"])
    );
}

async fn renewal_database() -> wegent_backend_test_support::mysql_rows::MysqlRows {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Sql};
    MysqlRows::start_results_with_text_updates(|sql| {
        if sql.contains("FROM users") {
            let row = vec![
                ("users_id", Sql::I32(7)),
                ("users_user_name", Sql::Text("writer".into())),
                ("users_password_hash", Sql::Text(String::new())),
                ("users_email", Sql::Null),
                ("users_git_info", Sql::Text("{}".into())),
                ("users_is_active", Sql::I8(1)),
                ("users_role", Sql::Text("user".into())),
                ("users_auth_source", Sql::Text("local".into())),
                ("users_preferences", Sql::Text("{}".into())),
                ("users_created_at", Sql::DateTime),
                ("users_updated_at", Sql::DateTime),
            ];
            return (row.clone(), vec![row]);
        }
        if sql.ends_with("FOR UPDATE") {
            assert!(sql.contains("wework_transcripts.user_id = 7"));
            let schema = vec![
                ("wework_transcripts_id", Sql::I64(12)),
                (
                    "wework_transcripts_writer_client_id",
                    Sql::Text("client".into()),
                ),
                ("wework_transcripts_writer_fencing_token", Sql::I64(19)),
                ("wework_transcripts_writer_lease_expires_at", Sql::DateTime),
            ];
            if sql.contains("'missing'") {
                return (schema, vec![]);
            }
            let mut row = schema.clone();
            let expiry = if sql.contains("'expired'") {
                "1970-01-01 00:00:00"
            } else {
                "9999-01-01 00:00:00"
            };
            row[3].1 = Sql::Text(expiry.into());
            return (schema, vec![row]);
        }
        if sql.starts_with("UPDATE ") {
            return (vec![], vec![]);
        }
        assert_eq!(sql, text_protocol::transcript_refresh_text_statement(12));
        let row = vec![
            ("transcript_id", Sql::Text("doc".into())),
            ("writer_client_id", Sql::Text("client".into())),
            ("writer_fencing_token", Sql::I64(19)),
            ("writer_lease_expires_at", Sql::DateTime),
            ("current_sequence", Sql::I64(5)),
        ];
        (row.clone(), vec![row])
    })
    .await
}

#[tokio::test]
async fn renewal_updates_only_expiry_and_audit_then_refreshes() {
    let db = renewal_database().await;
    let before = Utc::now().naive_utc();
    let body = json!({
        "clientId": "client",
        "ttlSeconds": 120,
        "title": "unchanged",
        "parentTranscriptId": "ignored"
    });
    let reply = renew_lease_impl(&db.mysql, &"writer".into(), "doc", "19", &body)
        .await
        .unwrap();
    let after = Utc::now().naive_utc();
    assert_eq!(reply.fencing_token, 19);
    assert_eq!(reply.current_sequence, 5);
    assert_eq!(reply.transcript_id, "doc");
    let queries = db.queries();
    assert_eq!(queries.len(), 4);
    assert!(queries[0].contains("FROM users"));
    assert!(queries[1].ends_with("LIMIT 1 FOR UPDATE"));
    let sql = queries[2]
        .strip_prefix("UPDATE wework_transcripts SET writer_lease_expires_at='")
        .unwrap()
        .strip_suffix("' WHERE wework_transcripts.id = 12")
        .unwrap();
    let (expiry, updated) = sql.split_once("', updated_at='").unwrap();
    let parse = |value: &str| NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f").unwrap();
    let start = parse(expiry) - chrono::Duration::seconds(120);
    assert!(
        start >= before - chrono::Duration::microseconds(1)
            && start <= parse(updated)
            && parse(updated) <= after
    );
    let commands = db.requests();
    let commit = commands.iter().position(|r| r.sql == "COMMIT").unwrap();
    assert_eq!(commands[commit - 1].sql, queries[2]);
    assert!(commands[commit + 1..].iter().any(|r| r.sql == queries[3]));
}

#[tokio::test]
async fn renewal_rejects_missing_stale_or_expired_leases_without_writing() {
    let db = renewal_database().await;
    for (id, client, token, expected) in [
        ("missing", "client", "19", StatusCode::NOT_FOUND),
        ("doc", "other", "19", StatusCode::CONFLICT),
        ("doc", "client", "18", StatusCode::CONFLICT),
        ("expired", "client", "19", StatusCode::CONFLICT),
    ] {
        let error = renew_lease_impl(
            &db.mysql,
            &"writer".into(),
            id,
            token,
            &json!({"clientId":client}),
        )
        .await
        .err()
        .unwrap();
        assert_eq!(error.status(), expected);
        if expected == StatusCode::CONFLICT {
            assert_eq!(error.body_json()["detail"]["code"], "lease_invalid");
        }
    }
    assert!(
        db.queries()
            .iter()
            .all(|sql| sql.contains("FROM users") || sql.ends_with("FOR UPDATE"))
    );
}
