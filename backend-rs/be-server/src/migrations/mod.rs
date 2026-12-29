//! MySQL schema integration and gateway database fixtures.
pub use wegent_database_migrations::{
    Table, check, connect, current, downgrade, graph, status, upgrade,
};

#[cfg(test)]
pub(crate) mod mysql_tests;

pub fn command_args() -> Vec<String> {
    let mut args = std::env::args().skip(1);
    let mut command = Vec::new();
    while let Some(arg) = args.next() {
        if arg == "--env-file" {
            args.next();
        } else if !arg.starts_with("--env-file=") {
            command.push(arg);
        }
    }
    command
}

pub async fn database_command(command: &[String]) -> Result<(), crate::BoxError> {
    use crate::{config::DatabaseConfig, migrations};
    if command.iter().map(String::as_str).eq(["db", "validate"]) {
        let graph = migrations::graph::Graph::load()?;
        println!(
            "{} migrations; latest revision {}",
            graph.revisions.len(),
            graph.head
        );
        return Ok(());
    }
    let config = DatabaseConfig::from_env()?;
    let mysql = migrations::connect(&config.mysql_url())?;
    match command.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["db", "status" | "current"] => {
            migrations::status(&mysql).await?;
            println!("current: {:?}; latest: {}",migrations::current(&mysql).await?,migrations::graph::Graph::load()?.head);
        }
        ["db", "upgrade"] => migrations::upgrade(&mysql).await?,
        ["db", "downgrade", target] => migrations::downgrade(&mysql, target).await?,
        ["db", "init"] => {
            crate::initialization::yaml(&mysql).await?;
            crate::initialization::plugins(&mysql).await?;
            crate::initialization::cloud_plugins(&mysql).await?;
        }
        _ => return Err("usage: wegent-backend-rs [--env-file PATH] [db status|upgrade|downgrade REVISION|init]".into()),
    }
    mysql.close().await;
    Ok(())
}
