//! Scheduler-supplied history bounds and detached-session read policy.
//! The scope covers all bots compiled for the same subscription dispatch.
use std::future::Future;

/// Detached dispatch can request an explicit zero or defer to the stored
/// subscription. Both variants still use the detached catalog and SQL reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HistoryLimit {
    FromSubscription,
    Explicit(i64),
}

impl HistoryLimit {
    pub fn requested(self) -> Option<i64> {
        match self {
            Self::FromSubscription => None,
            Self::Explicit(limit) => Some(limit),
        }
    }
}

pub async fn scope<T>(
    limit: HistoryLimit,
    mysql: MysqlService,
    user: i64,
    role: String,
    compile: impl Future<Output = T>,
) -> T {
    catalog_scope(Some(limit), None, mysql, user, role, compile).await
}

/// Device skills share a lazy catalog for one builder invocation. The later
/// connector guidance phase uses a fresh catalog and its own history checks.
pub fn device_skill_scope<T>(
    mysql: MysqlService,
    user: i64,
    role: String,
    compile: impl Future<Output = T>,
) -> impl Future<Output = T> {
    catalog_scope(None, None, mysql, user, role, compile)
}

/// Keep the loaded principal for one direct model build. A second build
/// (e.g. selecting the default image model) gets its own connector catalog.
pub fn generation_scope<T>(
    mysql: MysqlService,
    user: i64,
    name: String,
    role: String,
    compile: impl Future<Output = T>,
) -> impl Future<Output = T> {
    catalog_scope(None, Some(name), mysql, user, role, compile)
}

pub(crate) fn session_name(user: i64) -> Option<String> {
    CATALOG
        .try_with(|c| c.name.clone().filter(|_| c.user == user))
        .ok()
        .flatten()
}

fn catalog_scope<T>(
    limit: Option<HistoryLimit>,
    name: Option<String>,
    mysql: MysqlService,
    user: i64,
    role: String,
    compile: impl Future<Output = T>,
) -> impl Future<Output = T> {
    let catalog = std::sync::Arc::new(Catalog {
        limit,
        name,
        user,
        role,
        mysql,
        apps: tokio::sync::OnceCell::new(),
    });
    CATALOG.scope(catalog, compile)
}

pub fn history_limit() -> Option<HistoryLimit> {
    CATALOG.try_with(|catalog| catalog.limit).ok().flatten()
}

use brz_mysql::{MysqlResult, MysqlService};
use wegent_connector_apps::ExecutionApps;
struct Catalog {
    limit: Option<HistoryLimit>,
    name: Option<String>,
    user: i64,
    role: String,
    mysql: MysqlService,
    apps: tokio::sync::OnceCell<ExecutionApps>,
}
tokio::task_local! { static CATALOG: std::sync::Arc<Catalog>; }

impl Catalog {
    async fn load(&self) -> MysqlResult<&ExecutionApps> {
        self.apps
            .get_or_try_init(|| {
                wegent_connector_apps::subscription_apps(&self.mysql, self.user, &self.role)
            })
            .await
    }
}

pub async fn connector_apps(user: i64) -> MysqlResult<Option<ExecutionApps>> {
    let Ok(ctx) = CATALOG.try_with(std::sync::Arc::clone) else {
        return Ok(None);
    };
    if ctx.user != user {
        return Ok(None);
    }
    Ok(Some(ctx.load().await?.clone()))
}

pub(crate) async fn authorize_skill(
    data: &mut serde_json::Value,
    provider: &str,
    slug: &str,
) -> MysqlResult<()> {
    let Ok(ctx) = CATALOG.try_with(std::sync::Arc::clone) else {
        return Ok(());
    };
    let ExecutionApps::Visible(apps) = ctx.load().await? else {
        return Ok(());
    };
    let app = apps
        .iter()
        .find(|a| a.config.slug == slug)
        .or_else(|| apps.iter().find(|a| a.provider_slug == Some(slug)));
    let resolved = app.map_or(slug, |a| a.config.slug.as_str());
    let connected = app.is_some_and(|a| a.available);
    let history = provider == "dingtalk"
        && wegent_connector_apps::has_connector_history(&ctx.mysql, ctx.user, resolved).await?;
    data["connector_slug"] = serde_json::json!(resolved);
    data["connector_available"] = connected.into();
    if (connected || history)
        && let Some(obj) = data.as_object_mut()
    {
        obj.shift_remove("mcpServers");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};

    #[tokio::test]
    async fn generation_principal_is_scoped_to_the_loaded_user_and_build() {
        let fixture = MysqlRows::start_results(|_| panic!("unexpected user reload")).await;
        generation_scope(
            fixture.mysql.clone(),
            7,
            "caller".into(),
            "user".into(),
            async {
                assert_eq!(session_name(7).as_deref(), Some("caller"));
                assert_eq!(session_name(8), None);
                assert_eq!(history_limit(), None);
            },
        )
        .await;
        assert_eq!(session_name(7), None);
        assert!(fixture.queries().is_empty());
    }

    #[tokio::test]
    async fn device_skills_cache_the_catalog_but_check_history_for_each_provider_skill() {
        let fixture = MysqlRows::start_results(|sql| {
            let catalog = sql.contains("'ConnectorApp'");
            let row = vec![
                ("kinds_id", Cell::I64(11)),
                ("kinds_user_id", Cell::I64(if catalog { 0 } else { 7 })),
                (
                    "kinds_kind",
                    Cell::Text(
                        if catalog {
                            "ConnectorApp"
                        } else {
                            "ConnectorConnection"
                        }
                        .into(),
                    ),
                ),
                ("kinds_name", Cell::Text("dingtalk_docs".into())),
                ("kinds_namespace", Cell::Text("system".into())),
                (
                    "kinds_json",
                    Cell::Text(r#"{"spec":{"authType":"oauth2"}}"#.into()),
                ),
                ("kinds_is_active", Cell::I8(1)),
                ("kinds_created_at", Cell::DateTime),
                ("kinds_updated_at", Cell::DateTime),
            ];
            (row.clone(), if catalog { vec![row] } else { vec![] })
        })
        .await;
        device_skill_scope(fixture.mysql.clone(), 7, "user".into(), async {
            assert_eq!(history_limit(), None);
            assert!(fixture.queries().is_empty());
            for slug in ["dingtalk_docs", "dingtalk_sheet"] {
                let mut skill = serde_json::json!({});
                authorize_skill(&mut skill, "dingtalk", slug).await.unwrap();
                assert_eq!(skill["connector_available"], false);
            }
        })
        .await;
        assert!(connector_apps(7).await.unwrap().is_none());
        let reads = fixture.queries();
        assert_eq!(reads.len(), 4);
        assert!(reads[0].contains("'ConnectorApp'"));
        assert!(reads[1].contains(" IN ("));
        assert!(reads[2].contains("'dingtalk_docs'"));
        assert!(reads[3].contains("'dingtalk_sheet'"));
    }
}
