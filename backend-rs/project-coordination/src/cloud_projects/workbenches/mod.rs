//! Project Smart App surfaces. Actor and project identity never come from the app.
use super::{collaboration_access::authorized_project_on, parse_project_id, role_for_priority};
use crate::{ProjectState, auth::SessionUser, http_compat::FastApiError};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlError, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

// Workbench resources share LoopNode's transaction, version and cascade rules.
// Keep cloud_project_id NULL so project file and Issue listings never include
// private payloads. Only server-built keys are stored in storage_prefix/path.
mod storage;
use storage::{ACTIVE, AUDIT, LIVE};
mod assets;
mod data;
mod durable;
mod generate;
pub use durable::process_pending_actions;
mod invalidation;
pub(crate) use invalidation::invalidate_project;
pub use invalidation::{WorkbenchPublisher, workbench_channels};
mod management;
mod operations;
pub use operations::link_created_issue;
mod preview;
mod scan;
mod sessions;

type Api<T> = Result<T, FastApiError>;
fn invalid() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Invalid workbench request",
    )
}
fn denied() -> FastApiError {
    FastApiError::forbidden("Insufficient permission")
}
fn missing() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Workbench unavailable")
}
fn conflict() -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, "Workbench changed")
}
fn db(e: MysqlError) -> FastApiError {
    if let MysqlError::InvalidQuery { reason } = &e {
        match reason.as_str() {
            "wb_conflict" => return conflict(),
            "wb_invalid" => return invalid(),
            "wb_denied" => return denied(),
            _ => {}
        }
    }
    // SQL errors can contain binary assets, settings or business data.
    tracing::error!(kind=?std::mem::discriminant(&e),"workbench persistence failure");
    FastApiError::detail(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Workbench persistence error",
    )
}
fn fresh_id() -> String {
    let mut b = [0; 32];
    getrandom::getrandom(&mut b).expect("OS entropy");
    format!("{:x}", Sha256::digest(b))
}
fn field<'a>(v: &'a Value, key: &str, max: usize) -> Api<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= max)
        .ok_or_else(invalid)
}
struct Member {
    project: i64,
    user: i32,
    role: &'static str,
    row: super::ProjectListRow,
}
impl Member {
    fn manage(&self) -> bool {
        matches!(self.role, "Owner" | "Maintainer")
    }
    fn write(&self) -> bool {
        self.manage() || self.role == "Developer"
    }
}
fn feature_enabled(setting: Option<&str>) -> bool {
    setting.is_none_or(|v| {
        matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}
fn enabled() -> bool {
    feature_enabled(
        std::env::var("WEGENT_PROJECT_WORKBENCH_ENABLED")
            .ok()
            .as_deref(),
    )
}
async fn member(state: &ProjectState, project: i64, user: i32) -> Api<Member> {
    if !enabled() {
        return Err(missing());
    }
    let row = authorized_project_on(&mut &state.mysql, user, project)
        .await
        .map_err(db)?
        .filter(|a| {
            a.sources
                .iter()
                .any(|s| matches!(s["type"].as_str(), Some("workspace" | "direct")))
        })
        .ok_or_else(missing)?;
    Ok(Member {
        project,
        user,
        role: role_for_priority(row.priority).ok_or_else(missing)?,
        row: row.project,
    })
}

#[derive(FromMysqlRow)]
struct Record {
    entry: Json<Value>,
}

mod catalog;
use catalog::listing;

fn is_true(v: &Value) -> bool {
    v == true || v == 1
}
fn normalize_release(v: &mut Value) {
    for k in ["granted", "owned"] {
        v[k] = json!(is_true(&v[k]));
    }
}
