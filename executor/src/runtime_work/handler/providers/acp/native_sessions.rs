// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::util::runtime_task_id;
use std::collections::VecDeque;
use tokio::sync::watch;
use tokio::time::Instant;
use wegent_acp_harness::{AcpError, CatalogPage, SessionCatalog, SessionCommand};

fn unavailable() -> AppIpcError {
    AppIpcError::new("acp_session_unavailable", "Native session unavailable")
}

pub(super) fn personal_session(task: &RuntimeTaskLink) -> bool {
    let handle = &task.runtime_handle;
    task.runtime == "acp"
        && !task.ephemeral
        && task.status != "archived"
        && handle[acp_turns::CLOUD_MODEL_KEY].is_null()
        && handle[acp_turns::PROTECTED_SESSION_KEY].is_null()
        && handle["personalPipeline"].is_null()
        && !super::super::stand_in_task_permissions::task_permission_state(task).1
        && turns::personal_runtime_handle_scope(handle)
}

#[derive(PartialEq, serde::Serialize)]
struct Target {
    instance: String,
    revision: String,
    cwd: String,
    roots: Vec<String>,
    session: String,
    generation: Option<String>,
}

impl Target {
    fn from_task(task: &RuntimeTaskLink) -> Option<Self> {
        let handle = &task.runtime_handle;
        if !personal_session(task) {
            return None;
        }
        Some(Self {
            instance: string_field(handle, "providerInstanceId")?,
            revision: string_field(handle, "providerRevision")?,
            cwd: task.workspace_path.clone(),
            roots: task.runtime_workspace_roots.clone(),
            session: string_field(&handle["executorSession"], "sessionId")?,
            generation: string_field(&handle["executorSession"], "turnGeneration"),
        })
    }
}

fn protocol_error(error: AcpError) -> AppIpcError {
    AppIpcError::new("acp_session_failed", error.to_string())
}

const CACHE_BYTES: usize = 48 * 1024 * 1024;
const CACHE_COUNT: usize = 8;
const TTL: std::time::Duration = std::time::Duration::from_secs(120);

enum Continuation {
    Local(CatalogPage, usize),
    Remote(String),
}
struct Saved {
    cursor: String,
    binding: [u8; 32],
    revoke: watch::Receiver<bool>,
    expires: Instant,
    next: Continuation,
}
impl Saved {
    fn bytes(&self) -> usize {
        512 + match &self.next {
            Continuation::Local(page, _) => page.bytes(),
            Continuation::Remote(token) => token.len(),
        }
    }
}

#[derive(Default)]
pub(super) struct CatalogCache(std::sync::Arc<std::sync::Mutex<CacheState>>);

#[derive(Default)]
struct CacheState {
    scheduled: bool,
    entries: VecDeque<Saved>,
}

impl CatalogCache {
    fn take(&self, cursor: &str, binding: &[u8; 32]) -> Result<Continuation, AppIpcError> {
        let mut cache = self.0.lock().map_err(|_| unavailable())?;
        let cache = &mut cache.entries;
        let index = cache
            .iter()
            .position(|item| {
                item.cursor == cursor
                    && &item.binding == binding
                    && item.expires > Instant::now()
                    && !*item.revoke.borrow()
            })
            .ok_or_else(unavailable)?;
        Ok(cache.remove(index).ok_or_else(unavailable)?.next)
    }

    fn save(
        &self,
        binding: [u8; 32],
        revoke: watch::Receiver<bool>,
        next: Continuation,
    ) -> Result<String, AppIpcError> {
        let cursor = uuid::Uuid::new_v4().to_string();
        let now = Instant::now();
        let entry = Saved {
            cursor: cursor.clone(),
            binding,
            revoke,
            next,
            expires: now + TTL,
        };
        let mut cache = self.0.lock().map_err(|_| unavailable())?;
        if !cache.scheduled {
            cache.scheduled = true;
            let weak = std::sync::Arc::downgrade(&self.0);
            tokio::spawn(async move {
                let mut deadline = now + TTL;
                loop {
                    tokio::time::sleep_until(deadline).await;
                    let Some(cache) = weak.upgrade() else { return };
                    let Ok(mut state) = cache.lock() else { return };
                    let now = Instant::now();
                    state
                        .entries
                        .retain(|item| item.expires > now && !*item.revoke.borrow());
                    let Some(next) = state.entries.front() else {
                        state.scheduled = false;
                        return;
                    };
                    deadline = next.expires;
                }
            });
        }
        let cache = &mut cache.entries;
        cache.retain(|item| item.expires > now && !*item.revoke.borrow());
        let mut bytes = cache.iter().map(Saved::bytes).sum::<usize>() + entry.bytes();
        while cache.len() >= CACHE_COUNT || bytes > CACHE_BYTES {
            bytes -= cache.pop_front().ok_or_else(unavailable)?.bytes();
        }
        cache.push_back(entry);
        Ok(cursor)
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn acp_session_scope(&self, task: &str) -> Result<Option<String>, AppIpcError> {
        self.require_device_task_address(task, None)?;
        let enrollment = self
            .store
            .sync_enrollment(task)
            .map_err(|_| unavailable())?;
        let scope = self.portable_scope.lock().map_err(|_| unavailable())?;
        if enrollment
            .as_ref()
            .is_some_and(|account| scope.as_ref().map(|(id, _)| id) != Some(account))
        {
            return Err(unavailable());
        }
        Ok(scope.as_ref().map(|(_, generation)| generation.clone()))
    }

    fn native_target(&self, task: &str) -> Result<Target, AppIpcError> {
        self.store
            .read_retained_task(task, Target::from_task)
            .flatten()
            .ok_or_else(unavailable)
    }

    pub(super) async fn acp_native_sessions(&self, payload: Value) -> Result<Value, AppIpcError> {
        let task = runtime_task_id(&payload).ok_or_else(unavailable)?;
        if payload["deviceId"] != self.device_id {
            return Err(unavailable());
        }
        let scope = self.acp_session_scope(&task)?;
        let target = self.native_target(&task)?;
        if payload["expectedSession"]
            .as_str()
            .is_some_and(|expected| expected != target.session)
        {
            return Err(unavailable());
        }
        let lease = self
            .live_acp_sessions
            .acquire(&target.instance, &target.revision);
        tokio::select! {
            biased;
            _ = lease.revoked() => Err(unavailable()),
            result = self.run_native_session(&task, &target, scope, lease.revocation(), &payload) => result,
        }
    }

    async fn run_native_session(
        &self,
        task: &str,
        target: &Target,
        scope: Option<String>,
        revoke: watch::Receiver<bool>,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let current = || {
            if self.acp_session_scope(task)? != scope || self.native_target(task)? != *target {
                return Err(unavailable());
            }
            Ok(())
        };
        let (provider, version) =
            self.resolve_acp_provider_with_generation(&target.instance, None)?;
        if provider.revision() != target.revision {
            return Err(unavailable());
        }
        let listing = payload["action"] == "list";
        let mut reply = if listing {
            use sha2::{Digest, Sha256};
            let account = self
                .portable_scope
                .lock()
                .map_err(|_| unavailable())?
                .clone();
            let binding = Sha256::digest(
                serde_json::to_vec(&(task, target, account, &version))
                    .map_err(|_| unavailable())?,
            )
            .into();
            self.native_page(
                target,
                provider,
                binding,
                revoke,
                payload["cursor"].as_str(),
            )
            .await?
        } else {
            let mut client = connect(&provider, target).await?;
            current()?;
            self.native_operation(task, target, &scope, &mut client, payload)
                .await?
        };
        if payload["action"] != "delete" {
            current()?;
        } else if self.acp_session_scope(task)? != scope {
            return Err(unavailable());
        }
        reply["sessionId"] = json!(target.session);
        reply["generation"] = json!(target.generation);
        if reply["session"].is_null() {
            reply["session"] = self
                .store
                .read_retained_task(task, |t| {
                    t.runtime_handle["executorSession"]["sessionInfo"].clone()
                })
                .unwrap_or_default();
        }
        Ok(reply)
    }

    async fn native_page(
        &self,
        target: &Target,
        provider: acp_providers::AcpProvider,
        binding: [u8; 32],
        revoke: watch::Receiver<bool>,
        cursor: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let cache = &self.live_acp_sessions.catalog;
        let next = cursor.map(|c| cache.take(c, &binding)).transpose()?;
        let (page, offset) = match next {
            Some(Continuation::Local(page, offset)) => (page, offset),
            remote => {
                let token = if let Some(Continuation::Remote(token)) = remote {
                    Some(token)
                } else {
                    None
                };
                let mut client = connect(&provider, target).await?;
                (
                    client
                        .list(&target.session, token.as_deref())
                        .await
                        .map_err(protocol_error)?,
                    0,
                )
            }
        };
        let (mut reply, end) = page.slice(offset);
        let offset = self
            .filter_native_page(target, &mut reply, &page, offset)?
            .or(end);
        let next = if let Some(offset) = offset {
            Some(Continuation::Local(page, offset))
        } else {
            page.next.map(Continuation::Remote)
        };
        if let Some(next) = next {
            reply["nextCursor"] = json!(cache.save(binding, revoke, next)?);
        }
        Ok(reply)
    }

    async fn native_operation(
        &self,
        task: &str,
        target: &Target,
        scope: &Option<String>,
        client: &mut SessionCatalog,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let gate = self.task_send_gate(task);
        let writing = matches!(payload["action"].as_str(), Some("rename" | "delete"));
        let _guard = if writing {
            let guard = gate.lock().await;
            if self.is_active_local_task(task)
                || payload["expectedSession"] != target.session
                || payload["generation"].as_str() != target.generation.as_deref()
            {
                return Err(unavailable());
            }
            Some(guard)
        } else {
            None
        };
        if &self.acp_session_scope(task)? != scope || self.native_target(task)? != *target {
            return Err(unavailable());
        }
        let reply = execute(client, &target.session, payload).await?;
        if writing {
            self.commit_native_edit(task, target, payload["action"] == "delete", &reply)?;
        }
        Ok(reply)
    }

    fn filter_native_page(
        &self,
        target: &Target,
        reply: &mut Value,
        page: &CatalogPage,
        offset: usize,
    ) -> Result<Option<usize>, AppIpcError> {
        let Some(Value::Array(candidates)) =
            reply.as_object_mut().and_then(|r| r.remove("candidates"))
        else {
            return Ok(None);
        };
        let account = self
            .portable_scope
            .lock()
            .map_err(|_| unavailable())?
            .as_ref()
            .map(|(account, _)| account.clone());
        let ids: Vec<_> = candidates
            .iter()
            .filter_map(|item| item["sessionId"].as_str())
            .collect();
        let mut remaining = 64usize * 1024;
        let mut resume = None;
        let mut owners = self
            .store
            .native_catalog_owners(&ids, account.as_deref(), |pos, id, task| {
                if resume.is_some() {
                    return false;
                }
                if personal_session(task)
                    && task.local_task_id.len() <= 4096
                    && task.workspace_path == target.cwd
                    && task.runtime_workspace_roots == target.roots
                    && task.runtime_handle["providerInstanceId"] == target.instance
                    && task.runtime_handle["providerRevision"] == target.revision
                    && task.runtime_handle["executorSession"]["sessionId"] == id
                {
                    let index = offset + pos;
                    let Some(next) =
                        remaining.checked_sub(page.owned_row_bytes(index, &task.local_task_id))
                    else {
                        resume = Some(index);
                        return false;
                    };
                    remaining = next;
                    true
                } else {
                    false
                }
            })
            .map_err(|_| unavailable())?;
        reply["sessions"] = Value::Array(
            candidates
                .into_iter()
                .filter_map(|mut item| {
                    let task = owners.remove(item["sessionId"].as_str()?)?;
                    item["taskId"] = Value::String(task);
                    Some(item)
                })
                .collect(),
        );
        Ok(resume)
    }

    fn commit_native_edit(
        &self,
        task: &str,
        target: &Target,
        delete: bool,
        reply: &Value,
    ) -> Result<(), AppIpcError> {
        self.store
            .update_task_metadata_when(
                task,
                |t| Target::from_task(t).as_ref() == Some(target),
                |t| {
                    let session = &mut t.runtime_handle["executorSession"];
                    if delete {
                        *session = Value::Null;
                    } else {
                        session["sessionInfo"]["title"] = reply["session"]["title"].clone();
                    }
                },
            )
            .map_err(|_| unavailable())?
            .ok_or_else(unavailable)?;
        if delete {
            self.live_acp_sessions
                .discard_task(&target.instance, &target.revision, task);
        }
        Ok(())
    }
}

async fn connect(
    provider: &acp_providers::AcpProvider,
    target: &Target,
) -> Result<SessionCatalog, AppIpcError> {
    let mut launch = provider.launch(target.cwd.clone().into())?;
    launch
        .set_workspace_roots(&target.roots)
        .map_err(protocol_error)?;
    SessionCatalog::connect(&launch)
        .await
        .map_err(protocol_error)
}

async fn execute(
    client: &mut SessionCatalog,
    id: &str,
    payload: &Value,
) -> Result<Value, AppIpcError> {
    let command = match payload["action"].as_str() {
        Some("history") => SessionCommand::History,
        Some("options") => SessionCommand::Options,
        Some("delete") => SessionCommand::Delete,
        Some("rename") => SessionCommand::Rename(
            payload["title"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(unavailable)?,
        ),
        _ => return Err(unavailable()),
    };
    let mut transcript = Vec::<(bool, String)>::new();
    let mut budget = 2usize * 1024 * 1024;
    let mut truncated = false;
    let mut reply = client
        .execute(id, command, |event| {
            let user = match event["sessionUpdate"].as_str() {
                Some("user_message_chunk") => true,
                Some("agent_message_chunk") => false,
                _ => return,
            };
            if truncated {
                return;
            }
            let Some(text) = acp_turns::content_markdown(&event["content"]) else {
                return;
            };
            // Bound both bytes and renderer nodes, including adversarial alternating chunks.
            let new_message = transcript.last().is_none_or(|(role, _)| *role != user);
            let Some(remaining) =
                budget.checked_sub(text.len() + if new_message { 1024 } else { 0 })
            else {
                truncated = true;
                return;
            };
            budget = remaining;
            if let Some((_, item)) = transcript.last_mut().filter(|(role, _)| *role == user) {
                item.push_str(&text);
            } else {
                transcript.push((user, text.into_owned()));
            }
        })
        .await
        .map_err(protocol_error)?;
    if payload["action"] == "history" {
        reply["messages"] = json!(transcript);
        reply["truncated"] = json!(truncated);
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn catalog_filters_expired_revoked_and_foreign_continuations() {
        let cache = CatalogCache::default();
        let (revoked, lease) = watch::channel(false);
        let save = || {
            cache
                .save([1; 32], lease.clone(), Continuation::Remote("page".into()))
                .unwrap()
        };
        let token = save();
        assert!(cache.take(&token, &[2; 32]).is_err());
        assert!(
            matches!(cache.take(&token,&[1;32]),Ok(Continuation::Remote(next)) if next=="page")
        );
        assert!(cache.take(&token, &[1; 32]).is_err());
        let expired = save();
        tokio::time::advance(TTL).await;
        assert!(cache.take(&expired, &[1; 32]).is_err());
        let token = save();
        revoked.send_replace(true);
        assert!(cache.take(&token, &[1; 32]).is_err());
    }
}
