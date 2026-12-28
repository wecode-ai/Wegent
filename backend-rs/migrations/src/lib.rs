//! Native MySQL schema lifecycle using the existing Alembic revision identities.

#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use anyhow::{Context, Result, ensure};
use brz_mysql::{FromMysqlRow, MysqlResult, MysqlService, MysqlTransaction};

mod assets;
mod collaboration;
mod data_changes;
pub mod graph;
mod legacy;
mod plugin_publication;
mod rows;
mod runtime_profiles;
mod schema_changes;
mod smart_app_versions;

const SMART_APP_PENDING_INDEX: &str = "ab581e36f7c2";
const VERSION_TABLE: &str =
    "CREATE TABLE IF NOT EXISTS alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)";

#[derive(FromMysqlRow)]
struct Name {
    name: String,
}

/// Backfills need a longer callback budget than ordinary HTTP queries.
pub fn connect(url: &str) -> brz_mysql::MysqlResult<MysqlService> {
    let options = wegent_backend_persistence::connection::pool_options()
        .with_max_connections(1)
        .with_query_timeout(std::time::Duration::from_secs(3600));
    MysqlService::connect_lazy_with_options(url, options)
}

pub async fn current(mysql: &MysqlService) -> Result<BTreeSet<String>> {
    let table: Option<Name> = mysql.fetch_optional(
        "SELECT CAST(TABLE_NAME AS CHAR) AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='alembic_version'", ()
    ).await?;
    if table.is_none() {
        return Ok(BTreeSet::new());
    }
    let rows: Vec<Name> = mysql
        .fetch_all("SELECT version_num AS name FROM alembic_version", ())
        .await?;
    Ok(rows.into_iter().map(|r| r.name).collect())
}

async fn existing_tables(mysql: &MysqlService) -> Result<BTreeSet<String>> {
    let tables: Vec<Name> = mysql.fetch_all(
        "SELECT CAST(TABLE_NAME AS CHAR) AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()", ()
    ).await?;
    Ok(tables.into_iter().map(|row| row.name).collect())
}

pub async fn upgrade(mysql: &MysqlService) -> Result<()> {
    let graph = graph::Graph::load()?;
    let existing = existing_tables(mysql).await?;
    // Keep env.py's sentinel set: unrelated tables do not make a Wegent database.
    let sentinels = ["alembic_version", "users", "kinds", "tasks", "namespaces"];
    if !sentinels.iter().any(|name| existing.contains(*name)) {
        return initialize(mysql, &graph, &existing).await;
    }
    migrate(mysql, &graph, &graph.head, false).await?;
    // Older installs may already have stamped the shared head without the
    // distribution tables. Only create missing tables; never rebuild live ones.
    if !graph.extra_tables.is_empty() {
        let existing = existing_tables(mysql).await?;
        for table in &graph.extra_tables {
            if !existing.contains(&table.table) {
                for sql in &table.statements {
                    mysql.execute(sql, ()).await?;
                }
            }
        }
    }
    Ok(())
}

pub async fn downgrade(mysql: &MysqlService, target: &str) -> Result<()> {
    let graph = graph::Graph::load()?;
    migrate(mysql, &graph, target, true).await
}

#[derive(serde::Deserialize)]
pub struct Table {
    pub table: String,
    pub statements: Vec<String>,
}

#[derive(serde::Deserialize)]
struct Schema {
    revision: String,
    tables: Vec<Table>,
}

fn schema() -> Result<Schema> {
    Ok(serde_json::from_str(include_str!("../schema.json"))?)
}

async fn validate_precreated_tables(
    mysql: &MysqlService,
    graph: &graph::Graph,
    existing: &BTreeSet<String>,
) -> Result<()> {
    let guards = graph
        .revisions
        .iter()
        .filter_map(|revision| revision.upgrade.as_ref())
        .flatten()
        .filter_map(|step| step.when.as_ref());
    for guard in guards {
        let Some(table) = guard
            .precreated_table
            .as_ref()
            .filter(|name| existing.contains(*name))
        else {
            continue;
        };
        // A missing result means the definition differs. A create decision is
        // also invalid here because the table is already present.
        let count: Option<i64> = mysql.fetch_optional(&guard.query, ()).await?;
        ensure!(
            count.is_some_and(|n| (n != 0) != guard.nonzero),
            "precreated table {table} does not match the required schema"
        );
    }
    Ok(())
}

async fn initialize(
    mysql: &MysqlService,
    graph: &graph::Graph,
    existing: &BTreeSet<String>,
) -> Result<()> {
    let schema = schema()?;
    ensure!(
        schema.revision == graph.head,
        "latest schema must be updated together with migration head"
    );
    let tables = schema.tables.iter().chain(&graph.extra_tables);
    let mut seen = BTreeSet::new();
    for table in tables.clone() {
        ensure!(
            seen.insert(&table.table),
            "duplicate schema table {}",
            table.table
        );
    }
    let acp_shell = graph.get("7ef1392c6bd0")?;
    let pending_index = graph.get(SMART_APP_PENDING_INDEX)?;
    // Validate before any implicit DDL commit so a corrected schema can retry.
    validate_precreated_tables(mysql, graph, existing).await?;
    tracing::info!(head = graph.head, "initializing fresh MySQL schema");
    // DDL can implicitly commit. Never stamp until every table/index succeeded.
    mysql
        .with_transaction(async |tx| {
            smart_app_versions::validate_precreated(tx, existing).await?;
            // A precreated table skips all bootstrap statements, including its indexes.
            if existing.contains("smart_app_submissions") {
                legacy::execute(tx, pending_index, false).await?;
            }
            for table in tables {
                if existing.contains(&table.table) {
                    continue;
                }
                for statement in &table.statements {
                    tx.execute(statement, ()).await?;
                }
            }
            legacy::execute(tx, acp_shell, false).await?;
            tx.execute(VERSION_TABLE, ()).await?;
            tx.execute(
                "INSERT INTO alembic_version (version_num) VALUES (?)",
                (graph.head.as_str(),),
            )
            .await?;
            Ok(())
        })
        .await
        .context("fresh MySQL schema initialization failed; version was not stamped")
}

async fn migrate(
    mysql: &MysqlService,
    graph: &graph::Graph,
    target: &str,
    down: bool,
) -> Result<()> {
    let heads = current(mysql).await?;
    let plan = if down && target == "-1" {
        ensure!(
            heads.len() == 1,
            "downgrade -1 requires one current revision"
        );
        vec![graph.get(heads.first().unwrap())?]
    } else if down {
        graph.downgrade(&heads, target)?
    } else {
        graph.upgrade(&heads, target)?
    };
    // Validate the entire plan before applying any changes.
    for revision in &plan {
        legacy::validate(revision, down)?;
    }
    let mut applied = graph.ancestors(&heads)?;
    for revision in plan {
        tracing::info!(
            revision = revision.revision,
            source = revision.source,
            down,
            "running MySQL migration"
        );
        let mut next = applied.clone();
        if down {
            next.remove(&revision.revision);
        } else {
            next.insert(revision.revision.clone());
        }
        let frontier = graph.frontier(&next)?;
        mysql
            .with_transaction(async |tx| {
                if !down && revision.revision == SMART_APP_PENDING_INDEX {
                    smart_app_versions::validate(tx).await?;
                }
                if down {
                    for sql in &revision.before_downgrade {
                        tx.execute(sql, ()).await?;
                    }
                }
                legacy::execute(tx, revision, down).await?;
                if !down {
                    for sql in &revision.after_upgrade {
                        tx.execute(sql, ()).await?;
                    }
                }
                tx.execute(VERSION_TABLE, ()).await?;
                write_heads(tx, &heads_for(&applied, graph), &frontier).await?;
                Ok(())
            })
            .await
            .with_context(|| {
                format!(
                    "MySQL migration {} failed; inspect partial DDL before retrying",
                    revision.revision
                )
            })?;
        applied = next;
    }
    Ok(())
}

fn heads_for(applied: &BTreeSet<String>, graph: &graph::Graph) -> BTreeSet<String> {
    graph.frontier(applied).expect("validated revision graph")
}

async fn write_heads(
    tx: &mut impl MysqlTransaction,
    old: &BTreeSet<String>,
    new: &BTreeSet<String>,
) -> MysqlResult<()> {
    for id in old.difference(new) {
        tx.execute(
            "DELETE FROM alembic_version WHERE version_num=?",
            (id.as_str(),),
        )
        .await?;
    }
    for id in new.difference(old) {
        tx.execute(
            "INSERT INTO alembic_version (version_num) VALUES (?)",
            (id.as_str(),),
        )
        .await?;
    }
    Ok(())
}

pub async fn status(mysql: &MysqlService) -> Result<()> {
    let graph = graph::Graph::load()?;
    let heads = current(mysql).await?;
    graph.ancestors(&heads)?;
    tracing::info!(current = ?heads, latest = graph.head, "MySQL migration status");
    Ok(())
}

pub async fn check(mysql: &MysqlService) -> Result<()> {
    let graph = graph::Graph::load()?;
    let heads = production_current(mysql).await?;
    ensure!(
        heads == BTreeSet::from([graph.head.clone()]),
        "database migration pending: current={heads:?}, latest={}",
        graph.head
    );
    Ok(())
}

async fn production_current(mysql: &MysqlService) -> MysqlResult<BTreeSet<String>> {
    let schema: String = mysql.fetch_one("SELECT DATABASE()", ()).await?;
    let describe = format!(
        "DESCRIBE {}.`alembic_version`",
        schema_changes::ident(&schema)
    );
    // SQLAlchemy's MySQL dialect uses DESCRIBE because information_schema
    // does not consistently expose temporary tables.
    match mysql
        .fetch_optional::<_, _, brz_mysql::MysqlRow>(describe, ())
        .await
    {
        Ok(Some(_)) => {}
        Ok(None) => return Ok(BTreeSet::new()),
        Err(error) if matches!(error.database_code(), Some(1049 | 1051 | 1146)) => {
            return Ok(BTreeSet::new());
        }
        Err(error) => return Err(error),
    }
    let rows: Vec<String> = mysql
        .fetch_all(
            "SELECT alembic_version.version_num FROM alembic_version",
            (),
        )
        .await?;
    Ok(rows.into_iter().collect())
}

#[cfg(feature = "test-support")]
#[doc(hidden)]
pub mod test_support {
    pub use super::data_changes::project_permissions;
    pub use super::legacy::execute as execute_revision;
    pub use super::rows::{insert, query, uuid};
    pub use super::schema_changes::{bigint_ids, members};

    pub const VERSION_TABLE: &str = super::VERSION_TABLE;

    pub fn expected_tables() -> anyhow::Result<std::collections::BTreeSet<String>> {
        let mut tables = std::collections::BTreeSet::from(["alembic_version".to_owned()]);
        tables.extend(super::schema()?.tables.into_iter().map(|table| table.table));
        Ok(tables)
    }

    pub async fn migrate(
        mysql: &brz_mysql::MysqlService,
        graph: &super::graph::Graph,
        target: &str,
        down: bool,
    ) -> anyhow::Result<()> {
        super::migrate(mysql, graph, target, down).await
    }
}
