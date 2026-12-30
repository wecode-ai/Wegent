// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/admin/system-config/quick-launch-functions` — the system
//! function launchers shown in the homepage QuickCard.
//!
//! Mirrors `app.api.endpoints.admin.system_config.get_quick_launch_functions_config`:
//! require an authenticated admin (`app.core.security.get_admin_user`), read
//! the `quick_launch_functions` `system_configs` row, and render
//! `QuickLaunchFunctionsResponse(version, functions)`.
//!
//! The source constructs the response model directly, so every stored function
//! is validated as `QuickLaunchFunctionConfig`: defaults are materialized,
//! unknown keys are dropped, and `quick_phrases` migrates into
//! `input_presets`. Any item pydantic rejects surfaces as the source's
//! unhandled `ValidationError` (`500`) instead of being dropped.
use brz_mysql::{FromMysqlRow, Json, Mysql};
use serde::Serialize;
use serde_json::Value;
use wegent_http_compat::FastApiError;
use wegent_identity::auth::AdminUser;
use wegent_python_compat::json_compat::python_truthy;
use wegent_quick_launch::{FunctionConfig, function_config_from_value};

use crate::AdminState;

/// `QUICK_LAUNCH_FUNCTIONS_CONFIG_KEY`.
const QUICK_LAUNCH_FUNCTIONS_CONFIG_KEY: &str = "quick_launch_functions";

/// The full `system_configs` projection rendered by `db.query(SystemConfig)`;
/// only `config_value` and `version` are consumed.
#[derive(Debug, FromMysqlRow)]
struct SystemConfigRow {
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "system_configs_id")]
    id: i64,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "system_configs_config_key")]
    config_key: String,
    #[mysql(rename = "system_configs_config_value")]
    config_value: Json<Value>,
    #[mysql(rename = "system_configs_version")]
    version: i64,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "system_configs_updated_by")]
    updated_by: Option<i64>,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "system_configs_created_at")]
    created_at: Option<chrono::NaiveDateTime>,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "system_configs_updated_at")]
    updated_at: Option<chrono::NaiveDateTime>,
}

/// `QuickLaunchFunctionsResponse`: the inherited `functions` field precedes
/// the added `version`.
#[derive(Debug, Serialize)]
struct QuickLaunchFunctionsResponse {
    functions: Vec<FunctionConfig>,
    version: i64,
}

/// `GET /api/admin/system-config/quick-launch-functions`.
#[brz_http_server::get("/api/admin/system-config/quick-launch-functions")]
async fn get_quick_launch_functions_config(
    #[inject(state)] state: &AdminState,
    #[auth] _admin: AdminUser,
) -> Result<QuickLaunchFunctionsResponse, FastApiError> {
    quick_launch_functions(&state.mysql).await
}

async fn quick_launch_functions<M: Mysql>(
    mysql: &M,
) -> Result<QuickLaunchFunctionsResponse, FastApiError> {
    let sql = format!(
        "SELECT system_configs.id AS system_configs_id, \
         system_configs.config_key AS system_configs_config_key, \
         system_configs.config_value AS system_configs_config_value, \
         system_configs.version AS system_configs_version, \
         system_configs.updated_by AS system_configs_updated_by, \
         system_configs.created_at AS system_configs_created_at, \
         system_configs.updated_at AS system_configs_updated_at \n\
         FROM system_configs \n\
         WHERE system_configs.config_key = '{QUICK_LAUNCH_FUNCTIONS_CONFIG_KEY}' \n LIMIT 1"
    );
    let config: Option<SystemConfigRow> =
        mysql
            .fetch_optional(sql.as_str(), ())
            .await
            .map_err(|error| {
                tracing::error!(%error, "quick-launch function config dependency failure");
                FastApiError::unhandled()
            })?;
    let Some(config) = config else {
        return Ok(QuickLaunchFunctionsResponse {
            functions: Vec::new(),
            version: 0,
        });
    };
    Ok(QuickLaunchFunctionsResponse {
        functions: functions_from_document(&config.config_value.0)?,
        version: config.version,
    })
}

/// `(config_value or {}).get("functions", [])` validated as
/// `list[QuickLaunchFunctionConfig]`.
fn functions_from_document(document: &Value) -> Result<Vec<FunctionConfig>, FastApiError> {
    let Some(items) = document_functions(document)? else {
        return Ok(Vec::new());
    };
    items
        .iter()
        .map(|item| function_config_from_value(item).ok_or_else(FastApiError::unhandled))
        .collect()
}

/// The stored `functions` list, or `None` when the key is absent.
///
/// `config_value or {}` turns a falsy document (including `[]` and `""`) into
/// an empty object, while a truthy non-object raises `AttributeError` in the
/// source. A present non-list `functions` fails the response model.
fn document_functions(document: &Value) -> Result<Option<&Vec<Value>>, FastApiError> {
    let object = match document {
        Value::Object(object) => Some(object),
        value if python_truthy(value) => return Err(FastApiError::unhandled()),
        _ => None,
    };
    let Some(value) = object.and_then(|object| object.get("functions")) else {
        return Ok(None);
    };
    value
        .as_array()
        .map(Some)
        .ok_or_else(FastApiError::unhandled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_or_falsy_documents_render_an_empty_list() {
        for document in [
            json!(null),
            json!({}),
            json!({"other": 1}),
            json!([]),
            json!(""),
        ] {
            assert_eq!(
                functions_from_document(&document).expect("empty functions"),
                Vec::new()
            );
        }
        assert_eq!(
            functions_from_document(&json!({"functions": []})).expect("empty functions"),
            Vec::new()
        );
    }

    #[test]
    fn non_list_functions_or_truthy_scalars_are_internal_errors() {
        for document in [
            json!({"functions": null}),
            json!({"functions": {}}),
            json!(5),
            json!("x"),
        ] {
            let error = functions_from_document(&document).expect_err("invalid document");
            assert_eq!(
                error.status(),
                brz_http_server::StatusCode::INTERNAL_SERVER_ERROR
            );
        }
    }

    #[test]
    fn stored_functions_are_validated_with_defaults_and_migration() {
        let functions = functions_from_document(&json!({
            "functions": [{
                "id": "site-builder",
                "title": "站点搭建",
                "team_id": 7,
                "unknown": true,
                "quick_phrases": [" 做一个官网 ", "", "做一个博客"],
            }],
        }))
        .expect("valid functions");
        assert_eq!(functions.len(), 1);
        let function = &functions[0];
        assert_eq!(function.id, "site-builder");
        assert_eq!(function.team_id, 7);
        assert!(function.enabled);
        assert_eq!(function.order, 0);
        assert_eq!(function.description, None);
        assert_eq!(function.input_presets.len(), 2);
        assert_eq!(function.input_presets[0].id, "preset_1");
        assert_eq!(function.input_presets[0].title, "做一个官网");
        assert_eq!(
            function.input_presets[0].prompt.as_deref(),
            Some("做一个官网")
        );
    }

    #[test]
    fn input_presets_take_precedence_over_quick_phrases() {
        let functions = functions_from_document(&json!({
            "functions": [{
                "id": "f",
                "title": "T",
                "team_id": 1,
                "quick_phrases": ["ignored"],
                "input_presets": [{"id": "p", "title": "Preset"}],
            }],
        }))
        .expect("valid functions");
        assert_eq!(functions[0].input_presets.len(), 1);
        assert_eq!(functions[0].input_presets[0].id, "p");
    }

    #[test]
    fn an_invalid_stored_function_is_an_internal_error() {
        for function in [
            json!({"id": "", "title": "T", "team_id": 1}),
            json!({"id": "f", "title": "T"}),
            json!({"id": "f", "title": "T", "team_id": 1, "enabled": null}),
            json!({"id": "f", "title": "T", "team_id": 1, "quick_phrases": "bad"}),
        ] {
            let error = functions_from_document(&json!({"functions": [function]}))
                .expect_err("invalid function");
            assert_eq!(
                error.status(),
                brz_http_server::StatusCode::INTERNAL_SERVER_ERROR
            );
        }
    }

    #[test]
    fn response_serializes_in_pydantic_field_order() {
        let response = QuickLaunchFunctionsResponse {
            functions: functions_from_document(&json!({
                "functions": [{"id": "f", "title": "T", "team_id": 1}],
            }))
            .expect("valid functions"),
            version: 2,
        };
        let rendered = wegent_backend_test_support::serialized(response).expect("serializes");
        let keys: Vec<&str> = rendered
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys, ["functions", "version"]);
        let function_keys: Vec<&str> = rendered["functions"][0]
            .as_object()
            .expect("function object")
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            function_keys,
            [
                "input_presets",
                "id",
                "title",
                "description",
                "icon",
                "cover",
                "team_id",
                "enabled",
                "order",
            ]
        );
        assert_eq!(rendered["functions"][0]["id"], "f");
        assert_eq!(rendered["functions"][0]["team_id"], 1);
        assert_eq!(rendered["version"], 2);
    }
}
