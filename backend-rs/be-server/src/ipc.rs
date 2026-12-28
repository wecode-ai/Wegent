// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Private HTTP routes for co-located processes. Never merge this registry
//! into Application: access is granted by the private socket directory.
use crate::task_store::TaskStore;
use crate::{AppState, BoxError};
use brz_http_server::{ApiError, ApiResult, StatusCode};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs, io,
    os::unix::fs::{FileTypeExt, PermissionsExt},
    path::PathBuf,
    time::Duration,
};
use tokio::net::UnixListener;

mod attachments;
mod auth;
mod group_roles;
mod launch;
mod mcp;
mod model_lookup;
mod models;
mod subscriptions;
mod tasks;
mod teams;
mod wiki_launch;

struct SocketFile(PathBuf, fs::File);
impl SocketFile {
    fn listen(path: PathBuf) -> io::Result<(Self, UnixListener)> {
        if !path.is_absolute() || path.extension().is_none_or(|ext| ext != "sock") {
            return Err(io::Error::other("expected absolute IPC .sock path"));
        }
        let dir = fs::File::open(path.parent().unwrap())?;
        if !dir.metadata()?.is_dir() || dir.metadata()?.permissions().mode() & 0o077 != 0 {
            return Err(io::Error::other("IPC requires a private directory (0700)"));
        }
        dir.try_lock().map_err(io::Error::other)?;
        if let Ok(meta) = path.symlink_metadata() {
            if !meta.file_type().is_socket() {
                return Err(io::Error::other("IPC path is not a socket"));
            }
            match std::os::unix::net::UnixStream::connect(&path) {
                Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => fs::remove_file(&path)?,
                _ => return Err(io::Error::other("IPC socket in use")),
            }
        }
        let listener = UnixListener::bind(&path)?;
        let file = Self(path, dir);
        fs::set_permissions(&file.0, fs::Permissions::from_mode(0o600))?;
        Ok((file, listener))
    }
}
impl Drop for SocketFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        let _ = self.1.unlock();
    }
}

fn routes(state: &AppState) -> Result<brz_http_server::Router, brz_http_server::RegistryError> {
    brz_http_server::handlers!(
        kind_cache_redis = state.kind_cache_redis.clone(),
        task_mutations = state.completion_hooks().mutations.clone(),
        execution_requests = state.execution_requests().clone(),
        dispatch = state.dispatch_resources().clone(),
        mysql = state.mysql.clone(),
        redis = state.redis.clone(),
        resolvers = state.entity_resolvers.clone(),
        auth_config = state.auth.clone(),
        task_store = state.task_store.clone(),
        user_reader = state.user_reader.clone(),
        attachment_http = state.attachment_http.clone(),
        erp = state.erp.clone(); group = ipc
    )
}

pub(crate) fn bind(
    state: &AppState,
    mut stop: tokio::sync::watch::Receiver<bool>,
    grace: Duration,
) -> Result<impl Future<Output = io::Result<()>> + use<>, BoxError> {
    let socket = std::env::var_os("WEGENT_IPC_SOCKET")
        .filter(|v| !v.is_empty())
        .map(|path| SocketFile::listen(path.into()))
        .transpose()?;
    let routes = routes(state)?;
    let service = brz_http_server::hyper::HandlerService::new(
        routes,
        brz_http_server::ServerConfig {
            max_request_body_bytes: 16 * 1024 * 1024,
            // Long-running model generation has its own caller deadline.
            request_timeout: Duration::from_secs(600),
            ..Default::default()
        },
    )?;
    Ok(async move {
        let Some((_guard, listener)) = socket else {
            return Ok(());
        };
        brz_http_server::hyper::serve_unix(
            listener,
            move |_| service.clone(),
            async move {
                let _ = stop.wait_for(|s| *s).await;
            },
            brz_http_server::hyper::Config {
                shutdown_grace: grace,
                max_connections: 64,
                ..Default::default()
            },
        )
        .await
    })
}

#[derive(Deserialize)]
struct Batch {
    anchors: Vec<Anchor>,
}
#[derive(Deserialize)]
struct Anchor {
    subtask_id: i64,
    user_id: i64,
}
#[derive(Serialize)]
struct Pair {
    subtask_id: i64,
    task_id: i64,
    user_prompt: Option<String>,
    assistant_answer: Option<String>,
}

fn db_error(error: brz_mysql::MysqlError) -> ApiError {
    tracing::error!(%error,"conversation lookup failed");
    ApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        "conversation lookup failed",
    )
}

// Resolve an assistant anchor through its parent. For a direct user anchor
// preserve its exact row even when a task has duplicate message numbers.
fn statement(table: &str, count: usize) -> String {
    let marks = vec!["?"; count].join(",");
    format!("SELECT s.id AS anchor,s.user_id,u.id,u.task_id,u.prompt,
 CAST((SELECT CASE WHEN JSON_TYPE(JSON_EXTRACT(a.result,'$.value'))='STRING'
 THEN JSON_UNQUOTE(JSON_EXTRACT(a.result,'$.value')) END FROM {table} a
 WHERE a.task_id=u.task_id AND a.parent_id=u.message_id AND a.role='ASSISTANT'
 ORDER BY a.id LIMIT 1) AS CHAR CHARACTER SET utf8mb4) AS answer
 FROM {table} s JOIN {table} u ON u.id=IF(s.role='USER',s.id,
 (SELECT p.id FROM {table} p WHERE p.task_id=s.task_id AND p.message_id=s.parent_id AND p.role='USER' ORDER BY p.id LIMIT 1))
 WHERE s.id IN ({marks}) AND s.role IN ('USER','ASSISTANT')")
}

#[brz_http_server::post("/uds/tasks/conversation-pairs", group = ipc, access = public)]
async fn conversation_pairs(
    #[inject(mysql)] mysql: &brz_mysql::MysqlService,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: Batch,
) -> ApiResult<BTreeMap<i64, Pair>> {
    if input.anchors.len() > 100 {
        return Err(ApiError::bad_request("maximum 100 anchors"));
    }
    let mut owners = BTreeMap::new();
    for a in input.anchors {
        if a.subtask_id <= 0 {
            continue;
        }
        if owners
            .insert(a.subtask_id, a.user_id)
            .is_some_and(|user| user != a.user_id)
        {
            return Err(ApiError::bad_request("conflicting owners"));
        }
    }
    let ids = owners.keys().copied().collect::<Vec<_>>();
    let mut pairs = BTreeMap::new();
    if ids.is_empty() {
        return Ok(pairs);
    }
    for (table, batch) in task_store
        .conversation_tables(&ids)
        .await
        .map_err(db_error)?
    {
        type Row = (i64, i64, i64, i64, Option<String>, Option<String>);
        let rows: Vec<Row> = mysql
            .fetch_all(statement(&table, batch.len()), batch)
            .await
            .map_err(db_error)?;
        for (anchor, owner, subtask_id, task_id, user_prompt, assistant_answer) in rows {
            if owners.get(&anchor) == Some(&owner) {
                pairs.insert(
                    anchor,
                    Pair {
                        subtask_id,
                        task_id,
                        user_prompt,
                        assistant_answer,
                    },
                );
            }
        }
    }
    Ok(pairs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::DirBuilderExt;

    #[tokio::test]
    async fn private_socket_reclaims_stale_paths_and_rejects_duplicate_servers() {
        let dir = std::env::temp_dir().join(format!("qa-ipc-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let path = dir.join("api.sock");
        fs::write(&path, b"keep").unwrap();
        assert!(SocketFile::listen(path.clone()).is_err());
        fs::remove_file(&path).unwrap();
        drop(UnixListener::bind(&path).unwrap());
        let bound = SocketFile::listen(path.clone()).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(SocketFile::listen(path.clone()).is_err());
        drop(bound);
        assert!(!path.exists());
        fs::remove_dir(dir).unwrap();
    }

    #[tokio::test]
    async fn conversation_pairs_are_only_available_on_ipc() {
        use wegent_backend_test_support::mysql_rows::MysqlRows;
        let fixture = MysqlRows::start_results(|_| unreachable!()).await;
        let state = crate::app_test_support::app(fixture.mysql.clone());
        let public = crate::app_test_support::server_routes(state.clone()).unwrap();
        let private = routes(&state).unwrap();
        for route in [
            "/uds/attachments/content",
            "/uds/auth/session",
            "/uds/auth/task",
            "/uds/entities/matches",
            "/uds/groups/memberships",
            "/uds/groups/roles",
            "/uds/mcp/configured",
            "/uds/mcp/connectors",
            "/uds/models/config",
            "/uds/models/list",
            "/uds/models/lookup",
            "/uds/models/summary",
            "/uds/subscriptions/claim",
            "/uds/subscriptions/finish",
            "/uds/subscriptions/start",
            "/uds/tasks/assistants",
            "/uds/tasks/backfill-knowledge-ids",
            "/uds/tasks/cancel",
            "/uds/tasks/conversation-pairs",
            "/uds/tasks/default-knowledge",
            "/uds/tasks/dispatch",
            "/uds/tasks/execution-request",
            "/uds/tasks/knowledge-preflight",
            "/uds/tasks/knowledge-repair",
            "/uds/tasks/knowledge-session",
            "/uds/tasks/member",
            "/uds/tasks/parent",
            "/uds/tasks/reserve",
            "/uds/tasks/reserved-session",
            "/uds/tasks/snapshot",
            "/uds/tasks/states",
            "/uds/teams/resolve",
        ] {
            assert!(!public.matches("POST", route), "{route} exposed on TCP");
            assert!(private.matches("POST", route), "{route} missing from IPC");
        }
    }

    #[tokio::test]
    #[ignore = "requires an isolated MySQL fixture and private WEGENT_IPC_SOCKET"]
    async fn mysql_batch() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mysql = brz_mysql::MysqlService::connect(&std::env::var("QA_MYSQL_URL").unwrap())
            .await
            .unwrap();
        let state = crate::app_test_support::app(mysql);
        let (stop, rx) = tokio::sync::watch::channel(false);
        let server = tokio::spawn(bind(&state, rx, Duration::from_secs(2)).unwrap());
        let path = std::env::var("WEGENT_IPC_SOCKET").unwrap();
        let mut client = tokio::net::UnixStream::connect(&path).await.unwrap();
        let body = r#"{"anchors":[{"subtask_id":1,"user_id":5},{"subtask_id":2,"user_id":5},{"subtask_id":3,"user_id":6}]}"#;
        client.write_all(format!("POST /uds/tasks/conversation-pairs HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).await.unwrap();
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        let pairs: serde_json::Value =
            serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(pairs["1"], pairs["2"]);
        assert_eq!(pairs["1"]["assistant_answer"], "world");
        assert!(pairs.get("3").is_none());
        stop.send(true).unwrap();
        server.await.unwrap().unwrap();
        assert!(!std::path::Path::new(&path).exists());
    }
}
