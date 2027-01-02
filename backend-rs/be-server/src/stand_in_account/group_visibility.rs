// SPDX-License-Identifier: Apache-2.0

//! The primary assistant can answer bounded, caller-authorized reads. This
//! setting never grants access to a Team, a private conversation or a device.
use super::*;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Visibility {
    Owners,
    Private,
}

impl Visibility {
    pub(super) fn from_spec(spec: &Value) -> Self {
        match spec.get("groupVisibility") {
            None => Self::Owners,
            Some(value) if value == "owners" => Self::Owners,
            Some(_) => Self::Private,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Change {
    revision: String,
    group_visibility: Visibility,
}

pub(super) async fn update(
    mysql: &MysqlService,
    user: i64,
    change: Change,
) -> Result<Value, FastApiError> {
    mysql
        .with_transaction(async |tx| {
            lock_account_owner(tx, user).await?;
            let mut rows = account_rows(tx, user).await?;
            let mut next = String::new();
            let mut current = project_account(&rows, Some(&mut next))?;
            if current["assistant"]["revision"] != change.revision {
                return Ok(None);
            }
            let account = rows
                .iter_mut()
                .find(|row| row.kind == ACCOUNT_KIND && row.name == DEFAULT_NAME)
                .ok_or(MysqlError::RowNotFound)?;
            let spec = &mut account.document.0["spec"];
            if Visibility::from_spec(spec) == change.group_visibility {
                return Ok(Some(current));
            }
            spec["definitionGeneration"] = json!(next_generation(spec)?);
            spec["groupVisibility"] = json!(change.group_visibility);
            update_document(tx, user, &account.document.0).await?;
            current["assistant"]["revision"] = Value::String(next);
            current["assistant"]["groupVisibility"] = json!(change.group_visibility);
            Ok(Some(current))
        })
        .await
        .map_err(definition_storage_error)?
        .ok_or_else(definition_conflict)
}

#[cfg(test)]
pub(crate) async fn verify_group_visibility(mysql: &MysqlService, id: i64, private: bool) {
    use brz_http_server::StatusCode;
    let initial = if private {
        read_account(mysql, id).await.unwrap()
    } else {
        let body = serde_json::from_value(json!({"definitions":[
            {"roleId":"@primary","name":"Primary","prompt":"private instructions"},
            {"roleId":"other","name":"Other","prompt":"private role"}
        ]}))
        .unwrap();
        initialize_for(mysql, id, body).await.unwrap()
    };
    let revision = &initial["assistant"]["revision"];
    let visibility = if private { "private" } else { "owners" };
    let change = |value| {
        serde_json::from_value(json!({"revision":revision,"groupVisibility":value})).unwrap()
    };
    let saved = update(mysql, id, change(visibility)).await.unwrap();
    assert_eq!(saved["assistant"]["groupVisibility"], visibility);
    assert_eq!(
        initial["assistant"]["definitions"],
        saved["assistant"]["definitions"]
    );
    if private {
        assert_ne!(saved["assistant"]["revision"], *revision);
        assert_eq!(read_account(mysql, id).await.unwrap(), saved);
        assert_eq!(
            update(mysql, id, change("owners"))
                .await
                .unwrap_err()
                .status(),
            StatusCode::CONFLICT
        );
    }
}
