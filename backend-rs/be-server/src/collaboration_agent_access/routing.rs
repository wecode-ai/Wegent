// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Independent Issues consume only personal offers, never a project or a Bot's private defaults.
use super::{
    authorization::{
        APPROVED_GRANT, EVERYONE_RECIPIENT, USE_ROLE, agent_access, direct_recipient,
        group_recipient,
    },
    resource_grants::CHILDREN,
};
use crate::loop_item_executions::agent_offer::{
    AgentOffer, DeviceOffer, ModelOffer, resource_scope_sql,
};
use crate::{
    auth::SessionUser, cloud_projects::internal_error, http_compat::FastApiError, state::AppState,
};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wegent_teams::{ExecutionPolicy, ModelPolicy};

#[cfg(test)]
#[path = "routing_tests.rs"]
pub(super) mod tests;

#[derive(Deserialize, Serialize)]
struct OwnerPolicies {
    execution_policy: Option<ExecutionPolicy>,
    model_policy: Option<ModelPolicy>,
}

#[derive(Serialize)]
struct Selection {
    mode: &'static str,
}

#[derive(Serialize)]
struct OfferLabel {
    grant_id: String,
    name: String,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Routing {
    Owner(Box<OwnerPolicies>),
    Recipient {
        execution_policy: Selection,
        model_policy: Selection,
        #[serde(skip_serializing_if = "Option::is_none")]
        offered_device: Option<OfferLabel>,
        #[serde(skip_serializing_if = "Option::is_none")]
        offered_model: Option<OfferLabel>,
    },
}

#[derive(FromMysqlRow)]
struct Resource {
    kind: String,
    id: i64,
    owner: i32,
    name: String,
    namespace: String,
    grant_id: i64,
    label: String,
}

#[derive(Default)]
struct Resolved {
    offer: AgentOffer,
    device: Option<OfferLabel>,
    model: Option<OfferLabel>,
}

impl Resolved {
    fn add(&mut self, row: Resource, grantor: i32) {
        let label = OfferLabel {
            grant_id: row.grant_id.to_string(),
            name: row.label,
        };
        match row.kind.as_str() {
            "Device" => {
                self.device = Some(label);
                self.offer.device = Some(DeviceOffer {
                    resource: row.id,
                    grant: row.grant_id,
                    owner: row.owner,
                    group: row.namespace != "default",
                });
            }
            "Model" => {
                self.model = Some(label);
                self.offer.model = Some(ModelOffer {
                    resource: row.id,
                    grant: row.grant_id,
                    owner: row.owner,
                    grantor,
                    name: row.name,
                    namespace: row.namespace,
                });
            }
            _ => unreachable!("exact resource kind predicate"),
        }
    }
}

// Resolve device and model independently: direct, then groups in numeric
// order, then an explicit instance-wide offer. Projects never participate.
async fn recipient_resources(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    actor: i32,
    owner: i32,
) -> MysqlResult<Resolved> {
    let label = super::resource_grants::label_sql("d");
    let scope = resource_scope_sql("k", "d");
    let direct = direct_recipient(actor);
    let group = group_recipient(actor);
    let best = |kind: &str| {
        format!(
            "(SELECT d.kind, d.id, d.user_id AS owner, d.name, d.namespace, r.id AS grant_id,
            {label} AS label
          FROM kinds k JOIN resource_members g ON g.resource_id=k.id AND {APPROVED_GRANT}
             AND g.invited_by_user_id=k.user_id AND {USE_ROLE}
          JOIN resource_members r ON {CHILDREN} AND r.invited_by_user_id=k.user_id
             AND r.resource_type='CollaborationAgent{kind}'
             AND CAST(r.resource_type AS BINARY)='CollaborationAgent{kind}'
             AND CAST(r.status AS BINARY)='approved' AND CAST(r.`role` AS BINARY)='Developer'
          JOIN kinds d ON d.id=r.resource_id AND CAST(d.kind AS BINARY)='{kind}' AND {scope}
          WHERE k.id=? AND (({direct}) OR ({group}) OR ({EVERYONE_RECIPIENT}))
          ORDER BY FIELD(g.entity_type,'user','namespace','everyone'),
                   CAST(NULLIF(g.entity_id,'all') AS UNSIGNED), r.id
          LIMIT 1 FOR SHARE)"
        )
    };
    let rows: Vec<Resource> = tx
        .fetch_all(
            format!("{} UNION ALL {}", best("Device"), best("Model")),
            (team_id, team_id),
        )
        .await?;
    let mut resolved = Resolved::default();
    for row in rows {
        resolved.add(row, owner);
    }
    Ok(resolved)
}

pub(crate) async fn personal_offer(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    actor: i32,
    address: Option<&str>,
) -> MysqlResult<Option<AgentOffer>> {
    let owner = if let Some(address) = address {
        let Some(slot) = super::instance::lookup(tx, team_id, actor, false).await? else {
            return Ok(None);
        };
        if slot.instance_id.as_deref() != Some(address) {
            return Ok(None);
        }
        slot.owner_id
    } else {
        let Some((owner, _)) = authorized_team(tx, team_id, actor).await? else {
            return Ok(None);
        };
        owner
    };
    if actor == owner {
        return Ok(Some(AgentOffer::default()));
    }
    Ok(Some(
        recipient_resources(tx, team_id, actor, owner).await?.offer,
    ))
}

async fn authorized_team(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    actor: i32,
) -> MysqlResult<Option<(i32, Option<Json<Value>>)>> {
    let access = agent_access(actor, false);
    // Select the same leader as the editor. A recipient needs no Bot lookup.
    tx.fetch_optional(
        format!(
            "SELECT k.user_id, IF(k.user_id=?, JSON_EXTRACT(k.json, CONCAT(
                    COALESCE(SUBSTRING_INDEX(JSON_UNQUOTE(
                        JSON_SEARCH(k.json,'one','leader',NULL,'$.spec.members[*].role')
                    ),'.role',1),'$.spec.members[0]'),'.botRef')), NULL)
                 FROM kinds k JOIN users u ON u.id=k.user_id AND u.is_active=TRUE
                 WHERE k.id=? AND {access} FOR SHARE"
        ),
        (actor, team_id),
    )
    .await
}

pub(crate) async fn issue_offers(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    actor: i32,
) -> MysqlResult<Option<Value>> {
    let Some(slot) = super::instance::lookup(tx, team_id, actor, false).await? else {
        return Ok(None);
    };
    let mut data = serde_json::json!({"instance":slot});
    if slot.owner_id != actor {
        let resources = recipient_resources(tx, team_id, actor, slot.owner_id).await?;
        data["offered_device"] = serde_json::json!(resources.device);
        data["offered_model"] = serde_json::json!(resources.model);
    }
    Ok(Some(data))
}

async fn routing(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    actor: i32,
) -> MysqlResult<Option<Routing>> {
    let Some((owner, leader)) = authorized_team(tx, team_id, actor).await? else {
        return Ok(None);
    };
    if actor != owner {
        const SELECT: Selection = Selection {
            mode: "user_select",
        };
        let resources = recipient_resources(tx, team_id, actor, owner).await?;
        return Ok(Some(Routing::Recipient {
            execution_policy: SELECT,
            model_policy: SELECT,
            offered_device: resources.device,
            offered_model: resources.model,
        }));
    }
    let Some(Json(reference)) = leader else {
        return Ok(None);
    };
    let namespace = reference
        .get("namespace")
        .map_or(Some("default"), Value::as_str);
    let (Some(namespace), Some(name)) = (namespace, reference["name"].as_str()) else {
        return Ok(None);
    };
    let bot: Option<(Json<Box<OwnerPolicies>>,)> = tx
        .fetch_optional(
            "SELECT JSON_OBJECT('execution_policy',json->'$.spec.execution_policy',
                                'model_policy',json->'$.spec.model_policy')
             FROM kinds WHERE kind='Bot' AND user_id=? AND namespace=? AND name=?
                   AND is_active=TRUE FOR SHARE",
            (owner, namespace, name),
        )
        .await?;
    Ok(bot.map(|(Json(policies),)| Routing::Owner(policies)))
}

#[brz_http_server::get("/api/v1/collaboration-agents/:team_id/routing", api_log = false)]
async fn read_routing(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    team_id: i64,
) -> Result<Routing, FastApiError> {
    state
        .mysql
        .with_transaction(async |tx| routing(tx, team_id, user.id).await)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| FastApiError::not_found("Agent routing unavailable"))
}
