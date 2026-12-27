// SPDX-License-Identifier: Apache-2.0

use super::repository::{mysql_literal, public_reply_key, sha256_hex};
use super::*;

#[test]
fn activity_comment_route_is_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/loop-items/:item_id/activity-comments";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    const POST: u16 = 1 << 5;

    let registered =
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|route| route.path == PATH)
            .fold(0, |methods, route| methods | route.methods);
    assert_eq!(registered & (GET | POST), GET | POST);
    assert!(
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>()
            .flat_map(|entry| (entry.0.routes)())
            .any(|route| route.path == format!("{PATH}/:message_id") && route.methods & 1 != 0)
    );
}

#[test]
fn stand_in_rejects_null_policy_and_malformed_mentions() {
    let payload = json!({"body":"text","stand_in":{
        "device_id":"d","task_id":"t","role_id":"r","role_name":"name","message_id":"m"
    }});
    assert!(decode_body(payload.clone()).unwrap().validate().is_ok());
    for key in ["status", "publish_policy"] {
        let mut input = payload.clone();
        input["stand_in"][key] = Value::Null;
        assert!(decode_body(input).is_err());
    }
    let mut input = payload;
    input["mentions"] = json!([{"type":"user","id":"1"}]);
    assert!(decode_body(input).unwrap().validate().is_err());
}

#[test]
fn stand_in_identities_match_the_recorded_reply() {
    let project = "5049883596412196850";
    let item = "WEWORK116DFF-88";
    let device = "0794cef0-5a69-4bc8-817e-2eee56efc01f";
    let task = "stand-in-issue-3ac1bc059859137f38bad976c977d8efa5ea3e3228f9faf61ccaf73ef58e8b95";
    let message = "1f16d6c82434ff4d91be0eaf260e6bbf1681273a886c2f518fb3e24c73893466";
    assert_eq!(
        format!("stand-in:86:{}", sha256_hex(b"@primary")),
        "stand-in:86:364e7a1ad564dfe15b0d8650601064dca679e5fba89087a183ea1d57b409ae7d"
    );
    assert_eq!(
        public_reply_key(project, item, device, task, message),
        "b2773d59596f8d1951711d3d6313e69c7cfa18906695be712b8a59a9d36f2747"
    );
}

#[test]
fn mysql_literal_matches_pymysql_escaping() {
    assert_eq!(
        mysql_literal("{\"summary\": \"\\u6211\", \"quote\": \"'\"}"),
        "'{\\\"summary\\\": \\\"\\\\u6211\\\", \\\"quote\\\": \\\"\\'\\\"}'"
    );
}

#[test]
fn comment_response_matches_the_recorded_projection() {
    let view = json!({
        "messageId": "c45f57ba-1e9f-48f7-9c77-5920f3dd926c",
        "content": "body",
        "sender": {"type": "agent", "id": "stand-in:86:abc", "name": "我的助理"},
        "sequenceNumber": 5582,
        "replyToMessageId": null,
        "rootMessageId": "c45f57ba-1e9f-48f7-9c77-5920f3dd926c",
        "metadata": {"execution_dispatch": "comment_only"},
        "actorUserId": "86",
        "actorDisplayName": "hongyu9",
        "generationSource": "ai",
        "publicationSource": "ai",
        "confirmationState": "pending",
        "traceRef": "c4e39dcdd68087a1422669d2a3a30ee22a1dcbae8aeb50ab3043e182e9045051",
        "traceState": "restricted",
        "createdAt": "2026-12-04T03:35:06+00:00",
        "updatedAt": "2026-12-04T03:35:06+00:00",
    });
    assert_eq!(
        activity_comment_response(&view),
        json!({
            "id": "c45f57ba-1e9f-48f7-9c77-5920f3dd926c",
            "body": "body",
            "author": "我的助理",
            "web_url": null,
            "created_at": "2026-12-04T03:35:06Z",
            "updated_at": "2026-12-04T03:35:06Z",
            "sequence_number": 5582,
            "reply_to_comment_id": null,
            "root_comment_id": "c45f57ba-1e9f-48f7-9c77-5920f3dd926c",
            "mentions": [],
            "stand_in_reply_to": null,
            "actor_user_id": "86",
            "actor_display_name": "hongyu9",
            "generation_source": "ai",
            "publication_source": "ai",
            "confirmation_state": "pending",
            "trace_ref": "c4e39dcdd68087a1422669d2a3a30ee22a1dcbae8aeb50ab3043e182e9045051",
            "trace_state": "restricted",
        })
    );
}

#[test]
fn response_timestamps_use_pydantic_utc_rfc3339() {
    for (source, expected) in [
        ("2026-12-04T03:35:06+00:00", "2026-12-04T03:35:06Z"),
        (
            "2026-12-04T03:35:06.120000+00:00",
            "2026-12-04T03:35:06.120Z",
        ),
        (
            "2026-12-04T03:35:06.123456+00:00",
            "2026-12-04T03:35:06.123456Z",
        ),
        ("2026-12-04T03:35:06+05:30", "2026-12-04T03:35:06+05:30"),
    ] {
        assert_eq!(utc_rfc3339_z(&json!(source)), json!(expected));
    }
}
