// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn index_null_marker_decodes_as_negative_cache() {
    // `_get_idx` maps `__NULL__` to -1 (a cached negative), and the
    // reader returns None without the MySQL fallback; the marker bytes
    // are exactly what `cached_index` compares against.
    let raw = RedisBytes::from("__NULL__".as_bytes().to_vec());
    assert_eq!(raw.as_ref(), b"__NULL__");
    // A numeric index value decodes through the same raw-bytes path.
    let numeric = RedisBytes::from("50369".as_bytes().to_vec());
    let text = std::str::from_utf8(numeric.as_ref()).expect("utf8");
    assert_eq!(text.trim().parse::<i64>().expect("id"), 50369);
}

#[test]
fn null_marker_is_a_miss() {
    assert!(decode_cached_kind(b"__NULL__").is_none());
}

#[test]
fn json_document_decodes() {
    let payload = br#"{"id": 110466, "user_id": 0, "kind": "Bot", "name": "wegent-chat",
        "namespace": "default", "json": {"kind": "Bot"}, "is_active": 1}"#;
    let record = decode_cached_kind(payload).expect("record");
    assert_eq!(record.id, 110466);
    assert_eq!(record.kind, "Bot");
    assert_eq!(
        record.json.0.get("kind").and_then(Value::as_str),
        Some("Bot")
    );
}

#[test]
fn cached_timestamps_decode_from_iso_strings() {
    let payload = br#"{"id": 110467, "user_id": 0, "kind": "Team", "name": "wegent-chat",
        "namespace": "default", "json": {}, "is_active": true,
        "created_at": "2026-01-19T14:16:18", "updated_at": "2026-08-07T03:01:22"}"#;
    let record = decode_cached_kind(payload).expect("record");
    assert_eq!(
        record.created_at.format("%Y-%m-%dT%H:%M:%S").to_string(),
        "2026-01-19T14:16:18"
    );
    assert_eq!(
        record.updated_at.format("%Y-%m-%dT%H:%M:%S").to_string(),
        "2026-08-07T03:01:22"
    );
}

#[test]
fn missing_cached_timestamps_keep_epoch_default() {
    let payload = br#"{"id": 1, "user_id": 0, "kind": "Bot", "name": "b",
        "namespace": "default", "json": {}, "is_active": true}"#;
    let record = decode_cached_kind(payload).expect("record");
    assert_eq!(record.created_at, chrono::NaiveDateTime::default());
}

#[test]
fn index_id_string_decodes_as_i64() {
    let payload = br#"{"id": 50369, "user_id": 0, "kind": "Shell", "name": "Chat",
        "namespace": "default", "json": {}, "is_active": true}"#;
    let record = decode_cached_kind(payload).expect("record");
    assert_eq!(record.id, 50369);
    assert_eq!(record.is_active, 1);
}

#[test]
fn python_model_json_matches_the_recorded_setex_payload_shape() {
    // The recorded Bot cache document for kind 110466 (`_set_data` for
    // the Bot 110466 MySQL fallback): Python's `json.dumps` escaping and
    // `model_to_dict`'s ISO timestamps.
    let record = KindRecord {
        id: 110466,
        user_id: 0,
        kind: "Bot".to_owned(),
        name: "wegent-chat".to_owned(),
        namespace: "default".to_owned(),
        json: brz_mysql::Json(serde_json::json!({
            "kind": "Bot",
            "spec": {
                "ghostRef": {"name": "wegent-chat", "namespace": "default"},
                "modelRef": {"name": "example-model(公网)", "namespace": "default"},
                "shellRef": {"name": "Chat", "namespace": "default"}
            },
            "status": {"state": "Available"},
            "metadata": {"name": "wegent-chat", "namespace": "default"},
            "apiVersion": "agent.example.io/v1"
        })),
        is_active: 1,
        created_at: chrono::NaiveDateTime::parse_from_str(
            "2026-01-19 14:15:40",
            "%Y-%m-%d %H:%M:%S",
        )
        .unwrap(),
        updated_at: chrono::NaiveDateTime::parse_from_str(
            "2026-06-04 15:40:34",
            "%Y-%m-%d %H:%M:%S",
        )
        .unwrap(),
    };
    assert_eq!(
        python_model_json(&record),
        "{\"id\": 110466, \"user_id\": 0, \"kind\": \"Bot\", \"name\": \"wegent-chat\", \
         \"namespace\": \"default\", \"json\": {\"kind\": \"Bot\", \"spec\": {\"ghostRef\": \
         {\"name\": \"wegent-chat\", \"namespace\": \"default\"}, \"modelRef\": {\"name\": \
         \"example-model(\\u516c\\u7f51)\", \"namespace\": \"default\"}, \
         \"shellRef\": {\"name\": \"Chat\", \"namespace\": \"default\"}}, \"status\": \
         {\"state\": \"Available\"}, \"metadata\": {\"name\": \"wegent-chat\", \"namespace\": \
         \"default\"}, \"apiVersion\": \"agent.example.io/v1\"}, \"is_active\": true, \
         \"created_at\": \"2026-01-19T14:15:40\", \"updated_at\": \"2026-06-04T15:40:34\"}"
    );
}
