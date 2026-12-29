// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_http_server::StatusCode;
use std::time::Duration;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

fn department(id: &str) -> Value {
    json!({"entity_type":"namespace","entity_id":id,"display_name":"Engineering"})
}

const KEY: Option<&str> = Some("site-access-12345678");

#[test]
fn access_put_and_get_are_both_registered() {
    const GET: u16 = 1 << 1;
    const PUT: u16 = 1 << 6;
    let routes = crate::registered_routes();
    for bit in [GET, PUT] {
        let matching = routes
            .iter()
            .filter(|(path, methods)| *path == "/api/sites/:siteid/access" && methods & bit != 0);
        assert_eq!(matching.count(), 1);
    }
}

#[test]
fn legacy_grants_and_explicit_department_removal_are_distinct() {
    let payload = |input| prepare(KEY, input, "owner").unwrap().1;
    assert_eq!(
        payload(
            json!({"audience":"custom","subjects":[" z+1 ","A.b_-"],"department_targets":null})
        ),
        json!({"username":"owner","target":"inner","audience":"custom","subjects":"A.b_-,z+1"})
    );
    assert_eq!(
        payload(
            json!({"audience":"owner","department_targets":[],"expected_revision_number":"2.0"})
        ),
        json!({"username":"owner","target":"inner","audience":"owner","department_targets":[],"expected_revision_number":2})
    );
    assert_eq!(
        payload(json!({"audience":"login","subjects":[]})),
        json!({"username":"owner","target":"inner","audience":"login"})
    );
}

#[test]
fn typed_targets_keep_matching_ids_distinct() {
    let org = json!({"entity_type":"org_department","entity_id":"7","display_name":"Team"});
    let input = json!({"audience":"custom","department_targets":[org,department("7")],"expected_revision_number":1});
    let (_, payload) = prepare(KEY, input, "owner").unwrap();
    assert_eq!(payload["department_targets"], json!([department("7"), org]));
}

#[test]
fn mixed_grants_accept_both_limits() {
    let accounts: Vec<_> = (0..1000).rev().map(|i| format!(" member{i:03} ")).collect();
    let departments: Vec<_> = (1..=100)
        .rev()
        .map(|i| department(&i.to_string()))
        .collect();
    let input = json!({"audience":"custom","subjects":accounts,"department_targets":departments,"expected_revision_number":1});
    let (_, payload) = prepare(KEY, input, "owner").unwrap();
    let subjects = payload["subjects"].as_str().unwrap();
    assert!(subjects.starts_with("member000,member001,"));
    assert_eq!(subjects.split(',').count(), 1000);
    let ids = payload["department_targets"].as_array().unwrap();
    assert_eq!(ids.len(), 100);
    assert_eq!(
        &ids[..3],
        &[department("1"), department("10"), department("100")]
    );
}

#[test]
fn revisions_above_i64_max_are_accepted() {
    let large = 9_223_372_036_854_775_808_u64;
    for revision in [json!(large), json!("9223372036854775808")] {
        let (_, payload) = prepare(
            KEY,
            json!({"audience":"custom","department_targets":[department("7")],"expected_revision_number":revision}),
            "owner",
        )
        .unwrap();
        assert_eq!(payload["expected_revision_number"], json!(large));
    }
    let err = prepare(
        KEY,
        json!({"audience":"owner","expected_revision_number":0}),
        "owner",
    )
    .unwrap_err();
    let error = &err.body_json()["errors"][0];
    assert_eq!(error["type"], "greater_than_equal");
    assert_eq!(error["input"], 0);
}

#[test]
fn rejects_malformed_revision_strings() {
    for invalid in ["++2", "+-2", "1__0", "0x10"] {
        let err = prepare(
            KEY,
            json!({"audience":"owner","expected_revision_number":invalid}),
            "owner",
        )
        .unwrap_err();
        let error = &err.body_json()["errors"][0];
        assert_eq!(error["type"], "int_parsing", "{invalid}");
        assert_eq!(error["input"], invalid);
    }
}

#[test]
fn json_decode_errors_match_python_escapes_and_columns() {
    let error = decode(br#"{"a":"\x"}"#, Some("application/json")).unwrap_err();
    let body = error.body_json();
    assert_eq!(body["errors"][0]["loc"], json!(["body", 6]));
    assert_eq!(body["errors"][0]["ctx"]["error"], "Invalid \\escape");
    let error = decode("{\"é\":1,}".as_bytes(), Some("application/json")).unwrap_err();
    let body = error.body_json();
    assert_eq!(body["errors"][0]["loc"], json!(["body", 7]));
    assert_eq!(
        body["errors"][0]["ctx"]["error"],
        "Expecting property name enclosed in double quotes"
    );
}

#[test]
fn invalid_grants_report_the_original_input_and_location() {
    for (input, loc, kind) in [
        (json!({"audience":"custom"}), json!(["body"]), "value_error"),
        (
            json!({"audience":"all","subjects":[" user "]}),
            json!(["body"]),
            "value_error",
        ),
        (
            json!({"audience":"owner","department_targets":[]}),
            json!(["body"]),
            "value_error",
        ),
        (
            json!({"audience":"custom","department_targets":[department("7")]}),
            json!(["body"]),
            "value_error",
        ),
        (
            json!({"audience":"custom","subjects":["abc,user"]}),
            json!(["body", "subjects"]),
            "value_error",
        ),
        (
            json!({"audience":"custom","subjects":[" a","a"]}),
            json!(["body", "subjects"]),
            "value_error",
        ),
        (
            json!({"audience":"custom","department_targets":[department("01")]}),
            json!(["body", "department_targets"]),
            "value_error",
        ),
        (
            json!({"audience":"custom","department_targets":[department("7"),department("7")]}),
            json!(["body", "department_targets"]),
            "value_error",
        ),
        (
            json!({"audience":"custom","department_targets":[{"entity_type":"unknown","entity_id":"7","display_name":"Group"}],"expected_revision_number":1}),
            json!(["body", "department_targets", 0]),
            "value_error",
        ),
        (
            json!({"audience":"custom","department_targets":[7]}),
            json!(["body", "department_targets", 0]),
            "value_error",
        ),
        (
            json!({"audience":"custom","department_targets":vec![department("1");101]}),
            json!(["body", "department_targets"]),
            "too_long",
        ),
        (
            json!({"audience":"custom","subjects":vec!["a";1001]}),
            json!(["body", "subjects"]),
            "too_long",
        ),
        (
            json!({"audience":"custom","expected_revision_number":0}),
            json!(["body", "expected_revision_number"]),
            "greater_than_equal",
        ),
        (
            json!({"audience":"all","username":"other"}),
            json!(["body", "username"]),
            "extra_forbidden",
        ),
    ] {
        let err = prepare(KEY, input.clone(), "owner").unwrap_err();
        assert_eq!(err.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let errors = &err.body_json()["errors"];
        assert_eq!(errors.as_array().unwrap().len(), 1);
        assert_eq!(errors[0]["loc"], loc);
        assert_eq!(errors[0]["type"], kind);
        if loc == json!(["body"]) {
            assert_eq!(errors[0]["input"], input);
        }
    }
}

#[test]
fn reports_header_and_body_errors_in_fastapi_order() {
    for (key, kind) in [
        (None, "missing"),
        (Some("short"), "string_too_short"),
        (Some("a".repeat(129).as_str()), "string_too_long"),
    ] {
        let err = prepare(key, json!({"audience":"bad"}), "owner").unwrap_err();
        let body = err.body_json();
        assert_eq!(body["error_code"], 422);
        assert_eq!(
            body["errors"][0]["loc"],
            json!(["header", "Idempotency-Key"])
        );
        assert_eq!(body["errors"][0]["type"], kind);
        assert_eq!(body["errors"][1]["type"], "literal_error");
    }
    let malformed = decode(b"{", None).unwrap_err().body_json();
    assert_eq!(malformed["errors"][0]["loc"], json!(["body", 1]));
}

async fn serve(listener: TcpListener, status: &str, response: Value) -> (String, Value) {
    let mut stream = BufReader::new(listener.accept().await.unwrap().0);
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        assert_ne!(stream.read_line(&mut head).await.unwrap(), 0);
    }
    let head = head.to_ascii_lowercase();
    let len = head
        .lines()
        .find_map(|line| line.strip_prefix("content-length: "))
        .unwrap()
        .parse()
        .unwrap();
    let mut bytes = vec![0; len];
    stream.read_exact(&mut bytes).await.unwrap();
    let body = response.to_string();
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(reply.as_bytes()).await.unwrap();
    (head, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn department_only_write_and_conflict_preserve_the_sites_contract() {
    let policy = json!({"id":"policy","project_id":"project","target":"inner","audience":"custom",
        "subjects":[],"department_targets":[department("10"),department("7")],
        "department_sharing":true,"revision_number":3,"created_by":"owner","created_at":"2025-02-03T04:05:06Z"});
    let mut coerced = policy.clone();
    coerced["department_sharing"] = json!("true");
    coerced["revision_number"] = json!("3");
    for (status, response) in [
        ("200 OK", policy.clone()),
        ("200 OK", coerced),
        (
            "409 Conflict",
            json!({"detail":{"code":"revision_conflict"}}),
        ),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = SitesClient::with_settings(
            format!("http://{}", listener.local_addr().unwrap()),
            "",
            Duration::from_secs(2),
        )
        .unwrap();
        let input = json!({"audience":"custom","department_targets":[department("7"),department("10")],"expected_revision_number":2});
        let (key, input) = prepare(KEY, input, "owner").unwrap();
        let ((head, body), result) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(
                serve(listener, status, response.clone()),
                replace(&client, "a/b", "owner", key, Some("req-site-access"), input)
            )
        })
        .await
        .expect("Sites PUT did not complete");
        assert!(head.starts_with("put /api/v1/projects/a%2fb/access http/1.1"));
        for header in [
            "x-wegent-username: owner",
            "x-site-access-policy-version: 3",
            "idempotency-key: site-access-12345678",
            "x-request-id: req-site-access",
        ] {
            assert!(head.lines().any(|line| line == header));
        }
        assert_eq!(
            body,
            json!({"username":"owner","target":"inner","audience":"custom","department_targets":[department("10"),department("7")],"expected_revision_number":2})
        );
        if status == "200 OK" {
            assert_eq!(serde_json::to_value(result.unwrap()).unwrap(), policy);
        } else {
            let error = result.unwrap_err();
            assert_eq!(error.status(), StatusCode::CONFLICT);
            assert_eq!(error.body_json(), response);
        }
    }
}
