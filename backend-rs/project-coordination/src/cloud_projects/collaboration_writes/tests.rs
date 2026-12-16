// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_json::OpaqueJson;

fn definition() -> Value {
    let leader = json!({"kind":"human","id":1});
    json!({"name":"contributors","leader":leader,"members":[leader,{"kind":"agent","id":"2"}]})
}

fn create(input: Value) -> Document {
    Input::parse(input, false)
        .unwrap()
        .0
        .merge(None, &Value::Null, 0)
        .unwrap()
}

#[test]
fn roster_checks_compare_identity_independently_of_display_fields() {
    let mut input = definition();
    input["members"][1] = json!({"kind":"human","id":"1","name":"duplicate"});
    assert_eq!(
        identities(&create(input)).unwrap_err().detail_message(),
        Some("Collaboration group members must be unique")
    );
    let mut input = definition();
    input["stages"] = json!([{"id":"start","name":"Start","assignee":{"kind":"human","id":"1"}}]);
    assert_eq!(
        identities(&create(input)).unwrap_err().detail_message(),
        Some("Collaboration group leader cannot execute a stage")
    );
}

#[test]
fn managed_patch_preserves_binding_and_blocks_roster_mutations() {
    let mut payload = create(definition()).payload;
    payload["metadata"]["personalTeamSource"] = json!({"revision":3});
    payload["status"]["state"] = json!("binding_required");
    let row = CollaborationGroupRow {
        id: 9,
        user_id: 11,
        name: "contributors".to_owned(),
        namespace: "projects/12".to_owned(),
        json: Some(Json(OpaqueJson::from(payload.clone()))),
        created_at: chrono::DateTime::UNIX_EPOCH.naive_utc(),
        updated_at: chrono::DateTime::UNIX_EPOCH.naive_utc(),
    };
    let current = group_response(&row, 7, "12").unwrap();
    let (update, version) =
        Input::parse(json!({"version":1,"description":"revised"}), true).unwrap();
    let result = update.merge(Some(&current), &payload, version).unwrap();
    assert!(!result.validate_roster);
    assert_eq!(
        result.payload["status"],
        json!({"state":"binding_required","version":2})
    );
    assert_eq!(result.payload["metadata"], payload["metadata"]);
    assert_eq!(
        result.payload["spec"]["leader"],
        json!({"kind":"human","id":"1","name":"","responsibility":""})
    );
    assert_eq!(result.payload["spec"]["description"], "revised");
    let (rename, version) = Input::parse(json!({"version":1,"name":"replacement"}), true).unwrap();
    assert_eq!(
        rename
            .merge(Some(&current), &payload, version)
            .err()
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
}

#[test]
fn invalid_patch_requires_an_edit_and_a_positive_version() {
    for input in [
        json!({"version":1}),
        json!({"version":1,"members":[]}),
        json!({"version":0,"description":"edit"}),
    ] {
        assert_eq!(
            Input::parse(input, true).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}

#[test]
fn malformed_path_and_body_use_the_application_validation_envelope() {
    assert_eq!(
        parse_path_id("bad", "project_id").unwrap_err().body_json()["errors"][0]["loc"],
        json!(["path", "project_id"])
    );
    let body = Input::parse(json!([]), false).unwrap_err().body_json();
    assert_eq!(body["errors"][0]["type"], "model_attributes_type");
    assert_eq!(body["errors"][0]["loc"], json!(["body"]));
}

#[test]
fn model_override_belongs_to_the_agent_member_and_rejects_credentials() {
    let mut body = definition();
    let model = json!({"runtime":"codex","provider":"local","model_id":"review","source":"native","cloud_model":null});
    body["members"][1]["model_override"] = model.clone();
    assert_eq!(
        create(body.clone()).payload["spec"]["members"][1]["model_override"],
        model
    );
    body["members"][0]["model_override"] = model;
    assert!(
        Input::parse(body.clone(), false)
            .unwrap()
            .0
            .merge(None, &Value::Null, 0)
            .is_err()
    );
    body["members"][1]["model_override"]["api_key"] = json!("invalid");
    assert!(Input::parse(body, false).is_err());
}

#[test]
fn project_management_does_not_allow_overriding_another_owners_agent() {
    let agent = |owner, namespace: &str, visible| ModelEditor {
        team: Some("2".into()),
        owner,
        namespace: Some(namespace.into()),
        visible,
    };
    assert!(
        required_namespaces(vec![agent(Some(7), "default", 1)], 1, 7)
            .unwrap()
            .is_empty()
    );
    assert!(required_namespaces(vec![agent(Some(8), "default", 1)], 1, 7).is_err());
    assert!(required_namespaces(vec![agent(Some(7), "default", 0)], 1, 7).is_err());
    assert!(required_namespaces(vec![agent(None, "deleted", 1)], 1, 7).is_err());
    assert!(required_namespaces(vec![], 1, 7).is_err());
    assert_eq!(
        required_namespaces(
            vec![agent(Some(8), "team", 1), agent(Some(9), "team", 1)],
            2,
            7
        )
        .unwrap(),
        ["team"]
    );
}
