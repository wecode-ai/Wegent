// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Prepare the same portable template as the project editor. The template does
//! not grant access to a device, model, private history, or analytics account.
use super::*;
use std::collections::HashMap;
use std::sync::LazyLock;

mod rules;

pub(super) const PREVIEW: &str = "preview_project_iteration";
const CREATE: &str = "create_project_iteration";
const SOURCE: &str = include_str!("../../../../../shared/data/collaboration-templates.json");
const ENGLISH: &str =
    include_str!("../../../../../packages/collaboration/src/templates/builtins.en.json");

pub(super) fn handles(name: &str) -> bool {
    matches!(name, PREVIEW | CREATE)
}

pub(super) fn tools() -> Vec<Value> {
    let agent_id = json!({"type":"string","minLength":1});
    let resource_id = json!({"type":"integer","minimum":1,"maximum":9_007_199_254_740_991_i64});
    let input = json!({
        "type":"object","required":["space"],"additionalProperties":false,
        "properties":{
            "space":space_schema(),"locale":{"enum":["zh-CN","en"]},
            "posthog":{"type":"object","required":["project_id","dashboard_id"],"additionalProperties":false,
                "description":"Optional numeric IDs for the two analytics drafts. These are references on the project's authorized PostHog instance. They do not grant access. Never supply a token or a URL.",
                "properties":{"project_id":resource_id,"dashboard_id":resource_id}},
            "github":{"type":"object","additionalProperties":false,"required":["subscription_id","repository"],
                "description":"Optional existing same-project GitHub webhook and owner/repo for CI follow-up drafts. Never supply a URL or a token.",
                "properties":{"subscription_id":{"type":"string","minLength":1,"maxLength":128},
                    "repository":{"type":"string","minLength":3,"maxLength":256}}},
            "name_prefix":{"type":"string","maxLength":48,"description":"Prefix for new agent names. Defaults to the localized template title."},
            "agent_ids":{"type":"object","additionalProperties":false,
                "description":"Explicit existing project agent IDs. Matching names alone never select an agent.",
                "properties":{"product":agent_id,"engineering":agent_id,"testing":agent_id,"analytics":agent_id}}
        }
    });
    vec![
        tool(PREVIEW, "Preview the built-in Wework self-iteration workflow. Checks for conflicts and shows agent responsibilities, verification stages and project rule drafts. Makes no changes.", input.clone()),
        tool(CREATE, "Set up the Wework self-iteration workflow after checking preview_project_iteration. Creates only missing agents and configures the product lead's collaborators. Preserves existing agents, project leadership, board and rules. Inspect status before proceeding. Rules are drafts for create_project_automation after checking existing rules and execution bindings.",input)
    ]
}

fn load(input: &str) -> Value {
    serde_json::from_str::<Vec<Value>>(input)
        .expect("checked-in templates")
        .into_iter()
        .find(|template| {
            template["metadata"]["namespace"] == "system"
                && template["metadata"]["name"] == "wework-self-iteration"
        })
        .expect("built-in self-iteration template")["spec"]
        .take()
}

fn template(english: bool) -> &'static Value {
    static ZH: LazyLock<Value> = LazyLock::new(|| load(SOURCE));
    static EN: LazyLock<Value> = LazyLock::new(|| load(ENGLISH));
    if english {
        &EN
    } else {
        &ZH
    }
}

struct Plan<'a> {
    source: &'static Value,
    prefix: &'a str,
    bindings: BTreeMap<String, String>,
    creates: Vec<(&'static str, Value)>,
    conflicts: Vec<Value>,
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

impl<'a> Plan<'a> {
    fn from_catalog(args: &'a Value, catalog: &Value) -> Result<Self, String> {
        let spec = template(args["locale"] == "en");
        let mut plan = Self {
            source: &spec["resources"]["collaboration"],
            prefix: args["name_prefix"]
                .as_str()
                .unwrap_or(text_field(spec, "displayName")?)
                .trim(),
            bindings: BTreeMap::new(),
            creates: Vec::new(),
            conflicts: Vec::new(),
        };
        let mut by_id = HashMap::new();
        let mut by_name: HashMap<String, Vec<&str>> = HashMap::new();
        for agent in rows(catalog, "items")? {
            let id = text_field(agent, "id")?;
            by_id.insert(id, agent);
            by_name
                .entry(text_field(agent, "name")?.trim().to_lowercase())
                .or_default()
                .push(id);
        }
        let mut selected = HashSet::new();
        let create = project_tool_input("create_project_agent")?;
        for agent in rows(plan.source, "agents")? {
            let key = text_field(agent, "key")?;
            if let Some(id) = args["agent_ids"][key].as_str() {
                let existing = by_id.get(id).ok_or_else(|| {
                    format!("The selected {key} agent is unavailable in this project")
                })?;
                if !selected.insert(id)
                    || existing["can_use"] == false
                    || existing["status"].as_str().is_some_and(|s| s != "active")
                {
                    return Err("Choose a separate available project agent for each role".into());
                }
                plan.bindings.insert(key.into(), id.into());
                continue;
            }
            let name = plan.name(text_field(agent, "name")?);
            if let Some(ids) = by_name.get(&name.to_lowercase()) {
                plan.conflicts
                    .push(json!({"role":key,"name":name,"existing_agent_ids":ids}));
            }
            let resource = json!({
                    "name":name,"runtime":agent["runtime"],"system_prompt":agent["systemPrompt"],
                    "capability_description":agent["capabilityDescription"],
                    "execution_mode":agent["executionMode"].as_str().unwrap_or("auto"),
                    "workspace_policy":agent["workspacePolicy"].as_str().unwrap_or("project")
            });
            batch::validate(&create["properties"]["agent"], &resource)?;
            plan.creates.push((key, resource));
        }
        Ok(plan)
    }

    fn name(&self, base: &str) -> String {
        if self.prefix.is_empty() {
            base.to_owned()
        } else {
            format!("{} · {base}", self.prefix)
        }
    }

    fn workflow(&self) -> Result<&'static Value, String> {
        rows(self.source, "groups")?
            .iter()
            .find(|item| item["key"] == "main")
            .ok_or_else(|| "Missing lead workflow".into())
    }

    fn assignment(&self, space: &Value) -> Result<Value, String> {
        let flow = self.workflow()?;
        let mut roles = Vec::new();
        let mut lead = None;
        let mut ids = HashMap::new();
        for role in rows(flow, "roles")? {
            let key = text_field(role, "key")?;
            let agent_key = text_field(role, "agentKey")?;
            let id = self
                .bindings
                .get(agent_key)
                .ok_or("Missing agent binding")?;
            ids.insert(key, id);
            if flow["leaderRole"] == key {
                lead = Some((id, &role["responsibility"]));
            } else {
                roles.push(json!({"name":role["name"],"responsibility":role["responsibility"],"agent_id":id}));
            }
        }
        let (leader, duty) = lead.ok_or("Missing product lead")?;
        let mut stages = Vec::new();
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
        Ok(json!({
            "space":space,"expected_version":0,"agent_id":leader,"leader_responsibility":duty,
            "name":self.name(text_field(flow,"name")?),"description":flow["description"],
            "instructions":flow["instructions"],"required_tags":flow["executionRequirements"]["requiredTags"],
            "roles":roles,"stages":stages
        }))
    }

    fn report(&self, status: &str) -> Value {
        json!({"status":status,"agent_ids":self.bindings,"conflicts":self.conflicts,
            "rules_enabled":false})
    }
}

fn project_tool_input(name: &str) -> Result<&'static Value, String> {
    super::tools()
        .iter()
        .find(|tool| tool["name"] == name)
        .map(|tool| &tool["inputSchema"])
        .ok_or_else(|| format!("Missing project capability {name}"))
}

pub(super) async fn run(
    project: &Project<'_>,
    name: &str,
    args: &Value,
    admit: impl FnOnce() -> Result<(), String>,
) -> Result<Value, String> {
    rules::check_source(project, args).await?;
    let catalog = project
        .invoke("list_project_agents", &json!({"space":args["space"]}))
        .await?;
    let mut plan = Plan::from_catalog(args, &catalog)?;
    if let Some(id) = plan.bindings.get("product") {
        let details = project
            .invoke(
                "list_project_agents",
                &json!({"space":args["space"],"agent_id":id}),
            )
            .await?;
        if !rows(&details["items"][0], "assignments")?.is_empty() {
            plan.conflicts
                .push(json!({"role":"product","agent_id":id,"reason":"already_has_collaborators"}));
        }
    }
    if name == PREVIEW || !plan.conflicts.is_empty() {
        let mut report = plan.report(if plan.conflicts.is_empty() {
            "preview"
        } else {
            "conflict"
        });
        report["new_agents"]=json!(plan.creates.iter().map(|(role,agent)|json!({"role":role,"name":agent["name"],"responsibility":agent["capability_description"]})).collect::<Vec<_>>());
        report["stages"] = plan.workflow()?["stages"].clone();
        report["instructions"] = plan.workflow()?["instructions"].clone();
        report["rule_drafts"] = rules::drafts(args, &plan, None);
        return Ok(report);
    }
    admit()?;
    // Never compensate a partial failure by deleting an agent. Return the verified
    // bindings so the next preview can resume without guessing ownership by name.
    match apply(project, &mut plan, &args["space"]).await {
        Ok(assignment) => {
            let mut report = plan.report("configured");
            report["assignment_id"] = assignment["assignment_id"].clone();
            report["rule_drafts"] = rules::drafts(args, &plan, Some(&assignment["assignment_id"]));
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

async fn apply(project: &Project<'_>, plan: &mut Plan<'_>, space: &Value) -> Result<Value, String> {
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
    let assignment = plan.assignment(space)?;
    batch::validate(
        project_tool_input("configure_project_agent_roles")?,
        &assignment,
    )?;
    let saved = project
        .invoke("configure_project_agent_roles", &assignment)
        .await?;
    text_field(&saved, "assignment_id")?;
    Ok(saved)
}
