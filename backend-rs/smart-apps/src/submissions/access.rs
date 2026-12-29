// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Owner-managed sharing of published user apps, including unlisted releases.
use super::*;
use chrono::Local;

#[derive(FromMysqlRow)]
struct Access {
    visibility: String,
    is_listed: bool,
    latest_release_id: i64,
    version: Option<String>,
}

const OWNED: &str = "SELECT a.visibility, a.is_listed, a.latest_release_id, r.version \
    FROM smart_apps a LEFT JOIN smart_app_releases r \
    ON r.id=a.latest_release_id AND r.smart_app_id=a.id \
    WHERE a.id=? AND a.owner_user_id=? AND CAST(a.source_type AS BINARY)='user' AND CAST(a.status AS BINARY)='published'";

fn missing() -> FastApiError {
    FastApiError::not_found("Owned Smart app not found")
}

impl Access {
    fn response(self, id: i64, targets: Vec<Value>) -> Result<Value, FastApiError> {
        let version = self
            .version
            .ok_or_else(|| FastApiError::not_found("Smart app release not found"))?;
        if !matches!(
            self.visibility.as_str(),
            "private" | "restricted" | "public"
        ) {
            return Err(FastApiError::unhandled());
        }
        let mut response = json!({
            "smartAppId": id, "scope": self.visibility, "targets": null,
            "isListed": self.is_listed, "latestReleaseId": self.latest_release_id, "version": version
        });
        response["targets"] = Value::Array(targets);
        Ok(response)
    }
}

#[brz_http_server::get("/api/smart-apps/:smart_app_id/access")]
pub(super) async fn get_access(
    #[inject(state)] state: &SmartAppsState,
    #[auth] user: SessionUser,
    smart_app_id: &str,
) -> Result<Value, FastApiError> {
    let (smart_app_id, _) =
        crate::http_compat::validation::path_id_and_body("smart_app_id", smart_app_id, None)?;
    let app: Access = state
        .mysql
        .fetch_optional(OWNED, (smart_app_id, i64::from(user.id)))
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    let mut targets = Vec::new();
    if app.visibility == "restricted" && app.version.is_some() {
        let rows: Vec<(String, String, String)> = state
            .mysql
            .fetch_all(
                "SELECT entity_type,entity_id,entity_display_name FROM resource_members \
                 WHERE resource_type IN ('SmartApp','SMART_APP') AND resource_id=? \
                 AND status IN ('approved','APPROVED')",
                (smart_app_id,),
            )
            .await
            .map_err(db)?;
        targets.reserve(rows.len());
        for (kind, id, name) in rows {
            if !matches!(kind.as_str(), "user" | "namespace" | "org_department") || id.is_empty() {
                return Err(FastApiError::unhandled());
            }
            targets.push(json!({"entityType":kind,"entityId":id,"displayName":name}));
        }
    }
    app.response(smart_app_id, targets)
}

#[brz_http_server::put("/api/smart-apps/:smart_app_id/access")]
pub(super) async fn update_access(
    #[inject(state)] state: &SmartAppsState,
    #[auth] user: SessionUser,
    smart_app_id: &str,
    body: Body<'_>,
) -> Result<Value, FastApiError> {
    let (id, body) = init::validation::access(smart_app_id, body.0)?;
    let uid = i64::from(user.id);
    let (app, targets) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let mut app: Access = tx
                .fetch_optional(format!("{OWNED} FOR UPDATE"), (id, uid))
                .await
                .map_err(db)?
                .ok_or_else(missing)?;
            let scope = body["scope"].as_str().ok_or_else(FastApiError::internal)?;
            let raw = body["targets"].as_array().map_or(&[][..], Vec::as_slice);
            let targets =
                targets::resolve(&mut *tx, state, uid, targets::Input::Access(raw)).await?;
            complete::replace_grants(tx, id, uid, &targets).await?;
            if scope != app.visibility {
                app.visibility = scope.to_owned();
                tx.execute(
                    "UPDATE smart_apps SET visibility=?,updated_at=? WHERE id=?",
                    (app.visibility.as_str(), Local::now().naive_local(), id),
                )
                .await
                .map_err(db)?;
            }
            Ok(Completion::Commit((app, targets)))
        },
        FastApiError::unhandled,
    )
    .await?;
    // Legacy commits the edit even when a dangling release subsequently yields 404.
    app.response(id, targets)
}
