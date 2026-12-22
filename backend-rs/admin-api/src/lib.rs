// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Administrator APIs assembled over one database dependency.

#![forbid(unsafe_code)]

mod credentials;
mod im_channels;
mod im_channels_status;
mod knowledge_rerank;
mod paging;
mod service_keys;
mod system_config_quick_launch;
mod system_config_slogan_tips;

use std::sync::Arc;

use wegent_identity::auth::AppAuthenticator;

pub struct AdminState {
    pub mysql: brz_mysql::MysqlService,
}

brz_http_server::registry!(
    dependencies(state: Arc<AdminState>),
    auth = AppAuthenticator
);

pub fn routes(
    state: Arc<AdminState>,
) -> Result<brz_http_server::Router<AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(state = state)
}

pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_http_apis::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}

#[derive(serde::Serialize)]
struct Listing<T> {
    items: Vec<T>,
    total: i64,
}

impl<T> Listing<T> {
    fn all(items: Vec<T>) -> Self {
        Self {
            total: items.len() as i64,
            items,
        }
    }
}

/// pydantic serializes a DB `datetime` as `YYYY-MM-DDTHH:MM:SS`, plus
/// six-digit microseconds when the stored value has a fractional part.
fn pydantic_datetime(value: chrono::NaiveDateTime) -> String {
    if value.and_utc().timestamp_subsec_nanos() == 0 {
        value.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        format!(
            "{}.{:06}",
            value.format("%Y-%m-%dT%H:%M:%S"),
            value.and_utc().timestamp_subsec_micros()
        )
    }
}

#[cfg(test)]
fn admin() -> wegent_identity::auth::AdminUser {
    use wegent_identity::auth::{AdminUser, UserRow};
    AdminUser(UserRow {
        id: 7,
        user_name: "operator".into(),
        users_password_hash: String::new(),
        email: None,
        git_info: brz_mysql::Json(brz_json::OpaqueJson::from_serializable(())),
        is_active: 1,
        role: "admin".into(),
        auth_source: "password".into(),
        preferences: String::new(),
        created_at: Default::default(),
        updated_at: Default::default(),
    })
}

#[cfg(test)]
#[tokio::test]
async fn key_creation_and_inventory_routes_compose_with_admin_reads() {
    let db = wegent_backend_test_support::mysql_rows::MysqlRows::start(|_| Vec::new()).await;
    routes(Arc::new(AdminState {
        mysql: db.mysql.clone(),
    }))
    .expect("compose admin routes");
    let methods = |path| {
        registered_routes()
            .into_iter()
            .filter(|(p, _)| *p == path)
            .fold(0, |mask, (_, bits)| mask | bits)
    };
    const GET: u16 = 1 << 1;
    const POST: u16 = 1 << 5;
    const PUT: u16 = 1 << 6;
    let keys = methods("/api/admin/service-keys");
    assert_eq!(keys & (GET | POST), GET | POST);
    assert_eq!(
        methods("/api/admin/system-config/knowledge-rerank") & (GET | PUT),
        GET | PUT
    );
    assert_eq!(methods("/api/knowledge-bases/rerank-options") & GET, GET);
    for path in [
        "/api/admin/oauth-clients",
        "/api/admin/token-issuers",
        "/api/admin/plugin-release-keys",
        "/api/admin/personal-keys",
    ] {
        assert_eq!(methods(path) & GET, GET);
    }
}
