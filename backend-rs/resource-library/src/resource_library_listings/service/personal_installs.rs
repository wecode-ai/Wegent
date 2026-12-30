// SPDX-License-Identifier: Apache-2.0

//! Personal installs are approved Team memberships and accessible default
//! SkillBindings. Unlike the group catalog, distinct memberships are retained.
use super::super::super::skill_bindings::accessible_bindings;
use super::*;

#[brz_http_server::get("/api/resource-library/users/me/installs")]
async fn list_personal_installs(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    query: Query<InstallQuery>,
) -> Result<InstallList, FastApiError> {
    let params = parse_filters(&query, Vec::new())?;
    Reader {
        mysql: &state.mysql,
        erp: ErpContext {
            erp: state.erp.as_ref(),
            redis: state.redis.as_ref(),
        },
        user_id: i64::from(user.id),
        user_name: &user.user_name,
    }
    .personal(&params)
    .await
    .map_err(internal_error)
}

impl<M: Mysql> Reader<'_, M> {
    async fn personal(&self, params: &Params) -> MysqlResult<InstallList> {
        let mut items = Vec::new();
        if matches!(params.resource_type, None | Some("agent")) {
            let members: Vec<ResourceMemberRow> = self.mysql.fetch_all(format!(
                "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \n\
                 WHERE resource_members.resource_type = 'Team' AND resource_members.entity_type = 'user' \
                 AND resource_members.entity_id = '{}' AND resource_members.status = 'approved'", self.user_id
            ), ()).await?;
            // SQLAlchemy renders the membership list verbatim, including
            // duplicate ids and its empty-IN predicate when there are none.
            let ids = members
                .iter()
                .map(|m| m.resource_members_resource_id.to_string())
                .collect::<Vec<_>>();
            let predicate = if ids.is_empty() {
                "IN (NULL) AND (1 != 1)".to_owned()
            } else {
                format!("IN ({})", ids.join(", "))
            };
            let sources: Vec<KindRow> = self
                .mysql
                .fetch_all(
                    format!(
                        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id {predicate} \
                 AND kinds.kind = 'Team' AND kinds.is_active = true"
                    ),
                    (),
                )
                .await?;
            let sources = super::source_index(&sources);
            for member in &members {
                if let Some(source) = sources.get(&member.resource_members_resource_id) {
                    items.push(
                        self.install("default", source, Origin::member(member))
                            .await?,
                    );
                }
            }
        }
        if matches!(params.resource_type, None | Some("skill")) {
            let bindings = accessible_bindings(self.mysql, &self.erp, self.user_id).await?;
            let pairs = bindings
                .iter()
                .filter_map(|(row, _)| {
                    let id =
                        scalar_to_int(row.payload()?.spec.skill_ref.as_ref()?.skill_id.as_ref()?)?;
                    (id != 0).then_some((row, id))
                })
                .collect::<Vec<_>>();
            let sources = self
                .sources(pairs.iter().map(|(_, id)| *id).collect(), false)
                .await?;
            let sources = super::source_index(&sources);
            for (binding, id) in pairs {
                if let Some(source) = sources.get(&id) {
                    items.push(
                        self.install(
                            &binding.kinds_namespace,
                            source,
                            Origin::kind(binding, "SkillBinding"),
                        )
                        .await?,
                    );
                }
            }
        }
        Ok(paginate(items, params))
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::kind;
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value};
    use wegent_directory::erp_provider::NoopErpProvider;

    fn reader(db: &MysqlRows) -> Reader<'_, brz_mysql::MysqlService> {
        Reader {
            mysql: &db.mysql,
            user_id: 7,
            user_name: "caller",
            erp: ErpContext {
                erp: &NoopErpProvider,
                redis: None,
            },
        }
    }

    #[test]
    fn personal_installs_do_not_require_group_names() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(
                    |(path, methods)| *path == "/api/resource-library/users/me/installs"
                        && methods & (1 << 1) != 0
                )
        );
        let defaults = parse_filters(&InstallQuery::default(), vec![]).unwrap();
        assert_eq!(
            (defaults.page, defaults.limit, defaults.resource_type),
            (1, 20, None)
        );
        let err = parse_filters(
            &InstallQuery {
                resource_type: Some("unsupported".into()),
                page: Some("0".into()),
                limit: Some("101".into()),
                ..Default::default()
            },
            vec![],
        )
        .unwrap_err();
        let errors: serde_json::Value = serde_json::from_str(&err.validation_detail()).unwrap();
        assert_eq!(errors.as_array().unwrap().len(), 3);
    }

    fn member(id: i64, source: i64) -> Row {
        vec![
            ("resource_members_id", Value::I64(id)),
            ("resource_members_resource_type", Value::Text("Team".into())),
            ("resource_members_resource_id", Value::I64(source)),
            ("resource_members_entity_type", Value::Text("user".into())),
            ("resource_members_entity_id", Value::Text("7".into())),
            (
                "resource_members_entity_display_name",
                Value::Text("caller".into()),
            ),
            ("resource_members_user_id", Value::I64(8)),
            ("resource_members_role", Value::Text("Viewer".into())),
            ("resource_members_status", Value::Text("approved".into())),
            ("resource_members_invited_by_user_id", Value::I64(0)),
            ("resource_members_share_link_id", Value::I64(0)),
            ("resource_members_reviewed_by_user_id", Value::I64(0)),
            ("resource_members_reviewed_at", Value::Null),
            ("resource_members_copied_resource_id", Value::I64(0)),
            ("resource_members_requested_at", Value::Null),
            ("resource_members_created_at", Value::DateTime),
            ("resource_members_updated_at", Value::DateTime),
        ]
    }

    #[tokio::test]
    async fn agents_follow_membership_order_before_sort_and_pagination() {
        let db = MysqlRows::start_results(|sql| {
            let rows = if sql.contains("FROM kinds") {
                vec![kind(9, "Team", "nine", "{}"), kind(2, "Team", "two", "{}")]
            } else if sql.contains("FROM users") {
                vec![vec![("users_user_name", Value::Text("publisher".into()))]]
            } else if sql.contains("FROM marketplace_resources") {
                vec![vec![("marketplace_resources_install_count", Value::I64(4))]]
            } else if sql.contains("entity_type = 'namespace'") {
                return (member(0, 0), vec![]);
            } else if sql.contains("LIMIT 1") {
                vec![vec![("resource_members_id", Value::I64(10))]]
            } else {
                vec![member(10, 2), member(30, 9), member(20, 2), member(40, 99)]
            };
            (rows[0].clone(), rows)
        })
        .await;
        let params = Params {
            groups: vec![],
            resource_type: Some("agent"),
            page: 2,
            limit: 1,
            keyword: None,
        };
        let result = reader(&db).personal(&params).await.unwrap();
        assert_eq!((result.total, result.items.len()), (3, 1));
        let item = &result.items[0];
        assert_eq!(
            (
                item.id,
                item.user_id,
                item.listing_id,
                item.installed_kind_id
            ),
            (20, 8, 2, 2)
        );
        assert_eq!(item.installed_reference.namespace, "default");
        assert_eq!(item.installed_reference.ownership, None);
        assert!(item.listing.is_installed);
        let queries = db.queries();
        assert!(queries[0].contains("entity_type = 'user' AND resource_members.entity_id = '7' AND resource_members.status = 'approved'"));
        assert!(queries[1].contains("kinds.id IN (2, 9, 2, 99) AND kinds.kind = 'Team'"));
        assert_eq!(queries.len(), 14);
        for (chunk, id) in queries[2..].as_chunks::<4>().0.iter().zip([2, 9, 2]) {
            assert!(chunk[0].contains("FROM users"));
            assert!(chunk[1].contains(&format!("marketplace_resources.kind_id = {id}")));
            assert!(chunk[2].contains("entity_type = 'user'"));
            assert!(chunk[3].contains("entity_type = 'namespace'"));
        }
    }

    #[tokio::test]
    async fn personal_skills_preserve_duplicate_bindings_and_filter_sources() {
        let db = MysqlRows::start_results(|sql| {
            let rows = if sql.contains("kinds.kind = 'SkillBinding'") {
                [2,2,3].into_iter().map(|id| {
                    let mut row=kind(id+10,"SkillBinding","binding",&serde_json::json!({"spec":{"targetType":"user","targetId":"user:7","skillRef":{"skillId":id}}}).to_string());
                    row[4].1=Value::Text("default".into());
                    row
                }).collect()
            } else if sql.contains("AS visibility") {
                [2,3].into_iter().map(|id|vec![("kinds_id",Value::I64(id)),("kinds_user_id",Value::I64(if id==2 {7} else {9})),("kinds_namespace",Value::Text("default".into())),("visibility",Value::Null),("publish_status",Value::Null)]).collect()
            } else if sql.contains("FROM kinds") {
                vec![kind(2,"Skill","allowed","{}")]
            } else if sql.contains("FROM users") {
                vec![vec![("users_user_name",Value::Text("publisher".into()))]]
            } else {
                vec![vec![("marketplace_resources_install_count",Value::I64(4))]]
            };
            (rows[0].clone(),rows)
        }).await;
        let params = Params {
            groups: vec![],
            resource_type: Some("skill"),
            page: 1,
            limit: 20,
            keyword: None,
        };
        let result = reader(&db).personal(&params).await.unwrap();
        assert_eq!(result.total, 2);
        for item in &result.items {
            assert_eq!(
                (
                    item.id,
                    item.installed_kind_id,
                    item.installed_reference.skill_id
                ),
                (12, 12, Some(2))
            );
            assert!(item.listing.is_installed);
        }
        let queries = db.queries();
        assert_eq!(
            queries
                .iter()
                .filter(|sql| sql.contains("kinds.id IN (2)"))
                .count(),
            1
        );
    }
}
