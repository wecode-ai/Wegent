// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Public metadata for OAuth clients and outbound token issuers.
//! Deserialize only the public fields required for these lists.
use crate::{AdminState, Listing, pydantic_datetime};
use brz_mysql::{FromMysqlRow, Json};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use wegent_http_compat::FastApiError;
use wegent_identity::{auth::AdminUser, user_reader::users_projection};

const SELECT_KIND: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
    kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
    kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, \
    kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at FROM kinds";

#[derive(Deserialize)]
struct Document<T> {
    spec: T,
}

#[derive(FromMysqlRow)]
struct Kind<T> {
    kinds_id: i64,
    kinds_user_id: i64,
    kinds_name: String,
    kinds_namespace: String,
    kinds_json: Json<Document<T>>,
    kinds_is_active: i8,
    kinds_created_at: NaiveDateTime,
    kinds_updated_at: NaiveDateTime,
}

fn enabled_by_default() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientSpec {
    client_id: String,
    client_type: String,
    redirect_uris: Vec<String>,
    #[serde(default)]
    description: String,
    #[serde(default = "enabled_by_default")]
    enabled: bool,
}

#[derive(Serialize)]
struct Client {
    id: i64,
    name: String,
    namespace: String,
    owner_user_id: i64,
    owner_user_name: Option<String>,
    client_id: String,
    client_type: String,
    redirect_uris: Vec<String>,
    description: String,
    is_active: bool,
    created_at: String,
    updated_at: String,
    client_secret: Option<()>,
}

impl Kind<ClientSpec> {
    fn client(self, owner_user_name: Option<String>) -> Client {
        let spec = self.kinds_json.0.spec;
        Client {
            id: self.kinds_id,
            name: self.kinds_name,
            namespace: self.kinds_namespace,
            owner_user_id: self.kinds_user_id,
            owner_user_name,
            client_id: spec.client_id,
            client_type: spec.client_type,
            redirect_uris: spec.redirect_uris,
            description: spec.description,
            is_active: self.kinds_is_active != 0 && spec.enabled,
            created_at: pydantic_datetime(self.kinds_created_at),
            updated_at: pydantic_datetime(self.kinds_updated_at),
            client_secret: None,
        }
    }
}

#[derive(FromMysqlRow)]
struct Owner {
    users_user_name: String,
}

#[brz_http_server::get("/api/admin/oauth-clients")]
async fn list_oauth_clients(
    #[inject(state)] state: &AdminState,
    #[auth] _admin: AdminUser,
) -> Result<Listing<Client>, FastApiError> {
    let query = format!(
        "{SELECT_KIND} WHERE kinds.kind = 'OAuthClient' AND kinds.namespace = 'system' ORDER BY kinds.created_at DESC"
    );
    let clients: Vec<Kind<ClientSpec>> = state
        .mysql
        .fetch_all(query, ())
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let mut items = Vec::with_capacity(clients.len());
    for row in clients {
        let owner: Option<Owner> = state
            .mysql
            .fetch_optional(
                format!(
                    "SELECT {} FROM users WHERE users.id = {} LIMIT 1",
                    users_projection(),
                    row.kinds_user_id
                ),
                (),
            )
            .await
            .map_err(|_| FastApiError::unhandled())?;
        items.push(row.client(owner.map(|o| o.users_user_name)));
    }
    Ok(Listing::all(items))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyRef {
    kind_id: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssuerSpec {
    issuer: String,
    audience: String,
    default_ttl_seconds: i64,
    max_ttl_seconds: i64,
    signing_key_ref: KeyRef,
    #[serde(default)]
    description: String,
    #[serde(default = "enabled_by_default")]
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublicKey {
    kid: String,
    public_key_pem: String,
}

#[derive(Serialize)]
struct Issuer {
    id: i64,
    name: String,
    namespace: String,
    issuer: String,
    audience: String,
    default_ttl_seconds: i64,
    max_ttl_seconds: i64,
    description: String,
    signing_key_id: i64,
    signing_key_name: String,
    signing_key_kid: String,
    public_key_pem: String,
    is_active: bool,
    created_at: String,
    updated_at: String,
}

impl Kind<IssuerSpec> {
    fn issuer(self, key: Kind<PublicKey>) -> Issuer {
        let spec = self.kinds_json.0.spec;
        let public = key.kinds_json.0.spec;
        Issuer {
            id: self.kinds_id,
            name: self.kinds_name,
            namespace: self.kinds_namespace,
            issuer: spec.issuer,
            audience: spec.audience,
            default_ttl_seconds: spec.default_ttl_seconds,
            max_ttl_seconds: spec.max_ttl_seconds,
            description: spec.description,
            signing_key_id: key.kinds_id,
            signing_key_name: key.kinds_name,
            signing_key_kid: public.kid,
            public_key_pem: public.public_key_pem,
            is_active: self.kinds_is_active != 0 && spec.enabled,
            created_at: pydantic_datetime(self.kinds_created_at),
            updated_at: pydantic_datetime(self.kinds_updated_at),
        }
    }
}

#[brz_http_server::get("/api/admin/token-issuers")]
async fn list_token_issuers(
    #[inject(state)] state: &AdminState,
    #[auth] _admin: AdminUser,
) -> Result<Listing<Issuer>, FastApiError> {
    let query = format!(
        "{SELECT_KIND} WHERE kinds.kind = 'TokenIssuer' AND kinds.user_id = 0 AND kinds.namespace = 'system' ORDER BY kinds.created_at DESC"
    );
    let issuers: Vec<Kind<IssuerSpec>> = state
        .mysql
        .fetch_all(query, ())
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let mut items = Vec::with_capacity(issuers.len());
    for row in issuers {
        let id = row.kinds_json.0.spec.signing_key_ref.kind_id;
        let key: Kind<PublicKey>=state.mysql.fetch_one(format!("{SELECT_KIND} WHERE kinds.id = {id} AND kinds.kind = 'SigningKey' AND kinds.user_id = 0 AND kinds.namespace = 'system' LIMIT 1"),()).await.map_err(|_|FastApiError::unhandled())?;
        items.push(row.issuer(key));
    }
    Ok(Listing::all(items))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value::*};

    #[tokio::test]
    async fn client_metadata_keeps_disabled_clients_without_the_secret_hash() {
        let db=MysqlRows::start(|sql| {
            if sql.contains("FROM users") { return vec![("users_user_name",Text("owner".into()))]; }
            vec![("kinds_id",I64(9)),("kinds_user_id",I64(3)),
                ("kinds_name",Text("app".into())),("kinds_namespace",Text("system".into())),
                ("kinds_is_active",I8(1)),("kinds_created_at",DateTime),("kinds_updated_at",DateTime),
                ("kinds_json", Text(json!({"spec":{"clientId":"example-id","clientType":"confidential",
                    "clientSecretHash":"hidden-field","redirectUris":["https://example.org/callback"],
                    "enabled":false}}).to_string()))]
        }).await;
        let result = list_oauth_clients(
            &AdminState {
                mysql: db.mysql.clone(),
            },
            crate::admin(),
        )
        .await
        .unwrap();
        assert_eq!(result.total, 1);
        let item = &result.items[0];
        assert!(!item.is_active);
        assert_eq!(item.owner_user_name.as_deref(), Some("owner"));
        assert!(item.client_secret.is_none());
        assert!(
            !serde_json::to_string(&result)
                .unwrap()
                .contains("hidden-field")
        );
    }

    #[tokio::test]
    async fn issuer_metadata_projects_only_public_signing_material() {
        let db=MysqlRows::start(|sql| {
            let signing=sql.contains("'SigningKey'");
            let spec=if signing {
                json!({"kid":"key-id", "publicKeyPem":"public-field", "privateKeyEncrypted":"hidden-field"})
            }else{
                json!({"issuer":"sample","audience":"sample","defaultTtlSeconds":120,"maxTtlSeconds":180,
                    "signingKeyRef":{"kindId":7}})
            };
            vec![("kinds_id",I64(if signing {7}else{2})),("kinds_user_id",I64(0)),
                ("kinds_name",Text("example".into())),("kinds_namespace",Text("system".into())),
                ("kinds_is_active",I8(1)),("kinds_created_at",DateTime),("kinds_updated_at",DateTime),
                ("kinds_json",Text(json!({"spec":spec}).to_string()))]
        }).await;
        let result = list_token_issuers(
            &AdminState {
                mysql: db.mysql.clone(),
            },
            crate::admin(),
        )
        .await
        .unwrap();
        let item = &result.items[0];
        assert_eq!(item.signing_key_id, 7);
        assert_eq!(item.public_key_pem, "public-field");
        assert!(
            !serde_json::to_string(&result)
                .unwrap()
                .contains("hidden-field")
        );
        assert!(
            db.queries()
                .iter()
                .all(|q| q.contains("kinds.user_id = 0 AND kinds.namespace = 'system'"))
        );
    }
}
