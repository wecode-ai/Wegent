//! Short-lived static previews. Tickets have no entry in the session table.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use brz_redis::Redis;
use chrono::{Duration, Utc};

const TTL: i64 = 300;

// Reserve a bounded number of simultaneous uploads per actor atomically.
// Both keys share a Redis cluster slot. Never create a hash without expiry.
const STORE: &str = r#"
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if redis.call('ZCARD', KEYS[2]) >= 8 then return 0 end
redis.call('HSET', KEYS[1], unpack(ARGV, 2))
redis.call('EXPIRE', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[1]), KEYS[1])
redis.call('EXPIRE', KEYS[2], ARGV[1])
return 1
"#;

fn keys(ticket: &str) -> Api<[String; 2]> {
    if ticket.len() != 64 || !ticket.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(missing());
    }
    let prefix = format!("wb:preview:{{{}}}", &ticket[..24]);
    Ok([format!("{prefix}:{ticket}"), format!("{prefix}:uploads")])
}

const AVAILABLE: &str = " FROM loop_items r
 JOIN smart_apps a ON a.id=CAST(r.metadata->>'$.app' AS SIGNED)
 LEFT JOIN loop_items g ON g.resource_type='wb_grant' AND g.storage_prefix=CONCAT('wb:g:',?,':',r.metadata->>'$.app')
 WHERE r.resource_type='wb_release' AND r.id=? AND r.status='passed' AND r.metadata->>'$.report.digest'=r.sha256 AND (a.owner_user_id=? OR (g.status='enabled')=1)";

#[derive(FromMysqlRow)]
struct Entry {
    path: String,
}
fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Preview storage unavailable",
    )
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
    let actor = format!(
        "{:x}",
        Sha256::digest(format!("preview/{user}/{}", state.jwt_key))
    );
    let ticket = format!("{}{}", &actor[..24], &fresh_id()[..40]);
    let origin = assets::origin(&ticket)?;
    let mut args = vec![TTL.to_string()];
    let entry = if body.get("releaseId").is_some() {
        if body.get("files").is_some() || body.get("manifest").is_some() {
            return Err(invalid());
        }
        let release = field(&body, "releaseId", 64)?;
        let project = project.ok_or_else(denied)?;
        let entry: Entry = state
            .mysql
            .fetch_optional(
                format!(
                    "SELECT (r.metadata->>'$.manifest.entry') COLLATE utf8mb4_unicode_ci AS path {AVAILABLE}"
                ),
                (project, release, user),
            )
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
        args.extend(["release".to_string(), format!("{project}:{user}:{release}")]);
        entry.path
    } else {
        let (body, _) = scan::inspect(body).await?;
        let manifest = &body["manifest"];
        for (path, value) in body["files"].as_object().ok_or_else(invalid)? {
            let encoded = value.as_str().ok_or_else(invalid)?;
            args.extend([path.clone(), encoded.to_owned()]);
        }
        field(manifest, "entry", 255)?.to_owned()
    };
    let expires = Utc::now() + Duration::seconds(TTL);
    let stored: i64 = redis
        .eval(STORE, keys(&ticket)?, args)
        .await
        .map_err(|_| unavailable())?;
    if stored == 0 {
        return Err(FastApiError::detail(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many active previews",
        ));
    }
    Ok(
        json!({"entryUrl":format!("{origin}/api/v1/workbench-preview-assets/{ticket}/{entry}"),"expiresAt":expires.to_rfc3339()}),
    )
}

pub(super) async fn load(state: &ProjectState, ticket: &str, path: &str) -> Api<Vec<u8>> {
    let redis = state.redis.as_ref().ok_or_else(unavailable)?;
    let [key, _] = keys(ticket)?;
    let raw:Option<String>=redis.eval(
        "local r=redis.call('HGET',KEYS[1],'release'); if r then return ':'..r end return redis.call('HGET',KEYS[1],ARGV[1])",
        [key],[path]).await.map_err(|_|unavailable())?;
    let value = raw.ok_or_else(missing)?;
    let Some(reference) = value.strip_prefix(':') else {
        return STANDARD.decode(value).map_err(|_| missing());
    };
    let mut fields = reference.split(':');
    let project = fields
        .next()
        .and_then(|v| v.parse::<i64>().ok())
        .ok_or_else(missing)?;
    let user = fields
        .next()
        .and_then(|v| v.parse::<i32>().ok())
        .ok_or_else(missing)?;
    let release = fields.next().ok_or_else(missing)?;
    if !member(state, project, user).await?.manage() {
        return Err(missing());
    }
    let file:assets::File=state.mysql.fetch_optional(
        format!("SELECT FROM_BASE64(f.metadata->>'$.content') AS content FROM loop_items f WHERE f.resource_type='wb_asset' AND f.storage_prefix=CONCAT('wb:f:',?,':',SHA2(?,256)) AND EXISTS (SELECT 1 {AVAILABLE})"),
        (release,path,project,release,user)).await.map_err(db)?.ok_or_else(missing)?;
    Ok(file.content)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_is_per_author_but_asset_keys_are_per_preview() {
        let actor = "a".repeat(24);
        let [first, quota] = keys(&format!("{actor}{}", "b".repeat(40))).unwrap();
        let [next, same_quota] = keys(&format!("{actor}{}", "c".repeat(40))).unwrap();
        assert_eq!(quota, same_quota);
        assert_ne!(first, next);
        assert_ne!(quota, keys(&"b".repeat(64)).unwrap()[1]);
        assert!(keys(&format!("{{}}{}", "0".repeat(62))).is_err());
        assert!(keys("").is_err());
    }
}
