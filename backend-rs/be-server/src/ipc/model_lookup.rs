// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resolve Model identities without returning stored provider configuration.
use super::{ApiError, ApiResult, AppState, Deserialize, Serialize, StatusCode};
use brz_mysql::FromMysqlRow;
use wegent_execution_preparation::{
    model_selection::model_category, resolution::model_by_name_namespace,
};

#[derive(Deserialize)]
struct Reference {
    name: String,
    namespace: String,
}

#[derive(Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case")]
enum Request {
    Owned {
        user_id: i64,
        refs: Vec<Reference>,
    },
    Group {
        name: String,
        namespace: String,
    },
    Retrieval {
        user_id: i64,
        name: String,
        namespace: String,
    },
}

#[derive(Serialize, FromMysqlRow)]
struct Identity {
    id: i64,
    user_id: i64,
    name: String,
    namespace: String,
}

#[derive(Serialize)]
struct Resources {
    identities: Vec<Identity>,
    category: Option<String>,
    name: Option<String>,
}

fn unavailable(_: brz_mysql::MysqlError) -> ApiError {
    ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "model lookup failed")
}

#[brz_http_server::post("/uds/models/lookup", group = ipc, access = public)]
async fn lookup(#[inject(state)] state: &AppState, input: Request) -> ApiResult<Resources> {
    const SELECT: &str =
        "SELECT id,user_id,name,namespace FROM kinds WHERE kind='Model' AND is_active IS TRUE";
    let identities: Vec<Identity> = match input {
        Request::Retrieval {
            user_id,
            name,
            namespace,
        } => {
            let model = model_by_name_namespace(&state.mysql, user_id, &name, &namespace)
                .await
                .map_err(unavailable)?;
            return Ok(Resources {
                identities: vec![],
                name: model.as_ref().map(|row| row.name.clone()),
                category: model.map(|row| model_category(row.json.0.get("spec"))),
            });
        }
        Request::Group { name, namespace } => {
            if namespace.is_empty() || namespace.trim().eq_ignore_ascii_case("default") {
                return Err(ApiError::bad_request("group namespace required"));
            }
            state
                .mysql
                .fetch_all(
                    format!(
                        "{SELECT} AND name=? AND namespace=? AND namespace <> 'default' LIMIT 1"
                    ),
                    (name, namespace),
                )
                .await
                .map_err(unavailable)?
        }
        Request::Owned { user_id, refs } => {
            let mut rows = Vec::new();
            for batch in refs.chunks(512) {
                let marks = vec!["(?,?)"; batch.len()].join(",");
                let args: Vec<String> = batch
                    .iter()
                    .flat_map(|item| [item.name.clone(), item.namespace.clone()])
                    .collect();
                let sql =
                    format!("{SELECT} AND user_id={user_id} AND (name,namespace) IN ({marks})");
                rows.extend(
                    state
                        .mysql
                        .fetch_all::<_, _, Identity>(sql, args)
                        .await
                        .map_err(unavailable)?,
                );
            }
            rows
        }
    };
    Ok(Resources {
        identities,
        category: None,
        name: None,
    })
}
