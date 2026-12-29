// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::sql_test_support::mysql_rows::{MysqlRows, Value::*};

#[test]
fn query_requires_username_and_validates_roles_before_the_lookup() {
    assert_eq!(
        validate_query(Some("alice"), None).unwrap(),
        ("alice", "Reporter")
    );
    assert!(validate_query(None, Some("Viewer")).is_err());
    assert!(validate_query(Some("alice"), Some("owner")).is_err());
    assert!(validate_query(Some("alice"), Some("RestrictedAnalyst")).is_ok());
}

#[test]
fn request_clock_keeps_mysql_microseconds_and_server_defaults() {
    let time = chrono::NaiveDate::from_ymd_opt(2025, 3, 7)
        .unwrap()
        .and_hms_micro_opt(1, 2, 3, 123000)
        .unwrap();
    let sql = insert_sql(11, 24, "Reporter", 7, time);
    assert!(sql.ends_with("VALUES ('Namespace', 11, 'user', '24', '', 24, 'Reporter', 'approved', 7, 0, 0, '1970-01-01 00:00:00', 0, '2025-03-07 01:02:03.123000', now(), now())"));
}

async fn exercise(role: &'static str, duplicate: bool) -> (AddMemberResult, Vec<String>) {
    let db = MysqlRows::start_results(move |sql| {
        let row = if sql.contains("FROM users") {
            vec![("users_id", I64(24))]
        } else if sql.contains("FROM resource_members") {
            if sql.contains("WHERE resource_members.id =") {
                vec![
                    ("id", I64(50)),
                    ("user_id", I64(24)),
                    ("role", Text("Developer".into())),
                    ("status", Text("approved".into())),
                    ("invited_by_user_id", I64(7)),
                    ("created_at", DateTime),
                    ("updated_at", DateTime),
                ]
            } else if sql.contains("resource_members.entity_id = '7'") {
                vec![
                    ("resource_members_resource_id", I64(11)),
                    ("resource_members_entity_id", Text("7".into())),
                    ("resource_members_role", Text(role.into())),
                ]
            } else if sql.contains("resource_members.resource_id =") && duplicate {
                vec![
                    ("resource_members_id", I64(50)),
                    ("resource_members_role", Text("Reporter".into())),
                ]
            } else {
                return (vec![("resource_members_id", I64(0))], vec![]);
            }
        } else if sql.contains("FROM namespace") {
            vec![
                ("namespace_id", I64(11)),
                ("namespace_name", Text("example".into())),
                ("namespace_level", Text("group".into())),
                ("namespace_owner_user_id", I64(7)),
            ]
        } else {
            return (vec![], vec![]);
        };
        (row.clone(), vec![row])
    })
    .await;
    let caller = SessionUser(crate::auth::UserRow {
        id: 7,
        user_name: "owner".into(),
        users_password_hash: String::new(),
        email: None,
        git_info: brz_mysql::Json(brz_json::OpaqueJson::from(serde_json::json!({}))),
        is_active: 1,
        role: "user".into(),
        auth_source: "password".into(),
        preferences: String::new(),
        created_at: Default::default(),
        updated_at: Default::default(),
    });
    let response = add_member_by_username(
        &db.mysql,
        &None,
        &EntityResolvers::public(db.mysql.clone()),
        caller,
        "example",
        Some("alice".into()),
        Some("Developer".into()),
    )
    .await
    .unwrap();
    (
        response,
        db.requests()
            .into_iter()
            .map(|request| request.sql)
            .collect(),
    )
}

#[tokio::test]
async fn owner_creates_approved_membership_and_refreshes_after_commit() {
    let (result, sql) = exercise("Owner", false).await;
    assert!(result.success, "{}", result.message);
    let member = result.data.unwrap();
    assert_eq!(
        (member.id, member.user_id, member.invited_by_user_id),
        (50, 24, Some(7))
    );
    assert_eq!(member.role, "Developer");
    assert!(
        member.is_active && member.user_name.is_none() && member.invited_by_user_name.is_none()
    );
    let insert = sql
        .iter()
        .position(|s| s.starts_with("INSERT INTO resource_members"))
        .unwrap();
    assert!(
        sql[insert].contains("'Namespace', 11, 'user', '24', '', 24, 'Developer', 'approved', 7")
    );
    assert_eq!(sql[insert + 1], "COMMIT");
    assert!(sql[insert + 2].contains("WHERE resource_members.id ="));
}

#[tokio::test]
async fn denied_or_duplicate_membership_returns_failure_without_writing() {
    for (role, duplicate, message) in [
        ("Maintainer", false, "Only Owners can add members"),
        ("Owner", true, "User is already a member of this group"),
    ] {
        let (result, sql) = exercise(role, duplicate).await;
        assert!(!result.success && result.data.is_none());
        assert_eq!(result.message, message);
        assert!(!sql.iter().any(|s| s.starts_with("INSERT")));
    }
}
#[test]
fn registered_member_creation_handler() {
    assert!(
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)())
            .any(
                |route| route.path == "/api/groups/:group_name/members/by-username"
                    && route.methods & (1 << 5) != 0
            )
    );
}
