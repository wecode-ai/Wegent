// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! An offer is scoped to one active Project/Agent binding, never to the device pool.
use brz_mysql::MysqlResult;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use wegent_backend_persistence::mysql_query::MysqlQuery;
use wegent_backend_persistence::sql_support::quote_sql_literal as literal;

/// The matching Team grant is independent of the resource offer. This
/// predicate uses the caller's active binding (alias a), never a sibling.
pub const PROJECT_SCOPE: &str = "(NOT (JSON_EXTRACT(a.metadata,'$.authorization_version') <=> 3)
    OR EXISTS (SELECT 1 FROM resource_members v
      WHERE v.resource_type='Team' AND v.resource_id=CAST(JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.wegent_team_id')) AS SIGNED)
        AND v.entity_type='project' AND v.entity_id=a.cloud_project_id COLLATE utf8mb4_unicode_ci
        AND CAST(v.resource_type AS BINARY)='Team' AND CAST(v.entity_type AS BINARY)='project'
        AND CAST(v.entity_id AS BINARY)=CAST(a.cloud_project_id AS BINARY)
        AND CAST(v.status AS BINARY)='approved' AND CAST(v.role AS BINARY) IN ('Owner','Maintainer','Developer')
      FOR SHARE))";

/// Callers supply trusted SQL aliases, never user input. Agent ownership and
/// active status are verified by the enclosing query (or authenticated draft).
pub fn resource_scope_sql(agent: &str, resource: &str) -> String {
    format!(
        "{resource}.is_active=TRUE AND {resource}.user_id>0
         AND CAST({resource}.kind AS BINARY) IN ('Device','Model')
         AND JSON_EXTRACT({resource}.json,'$.spec.workspaceOwnerId') IS NULL
         AND ((CAST({resource}.namespace AS BINARY)='default' AND {resource}.user_id={agent}.user_id)
           OR ({resource}.namespace <> 'default' AND {resource}.namespace NOT LIKE 'projects/%'
             AND CAST({resource}.namespace AS BINARY)=CAST({agent}.namespace AS BINARY)
             AND EXISTS (SELECT 1 FROM namespace scope_ns
               LEFT JOIN resource_members scope_m ON scope_m.resource_id=scope_ns.id
                 AND scope_m.resource_type='Namespace' AND scope_m.entity_type='user'
                 AND scope_m.entity_id=CAST({agent}.user_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
                 AND CAST(scope_m.resource_type AS BINARY)='Namespace'
                 AND CAST(scope_m.entity_type AS BINARY)='user'
                 AND CAST(scope_m.entity_id AS BINARY)=CAST({agent}.user_id AS BINARY)
                 AND CAST(scope_m.status AS BINARY)='approved' AND CAST(scope_m.`role` AS BINARY)='Owner'
               WHERE scope_ns.name={resource}.namespace AND scope_ns.is_active=TRUE
                 AND CAST(scope_ns.name AS BINARY)=CAST({resource}.namespace AS BINARY)
                 AND CAST(scope_ns.level AS BINARY)='group'
                 AND (scope_ns.owner_user_id={agent}.user_id OR scope_m.id IS NOT NULL)
               FOR SHARE)))"
    )
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DeviceOffer {
    pub group: bool,
    pub owner: i32,
    pub resource: i64,
    pub grant: i64,
}

#[derive(Default, Debug, Clone)]
pub struct AgentOffer {
    pub device: Option<DeviceOffer>,
    pub model: Option<ModelOffer>,
}
impl AgentOffer {
    pub fn model_user(&self, actor: i64) -> i64 {
        self.model
            .as_ref()
            .map_or(actor, |model| i64::from(model.grantor))
    }
}

#[derive(Debug, Clone)]
pub struct ModelOffer {
    /// An owner of the agent with authority over the resource namespace.
    /// This may differ from the creator of a group model.
    pub grantor: i32,
    pub resource: i64,
    pub owner: i32,
    pub name: String,
    pub namespace: String,
    pub grant: i64,
}

// Persisted offer and device ids are canonical decimal strings, never JSON numbers.
fn matches_id(value: &Value, expected: i64) -> bool {
    value.as_str().is_some_and(|text| {
        matches!(text.as_bytes().first(), Some(b'1'..=b'9')) && text.parse::<i64>() == Ok(expected)
    })
}

impl ModelOffer {
    pub fn model_type(&self) -> &'static str {
        if self.namespace == "default" {
            "user"
        } else {
            "group"
        }
    }
    pub fn identity(&self, runtime: &str) -> Value {
        serde_json::json!({"runtime":runtime,"source":"cloud","provider":"cloud","model_id":self.name,"cloud_model":{"name":self.name,"type":self.model_type(),"namespace":self.namespace,"resource_user_id":self.owner}})
    }
    fn matches(&self, route: &Value) -> bool {
        let runtime = route["model"]["runtime"].as_str().unwrap_or_default();
        !runtime.is_empty()
            && runtime != "acp"
            && matches_id(&route["project_model_offer"], self.grant)
            && route["model"] == self.identity(runtime)
    }
}

#[derive(brz_mysql::FromMysqlRow)]
struct OfferRow {
    agent: String,
    project: String,
    resource: i64,
    grant_id: i64,
    kind: String,
    owner: i32,
    name: String,
    namespace: String,
    grantor: i32,
}

pub async fn offers_on(
    query: &mut impl MysqlQuery,
    project: &str,
    agent: &str,
) -> MysqlResult<AgentOffer> {
    if agent.is_empty()
        || !project
            .parse::<i64>()
            .is_ok_and(|id| id > 0 && id.to_string() == project)
    {
        return Ok(AgentOffer::default());
    }
    let rows = query
        .fetch_all(
            offer_sql("a.id=? AND a.cloud_project_id=?", "LIMIT 3 FOR SHARE"),
            (agent, project),
        )
        .await?;
    Ok(from_rows(rows))
}

/// The inference gateway starts with the signed child, grantor and Model IDs.
/// Reuse admission checks on every request, including after revocation/regrant.
pub fn project_model_grant_sql() -> String {
    let offers = offer_sql(
        "r.id=? AND t.user_id=? AND d.id=? AND d.kind='Model'",
        "LIMIT 1 FOR SHARE",
    );
    format!("SELECT grant_id FROM ({offers}) active_grant")
}

fn offer_sql(filter: &str, suffix: &str) -> String {
    let scope = resource_scope_sql("t", "d");
    format!(
        "SELECT a.id AS agent, a.cloud_project_id AS project, d.id AS resource,r.id AS grant_id,d.kind,d.user_id AS owner,d.name,d.namespace,t.user_id AS grantor FROM loop_items a
         JOIN loop_items p ON p.id=a.cloud_project_id AND p.resource_type='project' AND p.status='active'
          AND (p.deleted_at IS NULL OR p.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
         JOIN kinds t ON t.id=CAST(JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.wegent_team_id')) AS SIGNED)
          AND CAST(t.id AS BINARY)=CAST(JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.wegent_team_id')) AS BINARY)
          AND t.kind='Team' AND t.is_active=TRUE AND t.namespace NOT LIKE 'projects/%'
         JOIN users u ON u.id=t.user_id AND u.is_active=TRUE AND u.id>0
         JOIN resource_members g ON g.resource_id=t.id AND g.resource_type='CollaborationAgent'
          AND CAST(g.resource_type AS BINARY)='CollaborationAgent'
          AND g.entity_type='project' AND CAST(g.entity_type AS BINARY)='project'
          AND g.entity_id=p.id COLLATE utf8mb4_unicode_ci AND CAST(g.entity_id AS BINARY)=CAST(p.id AS BINARY)
          AND CAST(g.status AS BINARY)='approved' AND CAST(g.`role` AS BINARY)='Developer'
          AND g.invited_by_user_id=u.id
         JOIN resource_members r ON r.entity_type='agent_grant' AND CAST(r.entity_type AS BINARY)='agent_grant'
          AND r.entity_id=CAST(g.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
          AND CAST(r.entity_id AS BINARY)=CAST(g.id AS BINARY)
          AND r.resource_type IN ('CollaborationAgentDevice','CollaborationAgentModel')
          AND r.status='approved' AND CAST(r.status AS BINARY)='approved'
          AND CAST(r.`role` AS BINARY)='Developer' AND r.invited_by_user_id=u.id
         JOIN kinds d ON d.id=r.resource_id AND {scope}
          AND CAST(d.kind AS BINARY) IN ('Device','Model') AND CAST(r.resource_type AS BINARY)=CAST(CONCAT('CollaborationAgent',d.kind) AS BINARY)
         WHERE {filter} AND {PROJECT_SCOPE} AND a.status='active' AND a.resource_type='chat_agent'
          AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.visibility')),'public') <> 'private'
          AND (a.deleted_at IS NULL OR a.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
         {suffix}")
}

fn from_rows(rows: Vec<OfferRow>) -> AgentOffer {
    let mut offers = AgentOffer::default();
    for OfferRow {
        resource,
        grant_id: grant,
        kind,
        owner,
        name,
        namespace,
        grantor,
        ..
    } in rows
    {
        match kind.as_str() {
            "Device" if offers.device.is_none() => {
                offers.device = Some(DeviceOffer {
                    group: namespace != "default",
                    resource,
                    grant,
                    owner,
                })
            }
            "Model" if offers.model.is_none() => {
                offers.model = Some(ModelOffer {
                    grantor,
                    resource,
                    grant,
                    owner,
                    name,
                    namespace,
                })
            }
            _ => return AgentOffer::default(),
        }
    }
    offers
}

/// One queue notification pass only. Claims always perform their own locking read.
#[derive(Default)]
pub(super) struct DiscoveryOffers {
    agents: HashMap<String, (String, AgentOffer)>,
}

impl DiscoveryOffers {
    pub(super) async fn load<'a>(
        query: &mut impl MysqlQuery,
        queued: impl Iterator<Item = &'a super::executions::QueueExecution>,
    ) -> MysqlResult<Self> {
        let mut ids = HashSet::new();
        for execution in queued {
            let selection = &execution.selection;
            if needs_offer(&selection["runner_routing"])
                && let Some(id) = execution.agent_id.as_deref()
            {
                ids.insert(id);
            }
            if let Some(group) = selection["group_runner_requirements"].as_object() {
                for (agent, route) in group {
                    if needs_offer(route) {
                        ids.insert(agent.as_str());
                    }
                }
            }
        }
        let mut agents = HashMap::new();
        for batch in ids.into_iter().collect::<Vec<_>>().chunks(256) {
            let keys = batch
                .iter()
                .map(|id| literal(id))
                .collect::<Vec<_>>()
                .join(",");
            let rows: Vec<OfferRow> = query
                .fetch_all(offer_sql(&format!("a.id IN ({keys})"), ""), ())
                .await?;
            let mut grouped: HashMap<String, Vec<OfferRow>> = HashMap::new();
            for row in rows {
                grouped.entry(row.agent.clone()).or_default().push(row);
            }
            for (id, rows) in grouped {
                agents.insert(id, (rows[0].project.clone(), from_rows(rows)));
            }
        }
        Ok(Self { agents })
    }

    pub(super) fn checked(&self, project: &str, agent: &str, route: &Value) -> Option<AgentOffer> {
        if !needs_offer(route) {
            return Some(AgentOffer::default());
        }
        let (current, offers) = self.agents.get(agent)?;
        if current != project {
            return None;
        }
        checked(offers.clone(), route)
    }
}

fn needs_offer(route: &Value) -> bool {
    route.get("project_device_offer").is_some()
        || route["source"] == "project_agent"
        || route.get("project_model_offer").is_some()
        || route["model_source"] == "project_agent"
}

impl DeviceOffer {
    pub fn matches_environment(&self, id: &Value) -> bool {
        matches_id(id, self.resource)
    }

    /// Only resolve the previously verified resource for this owner and route.
    /// A name shared with another record cannot grant access to its owner.
    pub async fn bound_on(
        self,
        query: &mut impl MysqlQuery,
        owner: i64,
        alias: &str,
    ) -> MysqlResult<bool> {
        Ok(self.resolve_on(query, owner, alias).await?.is_some())
    }

    pub async fn resolve_on(
        self,
        query: &mut impl MysqlQuery,
        owner: i64,
        alias: &str,
    ) -> MysqlResult<Option<wegent_device_identity::DeviceKindRow>> {
        if owner != i64::from(self.owner) {
            return Ok(None);
        }
        let personal =
            wegent_device_identity::resolve_owned_device_alias_on(query, owner, alias).await?;
        if !self.group {
            return Ok(personal.filter(|d| d.id == self.resource));
        }
        if personal.is_some() {
            return Ok(None);
        }
        let record: Option<wegent_device_identity::DeviceKindRow> = query
            .fetch_optional(
                "SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds
             WHERE id=? AND user_id=? AND namespace<>'default' AND kind='Device' AND is_active=TRUE",
                (self.resource, owner),
            )
            .await?;
        Ok(wegent_device_identity::resolve_device_alias(record.as_slice(), alias).cloned())
    }

    fn matches(&self, route: &Value) -> bool {
        let policy = &route["execution_policy"];
        matches_id(&route["project_device_offer"], self.grant)
            && policy["mode"] == "fixed"
            && self.matches_environment(&policy["environment_id"])
            && route["model"]["source"] == "cloud"
    }
}

/// Exact offer identity prevents revoke/regrant from reviving old assignments.
pub async fn checked_on(
    query: &mut impl MysqlQuery,
    project: &str,
    agent: &str,
    route: &Value,
) -> MysqlResult<Option<AgentOffer>> {
    if !needs_offer(route) {
        return Ok(Some(AgentOffer::default()));
    }
    Ok(checked(offers_on(query, project, agent).await?, route))
}

fn checked(mut offers: AgentOffer, route: &Value) -> Option<AgentOffer> {
    let device = route.get("project_device_offer").is_some() || route["source"] == "project_agent";
    let model =
        route.get("project_model_offer").is_some() || route["model_source"] == "project_agent";
    if !device {
        offers.device = None;
    } else if !offers.device.is_some_and(|d| d.matches(route)) {
        return None;
    }
    if !model {
        offers.model = None;
    } else if !offers.model.as_ref().is_some_and(|m| m.matches(route)) {
        return None;
    }
    Some(offers)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn model_grant_rejects_credential_owner_substitution() {
        let offer = ModelOffer {
            grantor: 42,
            resource: 88,
            grant: 29,
            owner: 42,
            name: "private".into(),
            namespace: "default".into(),
        };
        let mut route = json!({"project_model_offer":"29","model":offer.identity("codex")});
        assert!(offer.matches(&route));
        route["model"]["cloud_model"]["resource_user_id"] = json!(100);
        assert!(!offer.matches(&route));
    }
    #[test]
    fn group_model_requires_exact_namespace_and_type() {
        let offer = ModelOffer {
            grantor: 31,
            resource: 88,
            grant: 29,
            owner: 42,
            name: "private".into(),
            namespace: "engineering".into(),
        };
        let mut route = json!({"project_model_offer":"29","model":offer.identity("codex")});
        assert_eq!(route["model"]["cloud_model"]["type"], "group");
        assert_eq!(route["model"]["cloud_model"]["resource_user_id"], 42);
        assert!(offer.matches(&route));
        route["model"]["cloud_model"]["namespace"] = json!("sales");
        assert!(!offer.matches(&route));
        route["model"]["cloud_model"]["namespace"] = json!("engineering");
        route["model"]["cloud_model"]["type"] = json!("user");
        assert!(!offer.matches(&route));
        let offered = AgentOffer {
            model: Some(offer),
            ..Default::default()
        };
        assert_eq!(offered.model_user(51), 31);
    }

    #[test]
    fn queued_device_offer_cannot_be_replayed_for_a_pool_another_grant_or_local_account() {
        let offer = DeviceOffer {
            group: false,
            resource: 99,
            owner: 42,
            grant: 28,
        };
        let route = json!({"execution_policy":{"mode":"fixed","environment_id":"99"},"project_device_offer":"28","model":{"source":"cloud"}});
        assert!(offer.matches(&route));
        assert!(!DeviceOffer { grant: 29, ..offer }.matches(&route));
        assert!(
            !DeviceOffer {
                resource: 100,
                ..offer
            }
            .matches(&route)
        );
        for id in [json!(28), json!("028"), json!("+28")] {
            let mut malformed = route.clone();
            malformed["project_device_offer"] = id;
            assert!(!offer.matches(&malformed));
        }
        let mut pool = route.clone();
        pool["execution_policy"]["mode"] = json!("project_pool");
        assert!(!offer.matches(&pool));
        let mut native = route;
        native["model"]["source"] = json!("native");
        assert!(!offer.matches(&native));
    }
}
