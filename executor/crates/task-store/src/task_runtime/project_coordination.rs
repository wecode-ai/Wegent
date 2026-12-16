//! Project coordination leases share the existing project record and transaction.
use super::*;

fn transition_binding(
    previous: &Value,
    actor: i64,
    device: &str,
    input: &Value,
) -> Result<Value, TaskRuntimeError> {
    let enabled = input["enabled"]
        .as_bool()
        .ok_or_else(|| TaskRuntimeError::Invalid("An explicit enabled state is required".into()))?;
    if input.get("expectedGeneration") != Some(&previous["generation"]) {
        return Err(TaskRuntimeError::VersionConflict);
    }
    if !enabled && previous["enabled"] == true && previous["userId"] != actor {
        return Err(TaskRuntimeError::Invalid(
            "Only the enabling member can stop this coordination binding".into(),
        ));
    }
    if enabled && previous["enabled"] == true {
        if previous["userId"] == actor && previous["deviceId"] == device {
            return Ok(previous.clone());
        }
        if input["takeover"] != true {
            return Err(TaskRuntimeError::Invalid(
                "Explicit takeover is required for another member or device".into(),
            ));
        }
    }
    if !enabled && (previous.is_null() || previous["enabled"] == false) {
        return Ok(previous.clone());
    }
    let at = Utc::now().to_rfc3339();
    Ok(
        json!({"enabled":enabled,"userId":if enabled {json!(actor)} else {previous["userId"].clone()},"deviceId":if enabled {json!(device)} else {previous["deviceId"].clone()},"generation":Uuid::new_v4().to_string(),"sourceCutoff":if enabled && previous["enabled"]==true {previous["sourceCutoff"].clone()} else {json!(at)},"updatedBy":actor,"updatedAt":at}),
    )
}

impl LocalTaskStore {
    pub fn project_coordination_binding(
        &self,
        project_id: &str,
        group_id: &str,
    ) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        let project = get_item_from(&connection, project_id, "project")?
            .ok_or(TaskRuntimeError::ProjectNotFound)?;
        Ok(project.metadata["projectCoordination"][group_id].clone())
    }

    pub fn set_project_coordination_binding(
        &self,
        project_id: &str,
        group_id: &str,
        actor: i64,
        device: &str,
        input: &Value,
    ) -> Result<Value, TaskRuntimeError> {
        if actor < 0 || device.trim().is_empty() {
            return Err(TaskRuntimeError::Invalid(
                "A verified member and running device are required".into(),
            ));
        }
        let mut guard = self.connection()?;
        let transaction = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut project = get_item_from(&transaction, project_id, "project")?
            .ok_or(TaskRuntimeError::ProjectNotFound)?;
        if input["enabled"] == true {
            let group = collaboration_group(&project, group_id)?;
            if group["leader"]["kind"] != "agent" {
                return Err(TaskRuntimeError::Invalid(
                    "Configure an AI group leader before enabling automatic coordination".into(),
                ));
            }
            let leader = group["leader"]["id"]
                .as_str()
                .ok_or_else(|| TaskRuntimeError::Invalid("Missing project leader".into()))?;
            collaboration_agent(&transaction, project_id, leader)?;
        }
        let previous = project.metadata["projectCoordination"][group_id].clone();
        let mut binding = transition_binding(&previous, actor, device, input)?;
        if binding == previous {
            return Ok(binding);
        }
        if binding["enabled"] == true
            && task_provider(&project).ok() == Some(TaskProviderKind::Local)
        {
            if previous["enabled"] != true {
                binding["sourceStartSeq"] = json!(project_coordination_source::watermark(
                    &transaction,
                    project_id
                )?);
            } else if let Some(start) = previous.get("sourceStartSeq") {
                binding["sourceStartSeq"] = start.clone();
            }
        }
        if !project.metadata["projectCoordination"].is_object() {
            project.metadata["projectCoordination"] = json!({});
        }
        project.metadata["projectCoordination"][group_id] = binding.clone();
        transaction.execute("UPDATE loop_items SET metadata=?1,version=version+1,updated_at=?2 WHERE id=?3 AND resource_type='project'", params![project.metadata.to_string(), now(), project_id])?;
        transaction.commit()?;
        Ok(binding)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(store: &LocalTaskStore) -> LoopItem {
        let project = store
            .create_project(ProjectCreate {
                name: "Coordinator binding fixture".into(),
                project_key: None,
                description: "Keep project content".into(),
                task_provider: TaskProviderKind::Local,
                provider_config: json!({}),
            })
            .unwrap();
        let agent = store
            .create_chat_agent(
                &project.id,
                serde_json::from_value(json!({"name":"leader"})).unwrap(),
            )
            .unwrap();
        store.update_project(&project.id, ProjectUpdate {
            version: project.version,
            collaboration_groups: Some(json!([{"id":"group","name":"Team","leader":{"kind":"agent","id":agent.id},"members":[]}])),
            ..Default::default()
        }).unwrap()
    }

    #[test]
    fn source_pages_use_commit_order_and_fence_the_binding() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let project = project(&store);
        let insert = "INSERT INTO loop_items(id, resource_type, cloud_project_id, title,
            created_at, updated_at) VALUES (?1, 'task', ?2, 'Issue',
            '2026-12-04T05:00:00Z', '2026-12-04T05:00:00Z')";
        store
            .connection()
            .unwrap()
            .execute(insert, params!["old", project.id])
            .unwrap();
        let binding = store
            .set_project_coordination_binding(
                &project.id,
                "group",
                7,
                "device",
                &json!({"enabled":true,"expectedGeneration":null}),
            )
            .unwrap();
        assert_eq!(binding["sourceStartSeq"], 1);
        {
            let mut connection = store.connection().unwrap();
            let transaction = connection.transaction().unwrap();
            transaction
                .execute(insert, params!["rolled-back", project.id])
                .unwrap();
        }
        {
            let mut connection = store.connection().unwrap();
            let transaction = connection.transaction().unwrap();
            transaction
                .execute(insert, params!["new", project.id])
                .unwrap();
            transaction
                .execute(
                    "UPDATE loop_items SET title='Edit', version=version+1 WHERE id='new'",
                    [],
                )
                .unwrap();
            transaction
                .execute(
                    "INSERT INTO loop_item_comments(message_id, project_id, task_id, sender_type,
                    sender_id, sender_name, content, created_at, updated_at)
                 VALUES ('comment', ?1, 'new', 'user', '7', 'user', 'Initial',
                    '2026-12-04T05:00:00Z', '2026-12-04T05:00:00Z')",
                    [&project.id],
                )
                .unwrap();
            transaction
                .execute(
                    "UPDATE loop_item_comments SET content='Edit' WHERE message_id='comment'",
                    [],
                )
                .unwrap();
            transaction.commit().unwrap();
        }
        let reopened = LocalTaskStore::open(&path).unwrap();
        let changes = reopened
            .project_coordination_changes(&project.id, "group", &binding, 0)
            .unwrap();
        assert_eq!(
            changes
                .iter()
                .map(|change| (
                    change.sequence,
                    change.kind.as_str(),
                    change.entity_id.as_str()
                ))
                .collect::<Vec<_>>(),
            vec![(3, "issue", "new"), (5, "comment", "comment")]
        );
        assert!(reopened
            .project_coordination_changes(&project.id, "group", &binding, 5)
            .unwrap()
            .is_empty());

        let newer = store
            .set_project_coordination_binding(
                &project.id,
                "group",
                7,
                "next-device",
                &json!({"enabled":true,"takeover":true,"expectedGeneration":binding["generation"]}),
            )
            .unwrap();
        assert_eq!(newer["sourceStartSeq"], binding["sourceStartSeq"]);
        assert!(matches!(
            store.project_coordination_changes(&project.id, "group", &binding, 0),
            Err(TaskRuntimeError::VersionConflict)
        ));
        {
            let mut connection = store.connection().unwrap();
            let transaction = connection.transaction().unwrap();
            for id in 0..105 {
                transaction
                    .execute(insert, params![format!("batch-{id}"), project.id])
                    .unwrap();
            }
            transaction.commit().unwrap();
        }
        let page = store
            .project_coordination_changes(&project.id, "group", &newer, 5)
            .unwrap();
        assert_eq!(page.len(), 100);
        let next = store
            .project_coordination_changes(
                &project.id,
                "group",
                &newer,
                page.last().unwrap().sequence,
            )
            .unwrap();
        assert_eq!(next.len(), 5);
        assert_eq!(next.last().unwrap().entity_id, "batch-104");
    }

    #[test]
    fn unavailable_leader_blocks_enable_but_does_not_block_stop() {
        let home = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(home.path().join("tasks.sqlite")).unwrap();
        let project = project(&store);
        let first = store
            .set_project_coordination_binding(
                &project.id,
                "group",
                7,
                "device",
                &json!({"enabled":true,"expectedGeneration":null}),
            )
            .unwrap();
        let agent = store.list_chat_agents(&project.id).unwrap().remove(0);
        store
            .archive_chat_agent(&project.id, &agent.id, agent.version)
            .unwrap();
        assert!(store
            .set_project_coordination_binding(
                &project.id,
                "group",
                7,
                "device",
                &json!({"enabled":true,"expectedGeneration":first["generation"]})
            )
            .is_err());
        let stopped = store
            .set_project_coordination_binding(
                &project.id,
                "group",
                7,
                "device",
                &json!({"enabled":false,"expectedGeneration":first["generation"]}),
            )
            .unwrap();
        assert_eq!(stopped["enabled"], false);
        assert_ne!(stopped["generation"], first["generation"]);
    }

    #[test]
    fn concurrent_devices_cannot_both_acquire_the_same_project_binding() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let project = project(&store);
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let workers: Vec<_> = ["device-a", "device-b"]
            .into_iter()
            .map(|device| {
                let store = LocalTaskStore::open(&path).unwrap();
                let id = project.id.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    store.set_project_coordination_binding(
                        &id,
                        "group",
                        7,
                        device,
                        &json!({"enabled":true,"expectedGeneration":null}),
                    )
                })
            })
            .collect();
        let outcomes: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        assert_eq!(outcomes.iter().filter(|outcome| outcome.is_ok()).count(), 1);
        assert!(outcomes
            .iter()
            .any(|outcome| matches!(outcome, Err(TaskRuntimeError::VersionConflict))));
        let binding = store
            .project_coordination_binding(&project.id, "group")
            .unwrap();
        assert!(matches!(
            binding["deviceId"].as_str(),
            Some("device-a" | "device-b")
        ));
        let current = store.get_project(&project.id).unwrap();
        assert_eq!(current.description, "Keep project content");
        assert_eq!(
            current.metadata["collaboration_groups"],
            project.metadata["collaboration_groups"]
        );
        assert_eq!(current.version, project.version + 1);
    }

    #[test]
    fn identical_group_ids_in_distinct_projects_have_independent_bindings() {
        let home = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(home.path().join("tasks.sqlite")).unwrap();
        let first_project = project(&store);
        let second_project = project(&store);
        let first = store
            .set_project_coordination_binding(
                &first_project.id,
                "group",
                7,
                "device-a",
                &json!({"enabled":true,"expectedGeneration":null}),
            )
            .unwrap();
        let second = store
            .set_project_coordination_binding(
                &second_project.id,
                "group",
                8,
                "device-b",
                &json!({"enabled":true,"expectedGeneration":null}),
            )
            .unwrap();
        assert_ne!(first["generation"], second["generation"]);
        assert_eq!(
            store
                .project_coordination_binding(&first_project.id, "group")
                .unwrap(),
            first
        );
        assert_eq!(
            store
                .project_coordination_binding(&second_project.id, "group")
                .unwrap(),
            second
        );
        assert!(store
            .set_project_coordination_binding(
                &first_project.id,
                "group",
                8,
                "device-b",
                &json!({"enabled":false,"expectedGeneration":first["generation"]})
            )
            .is_err());
    }

    #[test]
    fn bindings_require_a_current_generation_and_explicit_takeover() {
        let first = transition_binding(
            &Value::Null,
            7,
            "device-a",
            &json!({"enabled":true,"expectedGeneration":null}),
        )
        .unwrap();
        assert!(transition_binding(
            &first,
            8,
            "device-b",
            &json!({"enabled":true,"expectedGeneration":null,"takeover":true})
        )
        .is_err());
        assert!(transition_binding(
            &first,
            8,
            "device-b",
            &json!({"enabled":true,"expectedGeneration":first["generation"]})
        )
        .is_err());
        let next = transition_binding(
            &first,
            8,
            "device-b",
            &json!({"enabled":true,"expectedGeneration":first["generation"],"takeover":true}),
        )
        .unwrap();
        assert_ne!(next["generation"], first["generation"]);
        assert_eq!(next["sourceCutoff"], first["sourceCutoff"]);
        assert_eq!(next["userId"], 8);
        assert_eq!(next["updatedBy"], 8);
        assert!(transition_binding(
            &next,
            7,
            "device-a",
            &json!({"enabled":false,"expectedGeneration":next["generation"]})
        )
        .is_err());
    }

    #[test]
    fn replay_is_stable_and_reenable_never_resurrects_an_old_generation() {
        let first = transition_binding(
            &Value::Null,
            7,
            "device",
            &json!({"enabled":true,"expectedGeneration":null}),
        )
        .unwrap();
        assert_eq!(
            transition_binding(
                &first,
                7,
                "device",
                &json!({"enabled":true,"expectedGeneration":first["generation"]})
            )
            .unwrap(),
            first
        );
        let stopped = transition_binding(
            &first,
            7,
            "device",
            &json!({"enabled":false,"expectedGeneration":first["generation"]}),
        )
        .unwrap();
        let resumed = transition_binding(
            &stopped,
            7,
            "device",
            &json!({"enabled":true,"expectedGeneration":stopped["generation"]}),
        )
        .unwrap();
        assert_ne!(resumed["generation"], first["generation"]);
        assert!(transition_binding(&Value::Null, 7, "device", &json!({"enabled":true})).is_err());
    }
}
