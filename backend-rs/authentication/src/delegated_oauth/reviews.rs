// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(FromMysqlRow, Serialize)]
struct Review {
    id: i64,
    owner_id: i32,
    owner: String,
    client_kind_id: i32,
    name: String,
    purpose: String,
    long_lived: bool,
    status: String,
    version: String,
}

#[brz_http_server::get("/api/oauth-reviews")]
async fn reviews(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    client_kind_id: Option<i32>,
) -> Result<Vec<Review>> {
    list(mysql, Some(user.0.id), None, client_kind_id).await
}

#[brz_http_server::get("/api/admin/oauth-reviews")]
async fn admin_reviews(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] _admin: AdminUser,
    before: Option<i64>,
) -> Result<Vec<Review>> {
    list(mysql, None, before, None).await
}

async fn list(
    mysql: &MysqlService,
    owner: Option<i32>,
    before: Option<i64>,
    client: Option<i32>,
) -> Result<Vec<Review>> {
    let (filter, limit) = match owner {
        Some(id) => {
            let target = client
                .map(|kind| format!(" AND a.client_kind_id={kind}"))
                .unwrap_or_default();
            (format!("AND a.owner_id={id}{target}"), "")
        }
        None => (
            format!("AND a.id<{}", before.unwrap_or(i64::MAX)),
            "LIMIT 26",
        ),
    };
    mysql
        .fetch_all(
            format!(
                "SELECT a.id,a.owner_id,u.user_name owner,a.client_kind_id,COALESCE(k.name,'') name,
        a.purpose,COALESCE(JSON_UNQUOTE(JSON_EXTRACT(k.json,'$.spec.longLivedModelGrant'))='true',0) long_lived,CAST(a.version AS CHAR) version,CASE WHEN a.client_kind_id<>0 AND
        (d.version IS NULL OR d.version<>a.developer_version OR d.status<>'approved'
        OR SHA2(CAST(k.json AS CHAR),256)<>a.fingerprint) THEN 'expired' ELSE a.status END status
        FROM oauth_reviews a JOIN users u ON u.id=a.owner_id
        LEFT JOIN kinds k ON k.id=a.client_kind_id AND k.user_id=a.owner_id
         AND k.kind='OAuthClient' AND k.namespace='system'
        LEFT JOIN oauth_reviews d ON d.owner_id=a.owner_id AND d.client_kind_id=0
        WHERE (a.client_kind_id=0 OR k.id IS NOT NULL) {filter}
        ORDER BY a.id DESC {limit}"
            ),
            (),
        )
        .await
        .map_err(internal)
}

#[derive(Deserialize)]
struct Application {
    client_kind_id: i32,
    purpose: String,
}

#[brz_http_server::post("/api/oauth-reviews")]
async fn apply(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    body: Application,
) -> Result<Value> {
    submit(mysql, user.0.id, body).await?;
    Ok(json!({"status":"pending"}))
}

async fn submit(mysql: &MysqlService, owner: i32, body: Application) -> Result<()> {
    let purpose = body.purpose.trim();
    if purpose.is_empty() || purpose.chars().count() > 500 {
        return Err(invalid("invalid_request"));
    }
    let version = nonce()?;
    // Reapplying always invalidates the previous decision and its grants.
    let result = if body.client_kind_id == 0 {
        // Developer rows share the unique client lookup with wgo_ application IDs.
        mysql.execute(
            "INSERT INTO oauth_reviews(owner_id,client_kind_id,client_id,version,status,purpose)
             VALUES (?,0,?,?,'pending',?) ON DUPLICATE KEY UPDATE id=VALUES(id),
             version=VALUES(version),status='pending',purpose=VALUES(purpose),reviewer_id=0",
            (owner, format!("dev:{owner}"), version, purpose),
        ).await
    } else {
        mysql.execute("INSERT INTO oauth_reviews(owner_id,client_kind_id,client_id,fingerprint,developer_version,version,status,purpose)
        SELECT d.owner_id,k.id,JSON_UNQUOTE(JSON_EXTRACT(k.json,'$.spec.clientId')),SHA2(CAST(k.json AS CHAR),256),d.version,?,'pending',?
        FROM oauth_reviews d JOIN kinds k ON k.user_id=d.owner_id AND k.kind='OAuthClient'
          AND k.namespace='system' AND k.id=? AND k.is_active=1 AND JSON_EXTRACT(k.json,'$.spec.enabled')=true
        WHERE d.owner_id=? AND d.client_kind_id=0 AND d.status='approved'
        ON DUPLICATE KEY UPDATE id=VALUES(id), fingerprint=VALUES(fingerprint), developer_version=VALUES(developer_version),
        version=VALUES(version),status='pending',purpose=VALUES(purpose),reviewer_id=0",
        (version,purpose,body.client_kind_id,owner)).await
    }.map_err(internal)?;
    if result.rows_affected == 0 {
        return Err(FastApiError::forbidden(
            "Approved developer and active owned client required",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
struct Decision {
    approved: bool,
}

#[brz_http_server::post("/api/admin/oauth-reviews/:version")]
async fn decide(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] admin: AdminUser,
    version: String,
    body: Decision,
) -> Result<Value> {
    review(mysql, admin.0.id, &version, body.approved).await?;
    Ok(json!({"ok":true}))
}

async fn review(mysql: &MysqlService, admin: i32, version: &str, approved: bool) -> Result<()> {
    let status = if approved { "approved" } else { "rejected" };
    let result = mysql.execute("UPDATE oauth_reviews a
        LEFT JOIN oauth_reviews d ON d.owner_id=a.owner_id AND d.client_kind_id=0
        LEFT JOIN kinds k ON k.id=a.client_kind_id AND k.user_id=a.owner_id AND k.kind='OAuthClient' AND k.namespace='system'
        SET a.status=?,a.reviewer_id=? WHERE a.version=? AND (a.status='pending' OR (a.status='approved' AND ?='rejected'))
        AND (a.client_kind_id=0 OR (d.status='approved' AND d.version=a.developer_version
        AND SHA2(CAST(k.json AS CHAR),256)=a.fingerprint AND k.is_active=1))",
        (status,admin,version,status)).await.map_err(internal)?;
    if result.rows_affected != 1 {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Application is no longer current",
        ));
    }
    Ok(())
}
