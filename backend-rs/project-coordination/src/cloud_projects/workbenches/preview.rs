//! Short-lived previews never create a session or expose a public file route.
use super::*;
use brz_redis::Redis;
use chrono::{Duration, Utc};

const TTL: i64 = 300;

// Reserve only a quota slot. The scanned bytes go directly to the authorized
// caller and never need a second copy in Redis.
const RESERVE: &str = r#"
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= 8 then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[1]), ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[1])
return 1
"#;

fn quota(user: i32, key: &str) -> String {
    let actor = format!("{:x}", Sha256::digest(format!("preview/{user}/{key}")));
    format!("wb:preview:{{{}}}:uploads", &actor[..24])
}

const AVAILABLE: &str = " FROM loop_items r
 JOIN smart_apps a ON a.id=CAST(r.metadata->>'$.app' AS SIGNED)
 LEFT JOIN loop_items g ON g.resource_type='wb_grant' AND g.storage_prefix=CONCAT('wb:g:',?,':',r.metadata->>'$.app')
 WHERE r.resource_type='wb_release' AND r.id=? AND r.status='passed' AND r.metadata->>'$.report.digest'=r.sha256 AND (a.owner_user_id=? OR (g.status='enabled')=1)";

async fn published(state: &ProjectState, user: i32, project: i64, release: &str) -> Api<Value> {
    let sql = format!(
        "WITH active_release AS (SELECT {} {AVAILABLE}) {} LIMIT {}",
        assets::RELEASE,
        assets::FILES,
        assets::MAX_FILES + 1
    );
    let rows = state
        .mysql
        .fetch_all(sql, (project, release, user))
        .await
        .map_err(db)?;
    assets::bundle(rows)
}

fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Preview storage unavailable",
    )
}

async fn prepare_bundle(
    state: &ProjectState,
    user: i32,
    project: Option<i64>,
    body: Value,
) -> Api<Value> {
    if body.get("releaseId").is_some() {
        if body.get("files").is_some() || body.get("manifest").is_some() {
            return Err(invalid());
        }
        let release = field(&body, "releaseId", 64)?;
        return published(state, user, project.ok_or_else(denied)?, release).await;
    }
    let (mut body, _) = scan::inspect(body).await?;
    let mut bundle = json!({"entry":field(&body["manifest"], "entry", 255)?});
    bundle["files"] = body["files"].take();
    Ok(bundle)
}

pub(super) async fn prepare(
    state: &ProjectState,
    user: i32,
    project: Option<i64>,
    body: Value,
) -> Api<Value> {
    if !enabled() {
        return Err(missing());
    }
    let redis = state.redis.as_ref().ok_or_else(unavailable)?;
    let key = quota(user, &state.jwt_key);
    let slot = fresh_id();
    let expires = Utc::now() + Duration::seconds(TTL);
    let stored: i64 = redis
        .eval(RESERVE, [key.as_str()], [TTL.to_string(), slot.clone()])
        .await
        .map_err(|_| unavailable())?;
    if stored == 0 {
        return Err(FastApiError::detail(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many active previews",
        ));
    }
    let bundle = match prepare_bundle(state, user, project, body).await {
        Ok(value) => value,
        Err(error) => {
            let released: Result<i64, _> = redis
                .eval("return redis.call('ZREM', KEYS[1], ARGV[1])", [key], [slot])
                .await;
            if released.is_err() {
                tracing::warn!("Failed to release preview quota slot before expiry");
            }
            return Err(error);
        }
    };
    let mut response = json!({"preview":true,"expiresAt":expires.to_rfc3339()});
    response["bundle"] = bundle;
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_is_scoped_to_the_author_and_deployment() {
        assert_eq!(quota(1, "one"), quota(1, "one"));
        assert_ne!(quota(1, "one"), quota(2, "one"));
        assert_ne!(quota(1, "one"), quota(1, "two"));
    }
}
