use super::*;
use crate::task_runtime::mcp::ContextAuthority;
use std::collections::BTreeSet;

#[derive(Default)]
pub(super) struct Registry {
    pub(super) entries: HashMap<String, RegisteredContext>,
    handles: HashMap<ContextAuthority, String>,
    deadlines: BTreeSet<(Instant, String)>,
}

impl Registry {
    pub(super) fn release(&mut self, handle: &str) {
        if let Some(entry) = self.entries.get_mut(handle) {
            entry.active_executions -= 1;
            if entry.active_executions == 0 {
                self.deadlines
                    .remove(&(entry.expires_at, handle.to_owned()));
                entry.expires_at = Instant::now() + control_context_idle_ttl();
                self.deadlines.insert((entry.expires_at, handle.to_owned()));
            }
        }
    }

    pub(super) fn expire(&mut self, now: Instant) {
        // Limit lock hold time even after a long idle interval. Lookups also check is_live.
        for _ in 0..8 {
            if self.deadlines.first().is_none_or(|(time, _)| *time > now) {
                break;
            }
            let (_, handle) = self.deadlines.pop_first().unwrap();
            let entry = &self.entries[&handle];
            if entry.active_executions != 0 {
                // The last execution reinstates the idle deadline on release.
                continue;
            }
            if let Some(key) = entry
                .context
                .reuse_authority(entry.lifetime == ContextLifetime::Conversation)
            {
                self.handles.remove(&key);
            }
            self.entries.remove(&handle);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ContextLifetime {
    Execution,
    Conversation,
}

#[cfg(test)]
pub(super) fn register_context(
    contexts: &mut Registry,
    context: SpaceMcpRequestContext,
    now: Instant,
) -> String {
    register_context_with_lifetime(contexts, context, now, ContextLifetime::Execution)
}

pub(super) fn register_context_with_lifetime(
    contexts: &mut Registry,
    context: SpaceMcpRequestContext,
    now: Instant,
    lifetime: ContextLifetime,
) -> String {
    let key = context.reuse_authority(lifetime == ContextLifetime::Conversation);
    let handle = match key {
        Some(key) => contexts
            .handles
            .entry(key)
            .or_insert_with(|| Uuid::new_v4().to_string())
            .clone(),
        None => Uuid::new_v4().to_string(),
    };
    let expires_at = now + CONTEXT_HANDLE_TTL;
    if let Some(entry) = contexts.entries.get_mut(&handle) {
        contexts
            .deadlines
            .remove(&(entry.expires_at, handle.clone()));
        entry.context = context;
        entry.expires_at = expires_at;
    } else {
        contexts.entries.insert(
            handle.clone(),
            RegisteredContext {
                context,
                expires_at,
                lifetime,
                active_executions: 0,
            },
        );
    }
    contexts.deadlines.insert((expires_at, handle.clone()));
    contexts.expire(now);
    handle
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{protocol::ExecutionRequest, workbench_control::ControlContext};

    fn request() -> ExecutionRequest {
        ExecutionRequest {
            backend_url: Some("https://backend.example".into()),
            auth_token: Some("principal-a".into()),
            runtime_auth_token: Some("runtime-a".into()),
            extra: serde_json::Map::from_iter([
                ("runtimeDeviceId".into(), json!("device-a")),
                ("runtimeLocalTaskId".into(), json!("task-a")),
            ]),
            ..Default::default()
        }
    }

    #[test]
    fn conversation_handles_preserve_authority_and_execution_isolation() {
        let mut contexts = Registry::default();
        let now = Instant::now();
        let register = |contexts: &mut Registry, request: &ExecutionRequest| {
            register_context_with_lifetime(
                contexts,
                SpaceMcpRequestContext::control(ControlContext::from_request(request).unwrap()),
                now,
                ContextLifetime::Conversation,
            )
        };
        let original = request();
        let first = register(&mut contexts, &original);
        let mut next_turn = original.clone();
        next_turn.subtask_id = "next-turn".into();
        next_turn.model_config = json!({"model_id":"another-model"});
        assert_eq!(register(&mut contexts, &next_turn), first);
        for changed in [
            ExecutionRequest {
                auth_token: Some("principal-b".into()),
                ..original.clone()
            },
            ExecutionRequest {
                runtime_auth_token: Some("runtime-b".into()),
                ..original.clone()
            },
            ExecutionRequest {
                backend_url: Some("https://other.example".into()),
                ..original.clone()
            },
        ] {
            assert_ne!(register(&mut contexts, &changed), first);
        }
        for key in ["runtimeDeviceId", "runtimeLocalTaskId", "origin"] {
            let mut changed = original.clone();
            changed.extra.insert(key.into(), json!("different"));
            assert_ne!(register(&mut contexts, &changed), first);
        }
        let context =
            SpaceMcpRequestContext::control(ControlContext::from_request(&original).unwrap());
        assert_ne!(register_context(&mut contexts, context.clone(), now), first);
        assert_ne!(
            register_context(&mut contexts, context.clone(), now),
            register_context(&mut contexts, context, now),
        );
    }
}
