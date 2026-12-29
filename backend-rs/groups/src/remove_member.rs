// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Removing a user transfers the group's resources and linked wiki plans atomically.
use super::{
    CountRow, EntityResolvers, FastApiError, MEMBER_COLUMNS, MysqlService, RedisService,
    SessionUser, internal,
    members::{Action, approved_member, require_group},
    namespace_by_name,
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

fn member_missing() -> FastApiError {
    FastApiError::not_found("Member not found")
}

#[brz_http_server::delete("/api/groups/:group_name/members/:user_id")]
async fn remove_member(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
    group_name: &str,
    user_id: i64,
) -> Result<Response, FastApiError> {
    let target = approved_member(mysql, group_name, user_id)
        .await?
        .ok_or_else(member_missing)?;
    let group = require_group(
        mysql,
        redis.as_ref(),
        resolvers,
        group_name,
        i64::from(user.id),
        &user.role,
        Action::Remove(user_id),
    )
    .await?;
    if target.resource_members_role == "Owner" {
        let namespace = namespace_by_name(mysql, group_name)
            .await
            .map_err(internal)?
            .ok_or_else(member_missing)?;
        let count_query = format!(
            "SELECT count(*) AS count_1 FROM (SELECT {MEMBER_COLUMNS} FROM resource_members \
             WHERE resource_members.resource_type = 'Namespace' \
             AND resource_members.resource_id = ? AND resource_members.`role` = 'Owner' \
             AND resource_members.status = 'approved') AS anon_1"
        );
        let count: CountRow = mysql
            .fetch_one(count_query, (namespace.namespace_id,))
            .await
            .map_err(internal)?;
        if count.count_1 <= 1 {
            return Err(FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "Cannot remove the last owner. Transfer ownership first.",
            ));
        }
    }
    mysql
        .with_transaction(async |tx| {
            transfer(tx, group_name, user_id, group.namespace_owner_user_id).await?;
            tx.execute(
                "DELETE FROM resource_members WHERE resource_members.id = ?",
                (target.resource_members_id,),
            )
            .await?;
            Ok(())
        })
        .await
        .map_err(internal)?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

async fn transfer(
    tx: &mut impl MysqlTransaction,
    group: &str,
    from: i64,
    to: i64,
) -> MysqlResult<()> {
    let wikis: Vec<KindRow> = tx
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'KnowledgeBase' AND \
                kinds.namespace = ? AND kinds.user_id = ? AND kinds.is_active IS true FOR UPDATE"
            ),
            (group, from),
        )
        .await?;
    for wiki in wikis {
        let spec = &wiki.json.0["spec"];
        if spec["kbType"] != "code_wiki" {
            continue;
        }
        let Some(id) = spec["scheduledUpdateSubscriptionId"]
            .as_i64()
            .filter(|v| *v > 0)
        else {
            continue;
        };
        let plan: Option<KindRow> = tx.fetch_optional(format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = ? AND kinds.is_active = 1 FOR UPDATE"),
            (id,),
        ).await?;
        if let Some(mut plan) = plan
            && plan.kind == "Subscription"
            && retarget(&mut plan.json.0, wiki.id, &wiki.name, group, from, to)
        {
            tx.execute(
                "UPDATE kinds SET user_id=?, namespace=?, json=?, updated_at=now() \
                    WHERE kinds.id = ?",
                (to, group, Json(plan.json.0), id),
            )
            .await?;
        }
    }
    tx.execute(
        "UPDATE kinds SET user_id=?, updated_at=now() WHERE kinds.namespace = ? AND \
                kinds.user_id = ? AND kinds.is_active IS true",
        (to, group, from),
    )
    .await?;
    Ok(())
}

fn retarget(plan: &mut Value, id: i64, name: &str, namespace: &str, from: i64, to: i64) -> bool {
    let reference = &plan["spec"]["codeWikiRef"];
    if reference["id"] != id
        || reference["name"] != name
        || reference["namespace"] != namespace
        || reference["userId"] != from
    {
        return false;
    }
    if !plan["metadata"].is_object() {
        plan["metadata"] = json!({});
    }
    plan["metadata"]["namespace"] = namespace.into();
    plan["spec"]["codeWikiRef"] = json!({"id":id,"name":name,"namespace":namespace,"userId":to});
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transfer_only_retargets_the_exact_wiki() {
        let mut plan = json!({"spec":{"codeWikiRef":{"id":1,"name":"wiki","namespace":"a/b","userId":5}},"metadata":{"name":"nightly"}});
        assert!(!retarget(&mut plan, 1, "wiki", "a", 5, 9));
        assert!(!retarget(&mut plan, 1, "wiki", "a/b", 7, 9));
        assert!(retarget(&mut plan, 1, "wiki", "a/b", 5, 9));
        assert_eq!(plan["spec"]["codeWikiRef"]["userId"], 9);
        assert_eq!(
            plan["metadata"],
            json!({"name":"nightly","namespace":"a/b"})
        );
    }
    #[test]
    fn member_routes_registered_once() {
        for (path, mask) in [
            ("/api/groups/:group_name/members/:user_id", 1),
            ("/api/groups/:group_name/entity-members", 2),
        ] {
            assert_eq!(
                brz_http_server::__private::inventory::iter::<
                    crate::__http_registry_http_apis::Entry,
                >
                    .into_iter()
                    .flat_map(|entry| (entry.0.routes)())
                    .filter(|route| route.path == path && route.methods & mask != 0)
                    .count(),
                1
            );
        }
    }
}
