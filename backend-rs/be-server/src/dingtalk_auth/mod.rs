// SPDX-License-Identifier: Apache-2.0
//! DingTalk browser sign-in and dd.config signing.
mod provider;
mod users;
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::http_compat::FastApiError;
use base64::{Engine, engine::general_purpose::STANDARD};
use brz_http_server::{AuthFailure, AuthRequest, Authenticator, StatusCode};
use brz_redis::RedisService;
use hmac::{Hmac, Mac};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

// Python only mounts the DingTalk router with a complete auth configuration.
fn check_mount(read: impl Fn(&str) -> Option<String>) -> Result<(), FastApiError> {
    if read("AUTH_MODE").as_deref() == Some("dingtalk")
        && [
            "DINGTALK_CORP_ID",
            "DINGTALK_CLIENT_ID",
            "DINGTALK_CLIENT_SECRET",
        ]
        .iter()
        .all(|key| read(key).is_some_and(|v| !v.is_empty()))
    {
        Ok(())
    } else {
        Err(FastApiError::detail(StatusCode::NOT_FOUND, "Not Found"))
    }
}

struct LoginPeer(IpAddr);
impl Authenticator<LoginPeer> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: AuthRequest<'a>,
    ) -> Result<LoginPeer, AuthFailure> {
        Ok(LoginPeer(request.peer_addr().ip()))
    }
}

#[derive(Default)]
struct Attempts(HashMap<IpAddr, Vec<Instant>>);
impl Attempts {
    fn allow(&mut self, ip: IpAddr, now: Instant) -> bool {
        self.0.retain(|_, times| {
            times
                .last()
                .is_some_and(|t| now.duration_since(*t) < Duration::from_secs(60))
        });
        let times = self.0.entry(ip).or_default();
        times.retain(|t| now.duration_since(*t) < Duration::from_secs(60));
        if times.len() >= 10 {
            return false;
        }
        times.push(now);
        true
    }
}
struct Login {
    auth_code: String,
    timestamp: String,
    signature: String,
}
impl Login {
    fn parse(body: Value) -> Result<Self, FastApiError> {
        let Some(fields) = body.as_object() else {
            return Err(FastApiError::request_validation(json!([{
            "type":"model_attributes_type","loc":["body"],"msg":"Input should be a valid dictionary or object to extract fields from","input":body
            }])));
        };
        let mut errors = vec![];
        let mut field = |name: &str| match fields.get(name) {
            Some(Value::String(value)) => value.clone(),
            Some(other) => {
                errors.push(json!({"type":"string_type","loc":["body",name],"msg":"Input should be a valid string","input":other}));
                String::new()
            }
            None => {
                if name == "auth_code" {
                    errors.push(json!({"type":"missing","loc":["body",name],"msg":"Field required","input":body}));
                }
                String::new()
            }
        };
        let request = Self {
            auth_code: field("auth_code"),
            timestamp: field("timestamp"),
            signature: field("signature"),
        };
        if errors.is_empty() {
            Ok(request)
        } else {
            Err(FastApiError::request_validation(errors))
        }
    }
}
#[derive(Serialize)]
struct Session {
    access_token: String,
    token_type: &'static str,
    user: users::Account,
}
fn verified(timestamp: &str, signature: &str, key: &str, now: i64) -> bool {
    let Ok(ts) = timestamp.trim().parse::<i64>() else {
        return false;
    };
    if now.abs_diff(ts) > 300_000 {
        return false;
    }
    let Ok(bytes) = STANDARD.decode(signature) else {
        return false;
    };
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(key.as_bytes()) else {
        return false;
    };
    mac.update(timestamp.as_bytes());
    mac.verify_slice(&bytes).is_ok()
}
fn denied(msg: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::UNAUTHORIZED, msg)
}

#[brz_http_server::post("/api/auth/dingtalk/login")]
async fn login(
    #[inject(onboarding)] onboarding: &wegent_onboarding::OnboardingResources,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    #[auth] peer: LoginPeer,
    body: Value,
) -> Result<Session, FastApiError> {
    check_mount(crate::config::optional_env_or_dotenv)?;
    login_enabled(onboarding, auth_config, erp.as_ref(), peer, body).await
}

async fn login_enabled(
    onboarding: &wegent_onboarding::OnboardingResources,
    auth_config: &AuthConfig,
    erp: &dyn ErpProvider,
    peer: LoginPeer,
    body: Value,
) -> Result<Session, FastApiError> {
    let body = Login::parse(body)?;
    static LIMIT: LazyLock<Mutex<Attempts>> = LazyLock::new(Default::default);
    if !LIMIT
        .lock()
        .map_err(|_| FastApiError::internal())?
        .allow(peer.0, Instant::now())
    {
        return Err(FastApiError::detail(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests. Please try again later.",
        ));
    }
    if !body.timestamp.is_empty()
        && !body.signature.is_empty()
        && !verified(
            &body.timestamp,
            &body.signature,
            &provider::secret(),
            chrono::Utc::now().timestamp_millis(),
        )
    {
        return Err(denied("Invalid signature"));
    }
    let auth_error = |e: anyhow::Error| denied(format!("DingTalk auth failed: {e}"));
    let employee = provider::Provider::new(onboarding.redis.as_ref())
        .map_err(auth_error)?
        .employee(&body.auth_code)
        .await
        .map_err(auth_error)?
        .ok_or_else(|| denied("Failed to get DingTalk user info"))?;
    let missing = || denied("Failed to get employee email");
    if employee.is_empty() {
        return Err(missing());
    }
    let email = erp.staff_email(&employee).await.ok_or_else(missing)?;
    let user = users::resolve(onboarding, &email).await?;
    let access_token =
        wegent_identity::access_token::subject_access_token(auth_config, &user.user_name)?;
    Ok(Session {
        access_token,
        token_type: "bearer",
        user,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Signed {
    time_stamp: i64,
    signature: String,
}
fn decode_url(input: &str) -> String {
    let raw = input.split('#').next().unwrap_or_default();
    let Some((base, query)) = raw.split_once('?') else {
        return raw.to_owned();
    };
    if query.is_empty() {
        return base.to_owned();
    }
    // urllib.unquote decodes the entire query, preserving literal plus and ampersand.
    let encoded = format!("q={}", query.replace('+', "%2B").replace('&', "%26"));
    let decoded = url::form_urlencoded::parse(encoded.as_bytes())
        .next()
        .unwrap()
        .1;
    format!("{base}?{decoded}")
}
fn sign(ticket: &str, time_stamp: i64, url: &str) -> Signed {
    let text = format!(
        "jsapi_ticket={ticket}&noncestr=ISEEDEADPEOPLE&timestamp={time_stamp}&url={}",
        decode_url(url)
    );
    Signed {
        time_stamp,
        signature: format!("{:x}", Sha256::digest(text.as_bytes())),
    }
}
#[brz_http_server::get("/api/auth/dingtalk/jsapi-sign",access=public)]
async fn jsapi_sign(
    #[inject(redis)] redis: &Option<RedisService>,
    url: Option<String>,
) -> Result<Signed, FastApiError> {
    check_mount(crate::config::optional_env_or_dotenv)?;
    sign_enabled(redis.as_ref(), url).await
}

async fn sign_enabled(
    redis: Option<&RedisService>,
    url: Option<String>,
) -> Result<Signed, FastApiError> {
    let url=url.ok_or_else(||FastApiError::request_validation(serde_json::json!([{"type":"missing","loc":["query","url"],"msg":"Field required","input":null}])))?;
    let error = |e: anyhow::Error| {
        FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to get JSAPI signature: {e}"),
        )
    };
    let ticket = provider::Provider::new(redis)
        .map_err(error)?
        .ticket()
        .await
        .map_err(error)?;
    let now = chrono::Utc::now().timestamp();
    Ok(sign(&ticket, now, &url))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn incomplete_config_or_other_mode_hides_both_routes() {
        for missing in [
            "AUTH_MODE",
            "DINGTALK_CLIENT_ID",
            "DINGTALK_CLIENT_SECRET",
            "DINGTALK_CORP_ID",
        ] {
            let err = check_mount(|key| (key != missing).then(|| "dingtalk".to_string()))
                .err()
                .unwrap();
            assert_eq!(err.status(), StatusCode::NOT_FOUND);
            assert_eq!(err.body_json(), json!({"detail":"Not Found"}));
        }
        assert!(check_mount(|_| Some("other".into())).is_err());
        assert!(check_mount(|_| Some("dingtalk".into())).is_ok());
    }

    #[test]
    fn jsapi_matches_python() {
        let signed = sign(
            "ticket",
            123,
            "https://example.org/%20?q=a+b&x=%E5%A5%BD#fragment",
        );
        assert_eq!(
            signed.signature,
            "f2ddff35acd301de754686e1c12b1f45fa119cb6b0cb2cf0d82afb284b7ff026"
        );
        assert_eq!(serde_json::to_value(signed).unwrap()["timeStamp"], 123);
    }
    #[test]
    fn signature_window() {
        let sig = "d9445LUOYYoOu5XbYeL0Jpc5FlnYLAZKX4G59I2FzNU=";
        assert!(verified("123", sig, "secret", 300123));
        assert!(!verified("123", sig, "secret", 300124));
        assert!(!verified("123", sig, "other", 123));
    }
    #[test]
    fn login_limits_are_per_peer() {
        let mut attempts = Attempts::default();
        let now = Instant::now();
        let ip = "192.0.2.1".parse().unwrap();
        for _ in 0..10 {
            assert!(attempts.allow(ip, now));
        }
        assert!(!attempts.allow(ip, now));
        assert!(attempts.allow("192.0.2.2".parse().unwrap(), now));
        assert!(attempts.allow(ip, now + Duration::from_secs(60)));
    }

    #[tokio::test]
    async fn invalid_login_and_missing_url_stop_before_provider_calls() {
        let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start(|_| Vec::new()).await;
        let state = crate::app_test_support::app(fixture.mysql.clone());
        let request = json!({"auth_code":"unused","timestamp":"invalid","signature":"invalid"});
        let bad = Login::parse(json!({"timestamp":null})).err().unwrap();
        assert_eq!(
            bad.body_json()["errors"][0]["loc"],
            json!(["body", "auth_code"])
        );
        assert_eq!(bad.body_json()["errors"][1]["type"], "string_type");
        let error = login_enabled(
            &state.onboarding_resources(),
            &state.auth,
            state.erp.as_ref(),
            LoginPeer("192.0.2.42".parse().unwrap()),
            request,
        )
        .await
        .err()
        .unwrap();
        assert_eq!(error.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            error.body_json(),
            serde_json::json!({"detail":"Invalid signature"})
        );
        assert_eq!(
            sign_enabled(state.redis.as_ref(), None)
                .await
                .err()
                .unwrap()
                .status()
                .as_u16(),
            422
        );
        let token =
            wegent_identity::access_token::subject_access_token(&state.auth, "alice").unwrap();
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(token.split('.').nth(1).unwrap())
            .unwrap();
        let claims: serde_json::Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(claims["sub"], "alice");
        assert!(claims.get("user_id").is_none());
        assert!(claims["exp"].is_i64());
    }
}
