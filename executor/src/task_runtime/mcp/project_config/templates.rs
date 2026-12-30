// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Apply a built-in workflow to an existing project's agents. Board layout,
//! project leadership, automation writes and all authorization stay separate.
use super::*;
use crate::task_runtime::{store::task_provider, TaskProviderKind};
use project_team::Assignments;
use std::collections::HashMap;

mod rules;

pub(super) const PREVIEW: &str = "preview_project_template";
pub(super) const APPLY: &str = "apply_project_template";
const LIST: &str = "list_project_templates";

pub(super) fn handles(name: &str) -> bool {
    matches!(name, LIST | PREVIEW | APPLY)
}

pub(super) fn tools() -> Vec<Value> {
    let list = json!({
        "type":"object","required":["space"],"additionalProperties":false,
        "properties":{"space":space_schema(),"locale":{"enum":["zh-CN","en"]}}
    });
    let mut input = list.clone();
    input["required"] = json!(["space", "template_id"]);
    input["properties"]["template_id"] = json!({
        "type":"string","minLength":1,"maxLength":201,
        "description":"Use the exact namespace/name returned by list_project_templates."
    });
    input["properties"]["workflow_key"] = json!({
        "type":"string","minLength":1,"maxLength":100,
        "description":"Select one workflow when the template has several."
    });
    input["properties"]["name_prefix"] = json!({
        "type":"string","maxLength":48,"description":"Prefix for newly created names. Defaults to the localized template title."
    });
    input["properties"]["agent_ids"] = json!({
        "type":"object","additionalProperties":{"type":"string","minLength":1},
        "description":"Map the selected workflow's agent keys to existing project agent IDs. Names alone never select agents."
    });
    vec![
        tool(LIST, "List built-in project templates, workflows and agent keys. No project changes.",list),
        tool(PREVIEW, "Preview one project template workflow. Inspect agent and assignment conflicts, responsibilities, stages, disabled rule drafts and any issue_event_limit or create_issue_schedule_limit. Never writes.", input.clone()),
        tool(APPLY, "Apply a previewed project template workflow. Create missing agents and configure the selected leader's roles. Preserve existing agents, project leadership, board and rules. Inspect status before proceeding. Rule drafts are not saved or enabled. Review project rules and runner bindings before using create_project_automation.",input),
    ]
}

fn text_field<'a>(item: &'a Value, key: &str) -> Result<&'a str, String> {
    item[key]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("Missing {key}"))
}

fn rows<'a>(item: &'a Value, key: &str) -> Result<&'a [Value], String> {
    item[key]
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| format!("Missing {key}"))
}

fn project_tool_input(name: &str) -> Result<&'static Value, String> {
    super::tools()
        .iter()
        .find(|tool| tool["name"] == name)
        .map(|tool| &tool["inputSchema"])
        .ok_or_else(|| format!("Missing project capability {name}"))
}

type Catalog = BTreeMap<String, Value>;

fn catalog(locale: &str) -> Result<&'static Catalog, String> {
    fn load(source: &str) -> Result<Catalog, String> {
        let entries = serde_json::from_str::<Vec<Value>>(source)
            .map_err(|_| "Invalid bundled project templates")?;
        let mut catalog = BTreeMap::new();
        for mut entry in entries {
            let metadata = &entry["metadata"];
            let namespace = text_field(metadata, "namespace")?;
            let name = text_field(metadata, "name")?;
            if catalog
                .insert(format!("{namespace}/{name}"), entry["spec"].take())
                .is_some()
            {
                return Err("Ambiguous project template identity".into());
            }
        }
        Ok(catalog)
    }
    static ZH: LazyLock<Result<Catalog, String>> = LazyLock::new(|| {
        load(include_str!(
            "../../../../../shared/data/collaboration-templates.json"
        ))
    });
    static EN: LazyLock<Result<Catalog, String>> = LazyLock::new(|| {
        load(include_str!(
            "../../../../../shared/data/collaboration-templates.en.json"
        ))
    });
    let selected = if locale == "en" { &EN } else { &ZH };
    selected.as_ref().map_err(Clone::clone)
}

fn list(locale: &str) -> Result<Value, String> {
    let mut items = vec![];
    for (id, spec) in catalog(locale)? {
        let source = &spec["resources"]["collaboration"];
        let mut workflows = vec![];
        for flow in rows(source, "groups")? {
            let agents = rows(flow, "roles")?
                .iter()
                .map(|role| &role["agentKey"])
                .collect::<Vec<_>>();
            workflows.push(json!({
                "key":flow["key"],"name":flow["name"],
                "leader_role":flow["leaderRole"],"agent_keys":agents
            }));
        }
        let keys = rows(source, "agents")?
            .iter()
            .map(|a| &a["key"])
            .collect::<Vec<_>>();
        items.push(json!({"template_id":id,"version":spec["version"],
            "name":spec["displayName"],"description":spec["description"],
            "workflows":workflows,"agent_keys":keys}));
    }
    Ok(json!({"items":items}))
}

struct Plan<'a> {
    id: &'a str,
    spec: &'static Value,
    workflow: &'static Value,
    leader: &'static str,
    prefix: &'a str,
    bindings: BTreeMap<String, String>,
    creates: Vec<(&'static str, Value)>,
    conflicts: Vec<Value>,
    external_local_board: Option<TaskProviderKind>,
}

impl<'a> Plan<'a> {
    fn select(args: &'a Value, locale: &str) -> Result<Self, String> {
        let id = text_field(args, "template_id")?;
        let spec = catalog(locale)?.get(id).ok_or("Unknown project template")?;
        let groups = rows(&spec["resources"]["collaboration"], "groups")?;
        let workflow = match (args.get("workflow_key"), groups) {
            (None, [only]) => only,
            (Some(key), _) => groups
                .iter()
                .find(|flow| &flow["key"] == key)
                .ok_or("Unknown template workflow")?,
            _ => return Err("Specify workflow_key from list_project_templates".into()),
        };
        let lead = rows(workflow, "roles")?
            .iter()
            .find(|role| role["key"] == workflow["leaderRole"])
            .ok_or("Missing workflow leader")?;
        Ok(Self {
            id,
            spec,
            workflow,
            leader: text_field(lead, "agentKey")?,
            prefix: args["name_prefix"]
                .as_str()
                .unwrap_or(text_field(spec, "displayName")?)
                .trim(),
            bindings: BTreeMap::new(),
            creates: vec![],
            conflicts: vec![],
            external_local_board: None,
        })
    }

    fn name(&self, base: &str) -> String {
        if self.prefix.is_empty() {
            base.to_owned()
        } else {
            format!("{} · {base}", self.prefix)
        }
    }

    fn plan_agents(&mut self, args: &Value) -> Result<HashSet<String>, String> {
        // Match the editor: a template definition with no assigned role is not instantiated.
        let mut required = rows(self.workflow, "roles")?
            .iter()
            .map(|role| text_field(role, "agentKey"))
            .collect::<Result<HashSet<_>, _>>()?;
        let supplied = args["agent_ids"].as_object();
        if supplied.is_some_and(|map| map.keys().any(|k| !required.contains(k.as_str()))) {
            return Err("Unknown agent key for this workflow".into());
        }
        let mut pending = HashSet::new();
        for agent in rows(&self.spec["resources"]["collaboration"], "agents")? {
            let key = text_field(agent, "key")?;
            if !required.remove(key) {
                continue;
            }
            if args["agent_ids"].get(key).is_some() {
                let id = text_field(&args["agent_ids"], key)?;
                if key != self.leader && args["agent_ids"][self.leader] == id {
                    return Err("The leader cannot execute a delegated role".into());
                }
                self.bindings.insert(key.into(), id.into());
                continue;
            }
            let name = self.name(text_field(agent, "name")?);
            if !pending.insert(name.to_lowercase()) {
                return Err("Multiple template agents have the same name".into());
            }
            self.creates.push((key, agent_request(agent, name)?));
        }
        if !required.is_empty() {
            return Err("Missing template agent definition".into());
        }
        Ok(pending)
    }

    fn check_bindings(&self, active: impl Fn(&str) -> bool) -> Result<(), String> {
        for (key, id) in &self.bindings {
            if !active(id) {
                return Err(format!(
                    "The selected {key} agent is unavailable in this project"
                ));
            }
        }
        Ok(())
    }

    fn inspect_names(&mut self, matches: HashMap<String, Vec<String>>) -> Result<(), String> {
        for (key, agent) in &self.creates {
            let name = text_field(agent, "name")?;
            if let Some(ids) = matches.get(&name.to_lowercase()) {
                self.conflicts
                    .push(json!({"role":key,"name":name,"existing_agent_ids":ids}));
            }
        }
        Ok(())
    }

    fn inspect_assignments(&mut self, assignments: &Assignments) -> Result<(), String> {
        if let Some(id) = self.bindings.get(self.leader) {
            if assignments.agent_has_roles(id) {
                self.conflicts.push(
                    json!({"role":self.leader,"agent_id":id,"reason":"already_has_collaborators"}),
                );
            }
        }
        let name = self.name(text_field(self.workflow, "name")?);
        let folded = name.to_lowercase();
        if assignments
            .assignment_names()
            .any(|existing| existing.to_lowercase() == folded)
        {
            self.conflicts
                .push(json!({"name":name,"reason":"assignment_name_in_use"}));
        }
        Ok(())
    }

    fn assignment(&self, space: &Value, preview: bool) -> Result<Value, String> {
        let flow = self.workflow;
        let mut roles = Vec::new();
        let mut lead = None;
        let mut ids = HashMap::new();
        for role in rows(flow, "roles")? {
            let key = text_field(role, "key")?;
            let agent_key = text_field(role, "agentKey")?;
            // Before creation, use the portable key only for checking shape and references.
            let id = self
                .bindings
                .get(agent_key)
                .map(String::as_str)
                .or_else(|| preview.then_some(agent_key))
                .ok_or("Missing agent binding")?;
            ids.insert(key, id);
            if flow["leaderRole"] == key {
                lead = Some((id, &role["responsibility"]));
            } else {
                roles.push(json!({"name":role["name"],"responsibility":role["responsibility"],"agent_id":id}));
            }
        }
        let (leader, duty) = lead.ok_or("Missing workflow leader")?;
        let stages = workflow_stages(flow, &ids)?;
        let request = json!({
            "space":space,"expected_version":0,"agent_id":leader,"leader_responsibility":duty,
            "name":self.name(text_field(flow,"name")?),"description":flow["description"],
            "instructions":flow["instructions"],"required_tags":flow["executionRequirements"]["requiredTags"],
            "roles":roles,"stages":stages
        });
        batch::validate(
            project_tool_input("configure_project_agent_roles")?,
            &request,
        )?;
        Ok(request)
    }

    fn report(&self, status: &str) -> Value {
        let mut report = json!({"status":status,"template_id":self.id,"version":self.spec["version"],
            "workflow_key":self.workflow["key"],"leader_key":self.leader,
            "agent_ids":self.bindings,"conflicts":self.conflicts,"rules_enabled":false});
        if let Some(provider) = self.external_local_board {
            report["issue_event_limit"] = json!({
                "code":"local_automation_requires_native_board","task_provider":provider,"can_enable":false,
                "message":"This local board does not emit Issue events. Save task.* rules disabled. Enabling them requires a native local Issue board."
            });
            report["create_issue_schedule_limit"] = json!({
                "code":"local_automation_requires_native_board","task_provider":provider,
                "can_enable":false,"can_run_manually":false,
                "message":"Save create_issue schedules disabled. Enabling or running them manually requires a native local Issue board. Schedules that process existing Issues are unaffected."
            });
        }
        report
    }

    fn preview(&self, draft: Option<Value>) -> Value {
        let mut report = self.report(if self.conflicts.is_empty() {
            "preview"
        } else {
            "conflict"
        });
        let creates = self.creates.iter().map(|(key, agent)| {
            json!({
                "role":key,"name":agent["name"],"responsibility":agent["capability_description"]
            })
        });
        report["new_agents"] = Value::Array(creates.collect());
        report["roles"] = self.workflow["roles"].clone();
        report["stages"] = self.workflow["stages"].clone();
        report["instructions"] = self.workflow["instructions"].clone();
        report["rule_drafts"] = rules::bind(draft, self, None);
        report
    }
}

fn agent_request(agent: &Value, name: String) -> Result<Value, String> {
    let mut resource = json!({
        "name":name,"runtime":agent["runtime"],"system_prompt":agent["systemPrompt"],
        "capability_description":agent["capabilityDescription"],
        "execution_mode":agent["executionMode"].as_str().unwrap_or("auto"),
        "workspace_policy":agent["workspacePolicy"].as_str().unwrap_or("project")
    });
    if let Some(limit) = agent.get("maxConcurrentExecutions") {
        resource["max_concurrent_executions"] = limit.clone();
    }
    batch::validate(
        &project_tool_input("create_project_agent")?["properties"]["agent"],
        &resource,
    )?;
    Ok(resource)
}

fn workflow_stages(flow: &Value, ids: &HashMap<&str, &str>) -> Result<Vec<Value>, String> {
    let mut stages = vec![];
    for stage in rows(flow, "stages")? {
        let description = std::iter::once(&stage["description"])
            .chain(rows(stage, "deliverables")?)
            .chain(std::iter::once(&stage["acceptance"]))
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let assignee = stage["ownerRole"]
            .as_str()
            .map(|key| ids.get(key).ok_or("Invalid stage owner"))
            .transpose()?;
        stages.push(json!({"stage_id":stage["key"],"name":stage["name"],"description":description,"agent_id":assignee}));
    }
    Ok(stages)
}

async fn preflight(
    project: &Project<'_>,
    args: &Value,
    plan: &mut Plan<'_>,
) -> Result<Option<Assignments>, String> {
    let pending = plan.plan_agents(args)?;
    plan.assignment(&args["space"], true)?;
    let (assignments, matches) = match project {
        Project::Backend(context) => {
            let assignments = Assignments::backend(context).await?;
            plan.check_bindings(|id| assignments.agent_name(id).is_some())?;
            let mut matches = HashMap::new();
            if !pending.is_empty() {
                for agent in assignments.agents() {
                    let name = text_field(agent, "name")?.trim().to_lowercase();
                    if pending.contains(&name) {
                        matches
                            .entry(name)
                            .or_insert_with(Vec::new)
                            .push(text_field(agent, "id")?.to_owned());
                    }
                }
            }
            (assignments, matches)
        }
        Project::Device {
            runtime,
            project_id,
            ..
        } => {
            // A visible binding can outlive the source agent. Check the same
            // active project IDs that the role editor will accept on write.
            let ids = plan
                .bindings
                .values()
                .map(String::as_str)
                .collect::<Vec<_>>();
            let active = runtime
                .stand_in_store()
                .project_agent_names(project_id, &ids)
                .map_err(|error| error.to_string())?;
            plan.check_bindings(|id| active.contains_key(id))?;
            let mut local = runtime.get_project(project_id).map_err(|e| e.to_string())?;
            let provider = task_provider(&local).map_err(|e| e.to_string())?;
            if local.metadata["project_store"] != "backend"
                && matches!(
                    provider,
                    TaskProviderKind::Github
                        | TaskProviderKind::Gitlab
                        | TaskProviderKind::DingtalkAitable
                )
            {
                plan.external_local_board = Some(provider);
            }
            let assignments = Assignments::local(runtime, &mut local)?;
            let matches = runtime
                .stand_in_store()
                .project_agent_name_matches(project_id, &pending)
                .map_err(|error| error.to_string())?;
            (assignments, matches)
        }
    };
    plan.inspect_names(matches)?;
    plan.inspect_assignments(&assignments)?;
    // Only a fully bound cloud workflow can use the same catalog on write.
    // Newly created agents require a fresh roster, as do local version checks.
    Ok((pending.is_empty() && matches!(project, Project::Backend(_))).then_some(assignments))
}

pub(super) async fn run(
    project: &Project<'_>,
    name: &str,
    args: &Value,
    admit: impl FnOnce() -> Result<(), String>,
) -> Result<Value, String> {
    let locale = args["locale"].as_str().unwrap_or("zh-CN");
    if name == LIST {
        return list(locale);
    }
    let mut plan = Plan::select(args, locale)?;
    let draft = rules::task_assignment(&plan, matches!(project, Project::Backend(_)))?;
    let catalog = preflight(project, args, &mut plan).await?;
    if name == PREVIEW || !plan.conflicts.is_empty() {
        return Ok(plan.preview(draft));
    }
    admit()?;
    // Keep verified bindings after a partial failure. Never delete someone else's agents.
    match apply(project, &mut plan, &args["space"], catalog).await {
        Ok(assignment) => {
            let mut report = plan.report("configured");
            report["assignment_id"] = assignment["assignment_id"].clone();
            report["rule_drafts"] = rules::bind(draft, &plan, Some(&assignment["assignment_id"]));
            Ok(report)
        }
        Err(error) => {
            let mut report = plan.report("incomplete");
            report["error"] = json!(error);
            report["next_step"]=json!("Read list_project_agents and the lead's assignments before resuming with explicit agent_ids.");
            Ok(report)
        }
    }
}

async fn apply(
    project: &Project<'_>,
    plan: &mut Plan<'_>,
    space: &Value,
    catalog: Option<Assignments>,
) -> Result<Value, String> {
    for (key, agent) in &plan.creates {
        let created = project
            .invoke(
                "create_project_agent",
                &json!({"space":space,"agent":agent}),
            )
            .await?;
        plan.bindings
            .insert((*key).to_owned(), text_field(&created, "id")?.into());
    }
    let assignment = plan.assignment(space, false)?;
    let saved = match project {
        Project::Backend(context) => {
            project_team::configure_backend_roles(context, &assignment, catalog).await?
        }
        Project::Device { .. } => {
            project
                .invoke("configure_project_agent_roles", &assignment)
                .await?
        }
    };
    text_field(&saved, "assignment_id")?;
    Ok(saved)
}

#[cfg(test)]
#[tokio::test]
async fn external_local_board_preview_keeps_issue_rules_as_disabled_drafts() {
    use crate::task_runtime::LocalTaskStore;

    let directory = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap())
            .unwrap();
    let local = runtime
        .create_project(ProjectCreate {
            name: "External board".into(),
            project_key: Some("EXT".into()),
            description: String::new(),
            task_provider: TaskProviderKind::Github,
            provider_config: json!({"repository":"example/repo"}),
        })
        .unwrap();
    let project = Project::Device {
        runtime: &runtime,
        project_id: &local.id,
        user: Some(7),
    };
    let args = json!({
        "space":{"space_id":local.id,"project_store":"local","device_id":"test-device"},
        "template_id":"system/research-analysis"
    });
    let report = run(&project, PREVIEW, &args, || panic!("preview cannot write"))
        .await
        .unwrap();
    assert_eq!(
        report["issue_event_limit"]["code"],
        "local_automation_requires_native_board"
    );
    assert_eq!(report["rule_drafts"][0]["event_type"], "task.created");
    assert_eq!(report["rule_drafts"][0]["enabled"], false);
}

#[cfg(test)]
#[tokio::test]
async fn external_local_boards_allow_only_disabled_issue_creation_schedules() {
    use crate::task_runtime::LocalTaskStore;

    let directory = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap())
            .unwrap();
    for provider in ["github", "gitlab", "dingtalk_aitable"] {
        let local = runtime
            .create_project(
                serde_json::from_value(json!({"name":provider,"task_provider":provider})).unwrap(),
            )
            .unwrap();
        let project = Project::Device {
            runtime: &runtime,
            project_id: &local.id,
            user: Some(7),
        };
        let space = json!({"space_id":local.id,"project_store":"local","device_id":"test-device"});
        let args = json!({"space":space,"template_id":"system/research-analysis"});
        let preview = run(&project, PREVIEW, &args, || panic!("preview cannot write"))
            .await
            .unwrap();
        let limit = &preview["create_issue_schedule_limit"];
        assert_eq!(limit["code"], "local_automation_requires_native_board");
        assert_eq!(limit["task_provider"], provider);
        assert_eq!(limit["can_enable"], false);
        assert_eq!(limit["can_run_manually"], false);
        let applied = run(&project, APPLY, &args, || Ok(())).await.unwrap();
        assert_eq!(applied["status"], "configured", "{applied}");
        assert_eq!(&applied["create_issue_schedule_limit"], limit);
        assert_eq!(applied["rule_drafts"].as_array().unwrap().len(), 1);
        assert_eq!(applied["rule_drafts"][0]["event_type"], "task.created");
        for cron in ["0 9,21 * * *", "0 8 * * *", "0 8 * * 1"] {
            let create = json!({"space":space,"rule":{
                "name":format!("Report at {cron}"),"prompt":"Summarize recent updates",
                "trigger_type":"schedule","cron_expression":cron,"enabled":false,
                "event_config":{"execution_target":"create_issue"},
                "target_kind":"agent","target_id":applied["agent_ids"]["main-role-0"],
                "assignment_id":applied["assignment_id"]
            }});
            let saved = project
                .invoke("create_project_automation", &create)
                .await
                .unwrap();
            assert_eq!(saved["enabled"], false);
            let enable = json!({
                "space":space,"automation_id":saved["id"],"expected_version":saved["version"],
                "rule":{"enabled":true}
            });
            let error = project
                .invoke("update_project_automation", &enable)
                .await
                .unwrap_err();
            assert!(error.contains("local_automation_requires_native_board"));
            assert!(error.contains(provider) && error.contains("create_issue"));
        }
    }
}

#[cfg(test)]
#[tokio::test]
async fn prebound_cloud_template_reuses_the_catalog_and_surfaces_write_conflicts() {
    use axum::{http::StatusCode, routing::get, Json, Router};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let reads = Arc::new(AtomicUsize::new(0));
    let agents = reads.clone();
    let groups = reads.clone();
    let app = Router::new()
        .route(
            "/api/v1/cloud-projects/42/chat-agents",
            get(move || async move {
                agents.fetch_add(1, Ordering::Relaxed);
                Json(json!(["a", "b", "c"].map(|id| json!({
                    "id":id,"name":id,"canUse":true,"status":"active"
                }))))
            }),
        )
        .route(
            "/api/v1/cloud-projects/42/collaboration-groups",
            get(move || async move {
                groups.fetch_add(1, Ordering::Relaxed);
                Json(json!({"items":[]}))
            })
            .post(|| async { StatusCode::CONFLICT }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/api/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let project = Project::Backend(BackendToolContext {
        backend_url: &url,
        auth_token: "unit-token",
        project_id: "42",
        grant: None,
        collaboration_dispatcher: None,
        comment_origin: None,
    });
    let args = json!({
        "space":{"space_id":"42","project_store":"backend"},
        "locale":"en","template_id":"system/research-analysis",
        "agent_ids":{"main-role-0":"a","main-role-1":"b","main-role-2":"c"}
    });
    let result = run(&project, APPLY, &args, || Ok(())).await.unwrap();
    server.abort();
    assert_eq!(result["status"], "incomplete", "{result}");
    assert!(
        result["error"].as_str().unwrap().contains("409"),
        "{result}"
    );
    assert_eq!(reads.load(Ordering::Relaxed), 2);
}
