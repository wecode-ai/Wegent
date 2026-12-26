// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::auth::SessionUser;

fn changes(member_user_id: i64, body: Value) -> Result<Value, FastApiError> {
    let mut input = json!({"user_id":member_user_id});
    for field in ["role", "capability_description"] {
        if !body[field].is_null() {
            input[field] = body[field].clone();
        }
    }
    if input.get("role").is_none() && input.get("capability_description").is_none() {
        let message = "Member update must change role or capability description";
        return Err(FastApiError::request_validation(json!([{
            "type":"value_error","loc":["body"],"msg":format!("Value error, {message}"),
            "input":body,"ctx":{"error":message}
        }])));
    }
    Ok(input)
}

#[brz_http_server::patch("/api/v1/cloud-projects/:project_id/members/:member_user_id",group=project_coordination)]
async fn patch_member(
    #[inject(state)] state: &ProjectState,
    project_id: i64,
    member_user_id: i64,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    edit_member(
        state,
        project_id,
        user.id,
        &changes(member_user_id, body)?,
        false,
    )
    .await
}

#[brz_http_server::patch("/api/v1/projects/:project_id/members/:member_user_id",group=project_coordination)]
async fn patch_member_alias(
    #[inject(state)] state: &ProjectState,
    project_id: i64,
    member_user_id: i64,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    patch_member(state, project_id, member_user_id, user, body).await
}

#[brz_http_server::delete("/api/v1/cloud-projects/:project_id/members/:member_user_id",group=project_coordination)]
async fn remove_member(
    #[inject(state)] state: &ProjectState,
    project_id: i64,
    member_user_id: i64,
    #[auth] user: SessionUser,
) -> Result<Response, FastApiError> {
    edit_member(
        state,
        project_id,
        user.id,
        &json!({"user_id":member_user_id}),
        true,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

#[brz_http_server::delete("/api/v1/projects/:project_id/members/:member_user_id",group=project_coordination)]
async fn remove_member_alias(
    #[inject(state)] state: &ProjectState,
    project_id: i64,
    member_user_id: i64,
    #[auth] user: SessionUser,
) -> Result<Response, FastApiError> {
    remove_member(state, project_id, member_user_id, user).await
}

#[test]
fn member_patch_preserves_unspecified_fields_and_uses_path_identity() {
    assert!(changes(7, json!({"role":null})).is_err());
    assert_eq!(
        changes(
            7,
            json!({"user_id":8,"capability_description":"","role":null})
        )
        .unwrap(),
        json!({"user_id":7,"capability_description":""})
    );
}
