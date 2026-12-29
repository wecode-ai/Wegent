// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Share only concurrent discovery for the same caller, application and credentials.
use super::{
    mcp::{self, McpError, UpstreamTool},
    service::ConnectorApp,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, Weak};
use tokio::sync::OnceCell;

type Key = [u8; 32];
type ResultSet = Result<Arc<[UpstreamTool]>, McpError>;
static PENDING: LazyLock<Mutex<HashMap<Key, Weak<Discovery>>>> = LazyLock::new(Default::default);

struct Discovery {
    key: Key,
    tools: OnceCell<ResultSet>,
    saved: OnceCell<()>,
}

impl Discovery {
    fn join(key: Key) -> Arc<Self> {
        let mut pending = PENDING.lock().unwrap();
        if let Some(active) = pending.get(&key).and_then(Weak::upgrade) {
            return active;
        }
        let active = Arc::new(Self {
            key,
            tools: OnceCell::new(),
            saved: OnceCell::new(),
        });
        pending.insert(key, Arc::downgrade(&active));
        active
    }
}

impl Drop for Discovery {
    fn drop(&mut self) {
        let mut pending = PENDING.lock().unwrap();
        if pending
            .get(&self.key)
            .is_some_and(|entry| entry.strong_count() == 0)
        {
            pending.remove(&self.key);
        }
    }
}

fn discovery_key(user_id: i64, app: &ConnectorApp, headers: &[(String, String)]) -> Key {
    let mut digest = Sha256::new();
    digest.update(user_id.to_be_bytes());
    digest.update(app.id.to_be_bytes());
    digest.update(app.updated_at.and_utc().timestamp_micros().to_be_bytes());
    for value in [&app.slug, &app.transport, &app.mcp_url, &app.oauth_epoch]
        .into_iter()
        .chain(headers.iter().flat_map(|(key, value)| [key, value]))
    {
        digest.update(value.len().to_be_bytes());
        digest.update(value.as_bytes());
    }
    digest.finalize().into()
}

pub(crate) async fn discover<M: brz_mysql::Mysql>(
    mysql: &M,
    grant: Option<&super::service::Grant>,
    access: Option<&str>,
    user_id: i64,
    app: &ConnectorApp,
    headers: &[(String, String)],
) -> ResultSet {
    let row = grant.map(|g| &g.row);
    let discovery = Discovery::join(discovery_key(user_id, app, headers));
    let result = discovery
        .tools
        .get_or_init(|| async {
            use super::coordination::{self, Turn};
            let lease = if let (Some(previous), Some(access)) = (grant, access) {
                match coordination::turn(&discovery.key).await? {
                    Turn::Leader(lease) => Some(lease),
                    Turn::Follower => {
                        let _ = discovery.saved.set(());
                        return coordination::published(
                            mysql,
                            app,
                            user_id,
                            access,
                            &previous.connection,
                        )
                        .await
                        .map(Arc::from);
                    }
                    Turn::Local => None,
                }
            } else {
                None
            };
            let result: ResultSet = super::admission::run(
                app,
                user_id,
                true,
                mcp::list_tools_for_transport(&app.transport, &app.mcp_url, headers),
            )
            .await
            .map(Arc::from);
            if let (Some(lease), Some(row), Some(access)) = (lease, row, access) {
                match &result {
                    Ok(tools) => save(mysql, app, row, access, tools).await,
                    Err(error) => {
                        super::refresh::record_directory_error(
                            mysql,
                            Some(row),
                            Some(access),
                            error,
                        )
                        .await
                    }
                }
                let _ = discovery.saved.set(());
                lease.release().await;
            }
            result
        })
        .await;
    if let (Some(row), Some(access)) = (row, access) {
        discovery
            .saved
            .get_or_init(|| async {
                match result {
                    Ok(tools) => save(mysql, app, row, access, tools).await,
                    Err(error) => {
                        super::refresh::record_directory_error(
                            mysql,
                            Some(row),
                            Some(access),
                            error,
                        )
                        .await
                    }
                }
            })
            .await;
    }
    result.clone()
}

pub(crate) async fn save<M: brz_mysql::Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    row: &super::db::KindRow,
    access: &str,
    tools: &[UpstreamTool],
) {
    let summaries = super::refresh_endpoint::tool_summaries(app, tools);

    let at = chrono::Utc::now().to_rfc3339();
    if let Err(error) = super::refresh::write_discovery_state(
        mysql,
        row,
        access,
        &super::refresh::DiscoveryState {
            discovered_at: Some(&at),
            tool_summaries: Some(&summaries),
            last_error: None,
            expired: false,
        },
    )
    .await
    {
        tracing::warn!(connector=%app.slug, error_kind=error.kind(), "connector directory publication failed");
    }
}

pub(crate) async fn parallel<'a, T, F: Future<Output = T>>(
    apps: &[&'a ConnectorApp],
    f: impl Fn(&'a ConnectorApp) -> F,
) -> Vec<T> {
    use futures_util::{StreamExt, stream::FuturesUnordered};
    let mut pending = FuturesUnordered::new();
    let mut output: Vec<Option<T>> = std::iter::repeat_with(|| None).take(apps.len()).collect();
    let mut iter = apps.iter().enumerate();
    loop {
        while pending.len() < 4 {
            let Some((index, app)) = iter.next() else {
                break;
            };
            let work = f(app);
            pending.push(async move { (index, work.await) });
        }
        let Some((index, value)) = pending.next().await else {
            break;
        };
        output[index] = Some(value);
    }
    output.into_iter().map(Option::unwrap).collect()
}
