// SPDX-License-Identifier: Apache-2.0
use super::{
    AdminMarketplaceResource, ExampleConversation, FastApiError, KindPayload, PayloadRow, Source,
    SystemRow, conversation, internal_error, unhandled,
};
use crate::{
    ResourceLibraryState, admin_marketplace_resources::repository::KIND_COLUMNS, auth::AdminUser,
    resource_library_listings::repository::MARKETPLACE_RESOURCE_COLUMNS,
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::user_reader::users_projection;
use wegent_python_compat::json_compat::python_json_value;
#[derive(FromMysqlRow)]
struct Resource {
    kinds_name: String,
    kinds_namespace: String,
    kinds_user_id: i64,
    kinds_kind: String,
    kinds_json: Json<Value>,
}
#[derive(FromMysqlRow)]
struct Publication {
    marketplace_resources_recommendation_score: i64,
}
#[derive(FromMysqlRow)]
struct Publisher {
    users_user_name: String,
}
struct Edit {
    score: Option<i64>,
    examples: Option<Vec<ExampleConversation>>,
}
fn parse(body: &Value) -> Result<Edit, FastApiError> {
    let invalid = |field: &str| {
        FastApiError::request_validation([
            json!({"type":"value_error","loc":["body",field],"msg":"Invalid marketplace field","input":body[field]}),
        ])
    };
    let score = if body["recommendation_score"].is_null() {
        None
    } else {
        let v = &body["recommendation_score"];
        Some(
            v.as_i64()
                .or_else(|| v.as_str()?.parse().ok())
                .filter(|x| (0..=100).contains(x))
                .ok_or_else(|| invalid("recommendation_score"))?,
        )
    };
    let examples = match body.get("example_conversations") {
        None => None,
        Some(Value::Null) => Some(vec![]),
        Some(Value::Array(entries)) if entries.len() <= 10 => {
            let mut out = vec![];
            for item in entries {
                out.push(
                    serde_json::from_value(item.clone())
                        .ok()
                        .and_then(|input| conversation(&input))
                        .ok_or_else(|| invalid("example_conversations"))?,
                );
            }
            Some(out)
        }
        _ => return Err(invalid("example_conversations")),
    };
    Ok(Edit { score, examples })
}
fn apply(doc: &mut Value, kind: &str, system: bool, edit: &Edit) -> Result<bool, FastApiError> {
    if let Some(items) = &edit.examples {
        if kind != "Team" && !items.is_empty() {
            return Err(FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "Example conversations are only supported for Agents",
            ));
        }
        if !system {
            return Err(FastApiError::forbidden(
                "Example conversations are managed by the publisher",
            ));
        }
    }
    if !system || edit.examples.is_none() && edit.score.is_none() {
        return Ok(false);
    }
    let mut cursor = doc;
    for key in ["spec", "capability", "marketplace"] {
        if !cursor.is_object() {
            *cursor = json!({});
        }
        cursor = &mut cursor[key];
    }
    if !cursor.is_object() {
        *cursor = json!({})
    }
    if let Some(score) = edit.score {
        cursor["recommendationScore"] = json!(score)
    }
    if let Some(items) = &edit.examples {
        cursor["exampleConversations"] = json!(items)
    }
    Ok(true)
}
#[brz_http_server::put("/api/admin/marketplace-resources/:resource_id")]
async fn update_marketplace_resource(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] _admin: AdminUser,
    resource_id: i64,
    body: Value,
) -> Result<AdminMarketplaceResource, FastApiError> {
    if resource_id <= 0 {
        return Err(FastApiError::request_validation([
            json!({"type":"greater_than","loc":["path","resource_id"],"input":resource_id.to_string(),"msg":"Input should be greater than 0","ctx":{"gt":0}}),
        ]));
    }
    let edit = parse(&body)?;
    let mysql = &state.mysql;
    let select = format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {resource_id}");
    let publication = format!(
        "SELECT {MARKETPLACE_RESOURCE_COLUMNS} FROM marketplace_resources WHERE \
                 marketplace_resources.kind_id = {resource_id}"
    );
    let (publisher,published)=transaction_outcome::run(mysql,async |tx|{
        let missing=||FastApiError::not_found("Marketplace resource not found");
        let mut row:Resource=tx.fetch_optional(format!("{select} AND kinds.kind IN ('Team', 'Skill') AND kinds.is_active IS true LIMIT 1"),()).await.map_err(internal_error)?.ok_or_else(missing)?;
        let owner=row.kinds_user_id;
        let current=if owner==0{None}else{
            let entry:Publication=tx.fetch_optional(publication.as_str(),()).await.map_err(internal_error)?.ok_or_else(missing)?;
            Some(entry.marketplace_resources_recommendation_score)
        };
        let publisher:Option<Publisher>=tx.fetch_optional(format!("SELECT {} FROM users WHERE users.id = {owner}",users_projection()),()).await.map_err(internal_error)?;
        if apply(&mut row.kinds_json.0,&row.kinds_kind,owner==0,&edit)?{
            tx.execute(format!("UPDATE kinds SET json=?, updated_at=now() WHERE kinds.id = {resource_id}"),(python_json_value(&row.kinds_json.0),)).await.map_err(internal_error)?;
            crate::skills::invalidate_kind(state,&row.kinds_kind,resource_id,owner,&row.kinds_namespace,&row.kinds_name).await;
        }else if let Some(score)=edit.score.filter(|x|current.is_some_and(|v|*x!=v)){
            tx.execute(format!("UPDATE marketplace_resources SET recommendation_score={score}, \
                 updated_at=now() WHERE marketplace_resources.kind_id = {resource_id}"),()).await.map_err(internal_error)?;
        }
        Ok(Completion::Commit((publisher,owner!=0)))
    },unhandled).await?;
    let row =
        SystemRow::refreshed(crate::admin_public_writes::refresh_row(state, resource_id).await?)
            .map_err(internal_error)?;
    let published_score = if published {
        let entry: Publication = mysql
            .fetch_one(publication, ())
            .await
            .map_err(internal_error)?;
        Some(entry.marketplace_resources_recommendation_score)
    } else {
        None
    };
    Source {
        id: row.kinds_id,
        user_id: row.kinds_user_id,
        kind: &row.kinds_kind,
        name: &row.kinds_name,
        payload: row.payload().unwrap_or(&KindPayload::default()),
        publisher_user_name: publisher.as_ref().map(|x| x.users_user_name.as_str()),
        published_score,
        updated_at: row.kinds_updated_at,
    }
    .to_response()
}
#[test]
fn publisher_controls_examples_and_system_patch_preserves_other_fields() {
    let mut doc = json!({"spec":{"capability":{"description":"existing"}}});
    let edit = parse(&json!({"example_conversations":null,"recommendation_score":10})).unwrap();
    assert!(apply(&mut doc, "Team", false, &edit).is_err());
    assert!(apply(&mut doc, "Team", true, &edit).unwrap());
    assert_eq!(
        doc["spec"]["capability"],
        json!({"description":"existing","marketplace":{"recommendationScore":10,"exampleConversations":[]}})
    );
    assert!(parse(&json!({"recommendation_score":101})).is_err());
}
