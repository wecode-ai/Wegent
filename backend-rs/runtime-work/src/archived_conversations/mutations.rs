// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Mutation RPCs use the same owned route and consent checks as the Runtime relay.
use super::{SLOW_REQUEST, archive_selection, mutation_request, projects::integer};
use crate::{
    CallFailure, NormalizedAddress, RuntimeWorkState,
    auth::SessionUser,
    device_identity::{RuntimeRouteIdentity, owned_runtime_routes},
    http_compat::FastApiError as Error,
    json_compat::{python_str, python_truthy},
    runtime_rpc::{call_routed, online_route},
    runtime_rpc_policy::TaskScope,
    runtime_work_http::services,
    runtime_work_transcript::update_workspace_mapping,
};
use brz_http_server::StatusCode;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

use std::time::Instant;

const TIMEOUT_SECONDS: i64 = 30;
const ARCHIVE: &str = "runtime.tasks.archive";
const DELETE: &str = "runtime.archived_conversations.delete";
const DELETE_BULK: &str = "runtime.archived_conversations.delete_bulk";

struct Targets<'a> {
    state: &'a RuntimeWorkState,
    owner: i64,
    routes: HashMap<String, RuntimeRouteIdentity>,
    touched: HashSet<(String, String)>,
}

impl<'a> Targets<'a> {
    async fn load(
        state: &'a RuntimeWorkState,
        user: i32,
        addresses: &[NormalizedAddress],
    ) -> Result<Self, Error> {
        let owner = i64::from(user);
        let devices: HashSet<_> = addresses.iter().map(|a| a.device_id.as_str()).collect();
        let routes = if devices.is_empty() {
            HashMap::new()
        } else {
            owned_runtime_routes(
                &state.devices.mysql,
                owner,
                devices.into_iter().map(str::to_owned).collect(),
            )
            .await
            .map_err(|error| {
                tracing::error!(%error,owner,"archive device lookup failed");
                Error::unhandled()
            })?
        };
        Ok(Self {
            state,
            owner,
            routes,
            touched: HashSet::new(),
        })
    }

    fn owned(&self, id: &str) -> Result<&RuntimeRouteIdentity, Error> {
        self.routes
            .get(id)
            .ok_or_else(|| Error::not_found("Device not found or access denied"))
    }

    #[tracing::instrument(skip_all, fields(method))]
    async fn rpc(
        &self,
        identity: &RuntimeRouteIdentity,
        method: &str,
        payload: Value,
        route_error: fn(CallFailure) -> Error,
    ) -> Result<Value, Error> {
        let app = services(self.state);
        // Refresh online status and consent immediately before each sequential RPC.
        let route = online_route(&app, self.owner, identity.clone())
            .await
            .map_err(|failure| route_error(*failure))?;
        call_routed(
            &app,
            self.owner,
            route,
            method,
            payload,
            TIMEOUT_SECONDS,
            TaskScope::Personal,
            None,
            None,
            false,
            false,
        )
        .await
        .map_err(rpc_error)
    }

    async fn single(
        &mut self,
        address: &NormalizedAddress,
        method: &str,
        cleanup: bool,
        route_error: fn(CallFailure) -> Error,
        timing: Option<(Instant, Instant)>,
    ) -> Result<Value, Error> {
        let identity = self
            .routes
            .get(&address.device_id)
            .ok_or_else(|| Error::not_found("Device not found or access denied"))?;
        if method == ARCHIVE
            && let Some(path) = &address.workspace_path
            && self
                .touched
                .insert((address.device_id.clone(), path.clone()))
        {
            update_workspace_mapping(self.state, self.owner, address).await?;
        }
        let timing = timing.map(|(start, loaded)| (start, loaded, Instant::now()));
        let reply = self
            .rpc(identity, method, payload(address, cleanup), route_error)
            .await;
        if let Some((started, loaded, rpc_started)) = timing
            && started.elapsed() >= SLOW_REQUEST
        {
            tracing::warn!(
                request_id = ?super::log_request_id(),
                total_ms = started.elapsed().as_millis() as u64,
                routes_ms = (loaded - started).as_millis() as u64,
                mapping_ms = (rpc_started - loaded).as_millis() as u64,
                routed_rpc_ms = rpc_started.elapsed().as_millis() as u64,
                cleanup,
                rpc_failed = reply.is_err(),
                "slow conversation archive"
            );
        }
        Ok(response(address, &reply?))
    }
}

fn single_route_error(failure: CallFailure) -> Error {
    match failure {
        CallFailure::Rpc(error)
            if matches!(
                error.code.as_str(),
                "device_offline" | "runtime_route_missing"
            ) =>
        {
            Error::detail(StatusCode::SERVICE_UNAVAILABLE, error.message)
        }
        other => rpc_error(other),
    }
}

fn rpc_error(failure: CallFailure) -> Error {
    match failure {
        CallFailure::Rpc(error) => Error::detail(StatusCode::BAD_GATEWAY, error.message),
        CallFailure::Internal => Error::unhandled(),
    }
}

fn payload(address: &NormalizedAddress, cleanup: bool) -> Value {
    let mut fields = address.payload();
    if cleanup {
        fields.insert("cleanupWorktree".into(), Value::Bool(true));
    }
    Value::Object(fields)
}

fn response(address: &NormalizedAddress, reply: &Value) -> Value {
    let failed = reply["success"] == false;
    let task = if python_truthy(&reply["taskId"]) {
        python_str(&reply["taskId"])
    } else {
        address.task_id.clone()
    };
    let workspace = reply["workspacePath"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or(address.workspace_path.as_deref());
    let error = if failed {
        if python_truthy(&reply["error"]) {
            Value::String(python_str(&reply["error"]))
        } else {
            json!("Runtime archive failed")
        }
    } else {
        reply["error"].clone()
    };
    json!({
        "accepted":!failed && reply.get("accepted").is_none_or(python_truthy),
        "taskId":task, "workspacePath":workspace,
        "cleaned":(!failed).then_some(&reply["cleaned"]),
        "cleanupError":(!failed).then_some(&reply["cleanupError"]),
        "error":error
    })
}

async fn mutate(
    state: &RuntimeWorkState,
    user: i32,
    body: Value,
    method: &str,
) -> Result<Value, Error> {
    let started = (method == ARCHIVE).then(Instant::now);
    let (address, cleanup) =
        mutation_request::address(&body, method == ARCHIVE).map_err(Error::request_validation)?;
    let mut targets = Targets::load(state, user, std::slice::from_ref(&address)).await?;
    let timing = started.map(|start| (start, Instant::now()));
    targets
        .single(&address, method, cleanup, single_route_error, timing)
        .await
}

#[brz_http_server::post("/api/runtime-work/archived-conversations/archive")]
async fn archive_conversation(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, Error> {
    mutate(state, user.id, body, ARCHIVE).await
}

#[brz_http_server::post("/api/runtime-work/archived-conversations/delete")]
async fn delete_conversation(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, Error> {
    mutate(state, user.id, body, DELETE).await
}

fn bulk(requested: usize, accepted: usize, deleted: Option<i64>, results: Vec<Value>) -> Value {
    let mut body = json!({"accepted":true,"requestedCount":requested,"acceptedCount":accepted,"deletedCount":deleted,"error":null});
    body["results"] = Value::Array(results);
    body
}

#[brz_http_server::post("/api/runtime-work/archived-conversations/archive-project")]
async fn archive_project(
    #[inject(state)] state: &RuntimeWorkState,
    #[header("x-request-id")] request_id: Option<String>,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, Error> {
    let addresses =
        archive_selection::active_addresses(state, user.id, request_id.as_deref(), body).await?;
    let mut targets = Targets::load(state, user.id, &addresses).await?;
    let mut results = Vec::with_capacity(addresses.len());
    let mut accepted = 0;
    for address in &addresses {
        let mut result = targets
            .single(address, ARCHIVE, false, rpc_error, None)
            .await?;
        accepted += usize::from(result["accepted"] == true);
        if let Some(fields) = result.as_object_mut() {
            fields.retain(|_, value| !value.is_null());
        }
        results.push(result);
    }
    Ok(bulk(addresses.len(), accepted, None, results))
}

fn grouped(addresses: &[NormalizedAddress]) -> Vec<(&str, Vec<Value>)> {
    let mut indexes = HashMap::new();
    let mut groups: Vec<(&str, Vec<Value>)> = Vec::new();
    for address in addresses {
        let id = address.device_id.as_str();
        let index = *indexes.entry(id).or_insert_with(|| {
            groups.push((id, Vec::new()));
            groups.len() - 1
        });
        groups[index].1.push(payload(address, false));
    }
    groups
}

#[brz_http_server::post("/api/runtime-work/archived-conversations/delete-bulk")]
async fn delete_bulk(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, Error> {
    let addresses = mutation_request::items(&body)?;
    let targets = Targets::load(state, user.id, &addresses).await?;
    // Ownership is all-or-nothing. Transport failures may follow earlier successful deletions.
    for address in &addresses {
        targets.owned(&address.device_id)?;
    }
    let targets = &targets;
    dispatch_deletes(&addresses, |id, body| async move {
        targets
            .rpc(targets.owned(id)?, DELETE_BULK, body, rpc_error)
            .await
    })
    .await
}

async fn dispatch_deletes<'a, F: Future<Output = Result<Value, Error>>>(
    addresses: &'a [NormalizedAddress],
    mut send: impl FnMut(&'a str, Value) -> F,
) -> Result<Value, Error> {
    let mut results = Vec::new();
    let mut deleted = 0_i64;
    for (id, items) in grouped(addresses) {
        let mut body = json!({});
        body["items"] = Value::Array(items);
        let reply = send(id, body).await?;
        if python_truthy(&reply["deletedCount"]) {
            let count = integer(&reply["deletedCount"]).ok_or_else(Error::unhandled)?;
            deleted = deleted.checked_add(count).ok_or_else(Error::unhandled)?;
        }
        results.push(reply);
    }
    Ok(bulk(
        addresses.len(),
        addresses.len(),
        Some(deleted),
        results,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_mutation_distinguishes_unavailable_routes_from_rpc_failures() {
        for code in ["device_offline", "runtime_route_missing"] {
            let failure = || {
                CallFailure::Rpc(crate::RuntimeRpcError {
                    code: code.into(),
                    message: "Device unavailable".into(),
                    retryable: Some(true),
                    details: None,
                })
            };
            let error = single_route_error(failure());
            assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(error.body_json(), json!({"detail":"Device unavailable"}));
            assert_eq!(rpc_error(failure()).status(), StatusCode::BAD_GATEWAY);
        }
    }

    #[test]
    fn task_aliases_keep_only_the_team_and_archive_cleanup() {
        for alias in ["taskId", "localTaskId", "local_task_id"] {
            let input = json!({"device_id":"desk",alias:" task ","workspace_path":" /a// ",
                "runtime_handle":{"wegentTeam":{"id":12,"private":true},"private":"ignored"},
                "cleanup_worktree":true});
            let (address, cleanup) = mutation_request::address(&input, true).unwrap();
            assert_eq!(
                payload(&address, cleanup),
                json!({"deviceId":"desk","taskId":"task","workspacePath":"/a",
                "runtimeHandle":{"wegentTeam":{"id":12}},"cleanupWorktree":true})
            );
            let (_, cleanup) = mutation_request::address(&input, false).unwrap();
            assert!(payload(&address, cleanup).get("cleanupWorktree").is_none());
        }
        assert!(
            mutation_request::address(
                &json!({"deviceId":"d","taskId":"t","cleanupWorktree":"true"}),
                true
            )
            .is_err()
        );
        let error = mutation_request::items(&json!({"items":[{"deviceId":"","taskId":null}]}))
            .err()
            .unwrap();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            error.body_json()["errors"][1]["loc"],
            json!(["body", "items", 0, "taskId"])
        );
    }

    #[test]
    fn acknowledgement_distinguishes_rejection_and_cleanup_failure() {
        let address = NormalizedAddress::new("d".into(), Some("/p"), "t", None);
        assert_eq!(
            response(
                &address,
                &json!({"success":false,"accepted":true,"cleaned":true})
            ),
            json!({"accepted":false,"cleaned":null,"cleanupError":null,"taskId":"t","workspacePath":"/p","error":"Runtime archive failed"})
        );
        assert_eq!(
            response(
                &address,
                &json!({"taskId":4,"workspacePath":"/other","cleaned":false,"cleanupError":"busy"})
            ),
            json!({"accepted":true,"cleaned":false,"cleanupError":"busy","taskId":"4","workspacePath":"/other","error":null})
        );
        assert_eq!(
            response(&address, &json!({"accepted":null}))["accepted"],
            false
        );
    }

    #[tokio::test]
    async fn delete_groups_are_ordered_and_stop_on_timeout() {
        let addresses=mutation_request::items(&json!({"items":[
            {"deviceId":"z","taskId":"a"},{"deviceId":"d","taskId":"b"},{"deviceId":"z","localTaskId":"c"}
        ]})).unwrap();
        let response=dispatch_deletes(&addresses, |id,body| async move {
            let items=body["items"].as_array().unwrap();
            Ok(json!({"device":id,"tasks":items.iter().map(|item|&item["taskId"]).collect::<Vec<_>>(),"deletedCount":1}))
        }).await.unwrap();
        assert_eq!(
            response,
            json!({"accepted":true,"acceptedCount":3,"requestedCount":3,"deletedCount":2,"error":null,
            "results":[{"device":"z","tasks":["a","c"],"deletedCount":1},{"device":"d","tasks":["b"],"deletedCount":1}]})
        );
        let mut completed = Vec::new();
        let error = dispatch_deletes(&addresses, |id, _| {
            std::future::ready(if id == "d" {
                Err(rpc_error(CallFailure::Rpc(crate::RuntimeRpcError {
                    code: "runtime_rpc_timeout".into(),
                    message: "Runtime timed out".into(),
                    retryable: Some(true),
                    details: None,
                })))
            } else {
                completed.push(id.to_owned());
                Ok(json!({}))
            })
        })
        .await
        .unwrap_err();
        assert_eq!(completed, ["z"]);
        assert_eq!(error.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(error.detail_message(), Some("Runtime timed out"));
    }
}
