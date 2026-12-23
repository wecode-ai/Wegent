//! Task subscription operations share the existing event store, sessions and collectors.
use super::*;

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler::control) fn validate_issue_event(
        &self,
        context: &ControlContext,
    ) -> Result<(), AppIpcError> {
        let denied = || {
            AppIpcError::new(
                "permission_denied",
                "Only event sources authorized for this Issue task are available",
            )
        };
        let expected = workbench_control::issue_event_binding(context.request.extra.get("origin"))
            .ok_or_else(denied)?;
        if self.device_id != context.device_id
            || !self
                .store
                .read_retained_task(&context.task_id, |link| {
                    let (origin, delegated) =
                        crate::runtime_work::util::saved_execution_origin(&link.runtime_handle);
                    !delegated
                        && link.status != "archived"
                        && workbench_control::issue_event_binding(origin).as_ref()
                            == Some(&expected)
                })
                .unwrap_or(false)
        {
            return Err(denied());
        }
        Ok(())
    }

    pub(in crate::runtime_work::handler::control) async fn control_connection_events(
        &self,
        context: &ControlContext,
        operation: &str,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        if operation == "validate_connection_manifest" {
            return self
                .connection_call("validateManifest", None, args["manifest"].clone())
                .await;
        }
        let issue = context.issue_event_call(operation);
        let scope = task_scope(&context.task_id);
        if operation == "list_connection_event_providers" {
            let provider = args["provider_id"].as_str();
            if provider == Some(timer::ID)
                || (issue
                    && provider.is_none()
                    && !crate::runtime_work::connection_host::available())
            {
                return Ok(json!({"items":[timer::provider()]}));
            }
            let mut catalog = if issue {
                self.project_catalog(context, provider, &scope).await?
            } else {
                call_scoped(
                    "catalog",
                    None,
                    json!({"providerId":provider}),
                    Some(&scope),
                )
                .await?
            };
            if provider.is_none() {
                if let Some(items) = catalog["items"].as_array_mut() {
                    items.push(timer::provider());
                }
            }
            return connection_event_provider_catalog(catalog, provider);
        }
        if operation == "list_connection_event_resources" {
            if args["provider_id"] == timer::ID {
                return timer::resources(&args);
            }
            if issue
                && !args["provider_id"]
                    .as_str()
                    .is_some_and(is_temporary_provider)
            {
                return self.project_resources(context, &args).await;
            }
            let input = json!({"kind":args["kind"],"query":args["query"],"cursor":args["cursor"]});
            return call_scoped(
                "listResources",
                args["provider_id"].as_str(),
                input,
                Some(&scope),
            )
            .await;
        }
        let task = &context.task_id;
        let link = self
            .store
            .get_task(task)
            .ok_or_else(|| invalid("Conversation not found"))?;
        if operation == "send_project_message" {
            return self.send_project_message(context, &args, &link).await;
        }
        if issue {
            self.authorize_issue_subscription(context, &args["source"], false)
                .await?;
        } else {
            self.authorize_control_target(context, &link).await?;
        }
        if operation == "start_temporary_connection" {
            return self
                .start_temporary_connection(
                    task,
                    &link.workspace_path,
                    args["package_path"].as_str().unwrap(),
                    &scope,
                )
                .await;
        }
        let gate = self.task_send_gate(&format!("connection-events:{task}"));
        let _guard = gate.lock().await;
        if operation == "list_connection_event_subscriptions" {
            let binding = issue.then(|| session::binding(&link)).transpose()?;
            return event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Task(task),
                |state| {
                    Ok(
                        json!({"items":state["operations"].as_object().unwrap().values().filter(|r|binding.as_ref().is_none_or(|expected|&r["session"]==expected)).map(public_subscription).collect::<Vec<_>>()}),
                    )
                },
            );
        }
        let key = args["subscription_key"].as_str().unwrap();
        if key.len() > 256 {
            return Err(invalid("subscription_key exceeds 256 bytes"));
        }
        let id = self.subscription_id(task, key);
        if operation == "cancel_connection_event_subscription" {
            let goal_gate = self.task_send_gate(&format!("goal-status:{task}"));
            let goal_guard = goal_gate.lock().await;
            let mut record = event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| {
                    state["operations"]
                        .get(&id)
                        .cloned()
                        .ok_or_else(|| invalid("Subscription not found in this conversation"))
                },
            )?;
            if issue {
                session::validate(&record, &link)?;
            }
            record["status"] = json!("cancelled");
            self.save_event_subscription(&id, &record)?;
            self.remove_queued_event_continuation(&record).await?;
            drop(goal_guard);
            // Local cancellation is durable even while the cloud is unavailable.
            let _ = self
                .finish_cloud_connection_cancellation(&id, &mut record)
                .await;
            self.stop_unbound_temporary_provider(&record).await?;
            return Ok(json!({"subscription":public_subscription(&record)}));
        }
        let filter = conditions::resolve(&args)?;
        let scope = if args["git_wait"] == "merge" {
            event_store::Scope::Task(task)
        } else {
            event_store::Scope::Row("operations", &id)
        };
        let records = event_store::read(&self.event_subscription_path(), scope, |state| {
            Ok(state["operations"].as_object().unwrap().clone())
        })?;
        let subscription = self
            .arm_event_subscription(&link, &records, &args, key, filter)
            .await?;
        Ok(json!({"subscription":subscription}))
    }

    pub(super) async fn stop_unbound_temporary_provider(
        &self,
        record: &Value,
    ) -> Result<(), AppIpcError> {
        let Some(provider) = record["source"]["providerId"]
            .as_str()
            .filter(|id| is_temporary_provider(id))
        else {
            return Ok(());
        };
        let Some((package, _)) = provider.split_once('/') else {
            return Ok(());
        };
        let Some(task) = record["task_id"].as_str() else {
            return Ok(());
        };
        let in_use = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Task(task),
            |state| {
                Ok(state["operations"]
                    .as_object()
                    .into_iter()
                    .flat_map(|items| items.values())
                    .any(|other| {
                        matches!(
                            other["status"].as_str(),
                            Some("preparing" | "armed" | "pending" | "resuming_goal")
                        ) && other["source"]["providerId"]
                            .as_str()
                            .and_then(|id| id.split_once('/'))
                            .is_some_and(|(id, _)| id == package)
                    }))
            },
        )?;
        if !in_use {
            call_scoped(
                "stopTemporary",
                Some(provider),
                Value::Null,
                Some(&task_scope(task)),
            )
            .await?;
        }
        Ok(())
    }

    pub(super) async fn prepare_event_subscription(
        &self,
        id: &str,
        record: &mut Value,
    ) -> Result<(), AppIpcError> {
        if record["cloud_registration"].is_object() && record["cloud_subscription"].is_null() {
            self.register_cloud_connection_subscription(id, record)
                .await?;
        }
        if record["status"] != "preparing" {
            return Ok(());
        }
        if record["cloud_refresh_pending"] == true && record["cloud_subscription"].is_object() {
            self.submit_cloud_observation_refresh(record).await?;
            self.save_event_subscription(id, record)?;
        }
        if !record["waiting_goal"].is_null() {
            return self.prepare_event_goal_wait(id, record).await;
        }
        record["status"] = json!("armed");
        record["error_code"] = Value::Null;
        self.save_event_subscription(id, record)
    }
}
