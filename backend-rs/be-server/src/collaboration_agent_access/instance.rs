// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A publication is separate from the Team document. Editing or importing a
//! Team cannot create an inbox or restore a retired address.
use super::{authorization::agent_access, *};
use crate::responses::create::wework;
use brz_mysql::MysqlService;
use serde_json::{Value, json};
use wegent_project_coordination::project_store;
use wegent_project_participation::assignment_index::index_id;

#[derive(Serialize)]
pub(crate) struct Instance {
    pub(crate) instance_id: Option<String>,
    namespace: String,
    #[serde(serialize_with = "serialize_owner")]
    pub(super) owner_id: i32,
    can_manage: bool,
}

fn serialize_owner<S: serde::Serializer>(owner: &i32, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_str(owner)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Publication {
    instance_id: Option<String>,
    enabled: bool,
}

pub(crate) const SLOT_KEY: &str = "collaboration-instance";
pub(crate) const SLOT: &str="i.resource_type='agent_instance'
            AND i.assignee_team_id=k.id AND i.created_by_user_id=k.user_id
            AND i.status='active' AND CAST(i.metadata->>'$.namespace' AS BINARY)=CAST(k.namespace AS BINARY)";

fn key(team: i64) -> String {
    index_id(SLOT_KEY, &team.to_string())
}

// The Team lock serializes first publication as well as retirement. Use a
// locking read for the slot too, so a stale management page cannot replace
// an address created by a concurrent request.
pub(crate) async fn lookup(
    tx: &mut impl MysqlTransaction,
    team: i64,
    actor: i32,
    write: bool,
) -> MysqlResult<Option<Instance>> {
    let access = agent_access(actor, write);
    let manage = if write {
        "TRUE".to_string()
    } else {
        agent_access(actor, true)
    };
    let lock = if write {
        "FOR UPDATE OF k FOR SHARE OF u,i"
    } else {
        "FOR SHARE"
    };
    let row: Option<(i32, String, i32, Option<String>)> = tx
        .fetch_optional(
            format!(
                "SELECT k.user_id,k.namespace,IF({manage},1,0),i.task_id
        FROM kinds k JOIN users u ON u.id=k.user_id AND u.is_active=TRUE
        LEFT JOIN loop_items i ON i.id=? AND {SLOT}
        WHERE k.id=? AND {access} {lock}"
            ),
            (key(team), team),
        )
        .await?;
    Ok(row.map(|(owner, namespace, manage, instance_id)| Instance {
        owner_id: owner,
        namespace,
        can_manage: manage != 0,
        instance_id,
    }))
}

fn unavailable() -> FastApiError {
    FastApiError::not_found("Agent instance unavailable")
}

#[brz_http_server::get("/api/v1/collaboration-agents/:team_id/instance", api_log = false)]
async fn read_instance(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    team_id: i64,
) -> Result<Value, FastApiError> {
    let mut view = mysql
        .with_transaction(async |tx| super::routing::issue_offers(tx, team_id, user.id).await)
        .await
        .map_err(internal_error)?
        .ok_or_else(unavailable)?;
    let mut instance = view["instance"].take();
    instance["offered_device"] = view["offered_device"].take();
    instance["offered_model"] = view["offered_model"].take();
    Ok(instance)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Search {
    name: String,
    namespace: Option<String>,
    owner_id: Option<i32>,
}

#[derive(FromMysqlRow, Serialize)]
struct Match {
    team_id: i64,
    name: String,
    display_name: String,
    namespace: String,
    #[serde(serialize_with = "serialize_owner")]
    owner_id: i32,
    instance_id: String,
}

#[brz_http_server::get("/api/v1/collaboration-agents/instances", api_log = false)]
async fn search(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    query: Query<Search>,
) -> Result<Value, FastApiError> {
    use crate::sql_support::StatementArg::{Int, Str};
    let Search {
        name,
        namespace,
        owner_id,
    } = query.0;
    if name.trim().is_empty()
        || name.chars().count() > 100
        || owner_id.is_some_and(|id| id <= 0)
        || namespace
            .as_ref()
            .is_some_and(|ns| ns.trim().is_empty() || ns.chars().count() > 100)
    {
        return Err(invalid_query());
    }
    let mut args = vec![Str(name)];
    let mut filters = String::new();
    if let Some(namespace) = namespace {
        filters.push_str(" AND namespace=?");
        args.push(Str(namespace));
    }
    if let Some(owner) = owner_id {
        filters.push_str(" AND user_id=?");
        args.push(Int(i64::from(owner)));
    }
    let access = agent_access(user.id, false);
    // Seek on idx_kinds_name_kind_ns_active and cap the physical candidate
    // window before checking grants. The slot is always a primary-key join.
    let mut rows: Vec<Match> = mysql
        .fetch_all(
            format!(
                "SELECT k.id AS team_id, k.name,k.namespace,k.user_id AS owner_id,
            COALESCE(NULLIF(k.json->>'$.metadata.displayName',''),k.name) AS display_name,
            i.task_id AS instance_id
            FROM (SELECT id FROM kinds WHERE name=? AND kind='Team' {filters}
                ORDER BY namespace,is_active,id LIMIT 64) candidates
            JOIN kinds k ON k.id=candidates.id
            JOIN users u ON u.id=k.user_id AND u.is_active=TRUE
            JOIN loop_items i ON i.id=SHA2(CONCAT('{SLOT_KEY}:',k.id),256) AND {SLOT}
            WHERE {access} ORDER BY k.namespace,k.id LIMIT 9 FOR SHARE"
            ),
            args,
        )
        .await
        .map_err(internal_error)?;
    let truncated = rows.len() > 8;
    rows.truncate(8);
    Ok(json!({"instances":rows,"truncated":truncated}))
}

#[brz_http_server::patch("/api/v1/collaboration-agents/:team_id/instance", api_log = false)]
async fn publish(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    team_id: i64,
    body: Publication,
) -> Result<Instance, FastApiError> {
    mysql
        .with_transaction(async |tx| {
            let Some(mut current) = lookup(tx, team_id, user.id, true).await? else {
                return Ok(Err(unavailable()));
            };
            if current.instance_id != body.instance_id {
                return Ok(Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Agent instance changed",
                )));
            }
            if current.instance_id.is_some() == body.enabled {
                return Ok(Ok(current));
            }
            let id = key(team_id);
            current.instance_id = body.enabled.then(wework::uuid_v4);
            let status = if body.enabled { "active" } else { "retired" };
            let metadata = Json(json!({"namespace":current.namespace, "changed_by":user.id}));
            project_store::insert_once(
                tx,
                "agent_instance",
                json!({
                    "id": id, "assignee_team_id":team_id, "cloud_project_id":""
                }),
            )
            .await?;
            tx.execute(
                format!(
                    "UPDATE loop_items SET created_by_user_id=?,task_id=?,status=?,metadata=?,
            updated_at={} WHERE id=? AND resource_type='agent_instance' AND assignee_team_id=?",
                    project_store::DATABASE_NOW_SQL
                ),
                (
                    current.owner_id,
                    current.instance_id.as_deref().unwrap_or_default(),
                    status,
                    metadata,
                    id,
                    team_id,
                ),
            )
            .await?;
            Ok(Ok(current))
        })
        .await
        .map_err(internal_error)?
}

#[cfg(test)]
pub(crate) async fn set(
    state: &AppState,
    actor: SessionUser,
    team: i64,
    address: Option<String>,
    enabled: bool,
) -> Result<Option<String>, FastApiError> {
    publish(
        &state.mysql,
        actor,
        team,
        Publication {
            instance_id: address,
            enabled,
        },
    )
    .await
    .map(|slot| slot.instance_id)
}

#[cfg(test)]
async fn find(state: &AppState, actor: SessionUser, name: &str) -> Value {
    search(
        &state.mysql,
        actor,
        Query(Search {
            name: name.into(),
            namespace: Some("default".into()),
            owner_id: Some(9),
        }),
    )
    .await
    .unwrap()
}

#[cfg(test)]
pub(crate) async fn verify_direct_visibility(
    state: &AppState,
    actor: impl Fn() -> SessionUser,
    expected: Option<&str>,
) {
    super::a2a::verify_address(state, actor().into(), 3101, expected).await;
    let found = find(state, actor(), "Direct").await;
    let lookup = read_instance(&state.mysql, actor(), 3101).await;
    if let Some(address) = expected {
        assert_eq!(found["instances"][0]["instance_id"], address);
        assert_eq!(lookup.unwrap()["instance_id"], address);
    } else {
        assert_eq!(found["instances"], json!([]));
        assert_eq!(lookup.unwrap_err().status(), StatusCode::NOT_FOUND);
    }
}

#[cfg(test)]
pub(crate) async fn verify_search(state: &AppState, user: fn(i32) -> SessionUser, address: &str) {
    let found = find(state, user(7), "By group").await;
    assert_eq!(found["instances"][0]["instance_id"], address);
    assert_eq!(found["instances"][0]["team_id"], 3102);
    assert_eq!(found["instances"][0]["owner_id"], "9");
    assert_eq!(find(state, user(7), "Direct").await["instances"], json!([]));
    let live = read_instance(&state.mysql, user(7), 3102).await.unwrap();
    assert_eq!(live["instance_id"], address);
    assert_eq!(live["can_manage"], true);
}
