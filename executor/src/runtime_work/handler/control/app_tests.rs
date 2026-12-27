use super::tests::{context_for_device, seed, EnvGuard};
use super::*;
use crate::task_runtime::mcp::{handle_request_with_context, SpaceMcpRequestContext};
use crate::task_runtime::{LocalTaskStore, TaskRuntime};

// Interaction tests resolve their handler through the process-wide device registry.
const DEVICE: &str = "control-interaction-test-device";

async fn rpc(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    method: &str,
    params: Value,
) -> Value {
    handle_request_with_context(
        runtime,
        &json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}),
        context,
    )
    .await
    .unwrap()
    .into_value()
}

async fn tool(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    name: &str,
    args: Value,
) -> Value {
    let response = rpc(
        runtime,
        context,
        "tools/call",
        json!({"name":name,"arguments":args}),
    )
    .await;
    assert_eq!(response["result"]["isError"], false, "{response}");
    if name != "present_interaction" && name != "invoke_capability" {
        assert!(
            response["result"].pointer("/_meta/ui").is_none(),
            "Direct tool execution unexpectedly created an interaction: {name}"
        );
    }
    let value = response["result"]["structuredContent"].clone();
    crate::workbench_control::assert_output_contract(name, &value);
    value
}

#[test]
fn every_interaction_capability_shares_discovery_and_business_contracts() {
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let _sidebar_home = EnvGuard::set("CODEX_HOME", root.path().to_str().unwrap());
            let _codex_home = EnvGuard::set("WEGENT_CODEX_HOME", root.path().to_str().unwrap());
            let _claude_home = EnvGuard::set("WEGENT_CLAUDE_HOME", root.path().to_str().unwrap());
            let (event_tx, _) = tokio::sync::broadcast::channel(8);
            let handler = RuntimeWorkRpcHandler::with_event_sender(DEVICE, "/bin/false", event_tx.clone());
            seed(&handler, "caller");
            let mut target = seed(&handler, "candidate");
            target.thread_id = None;
            handler.store.upsert_task(target);
            let runtime =
                TaskRuntime::new(LocalTaskStore::open(root.path().join("contracts.sqlite")).unwrap())
                    .unwrap();
            let context = SpaceMcpRequestContext::control(context_for_device(DEVICE, "caller"));
            let discovered = tool(&runtime, &context, "list_capabilities", json!({})).await;
            let definitions = discovered["capabilities"].as_array().unwrap();
            let names: Vec<_> = definitions
                .iter()
                .filter(|definition| definition["name"] != "present_interaction")
                .map(|definition| definition["name"].clone())
                .collect();
            let opened = rpc(&runtime, &context, "tools/call", json!({"name":"present_interaction","arguments":{
                "title":"All Wework capabilities","html":"<section>Generated interaction</section>","tools":names
            }})).await;
            let bound = opened["result"]["_meta"]["ui"]["tools"].as_array().unwrap();
            assert_eq!(bound.len(), definitions.len() - 1);
            for definition in definitions {
                let name = definition["name"].as_str().unwrap();
                let described = tool(
                    &runtime,
                    &context,
                    "describe_capability",
                    json!({"name":name}),
                )
                .await;
                assert_eq!(&described, definition);
                assert!(
                    definition["outputSchema"]["properties"].is_object(),
                    "{name} lacks public result fields"
                );
                assert!(
                    !definition["outputSchema"]["required"]
                        .as_array()
                        .unwrap()
                        .is_empty(),
                    "{name} lacks a required result"
                );
                if name != "present_interaction" {
                    assert_eq!(
                        bound.iter().find(|tool| tool["name"] == name).unwrap(),
                        definition
                    );
                }
            }
            let current = tool(&runtime, &context, "get_control_context", json!({})).await;
            assert_eq!(current["device_id"], DEVICE);
            let address = json!({"conversation_id":crate::workbench_control::conversation_id(DEVICE,"candidate")});
            let renamed = tool(
                &runtime,
                &context,
                "rename_conversation",
                json!({"conversation_id":address["conversation_id"],"title":"Selectable candidate"}),
            )
            .await;
            assert_eq!(renamed["accepted"], true);
            let listed = tool(
                &runtime,
                &context,
                "list_conversations",
                json!({"scope":"current_device","include_archived":true}),
            )
            .await;
            assert!(
                listed["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["name"] == "Selectable candidate"),
                "{listed}"
            );
            let fetched = tool(&runtime, &context, "get_conversation", address.clone()).await;
            assert_eq!(fetched["title"], "Selectable candidate");
            let bound_pr = tool(&runtime, &context, "bind_change_request", json!({"conversation_id":address["conversation_id"],"url":"https://github.com/acme/project/pull/42"})).await;
            assert_eq!(bound_pr["conversation_id"], address["conversation_id"]);
            let found = tool(
                &runtime,
                &context,
                "find_conversations_by_change_request",
                json!({"url":"https://github.com/acme/project/pull/42"}),
            )
            .await;
            assert_eq!(found["resolution"], "unique");
            for name in [
                "get_runtime_settings",
                "get_runtime_capacity",
                "list_models",
            ] {
                tool(&runtime, &context, name, json!({})).await;
            }
            let limits = tool(&runtime,&context,"update_workbench_settings",json!({"scope":"runtime","patch":{"maxConcurrentAgentTasks":3}})).await;
            assert_eq!(limits["settings"],handler.get_runtime_settings().await.unwrap());
            let project=handler.upsert_local_project(json!({
                "projectKey":"settings-test","name":"Test","roots":[root.path()],
                "aiSettings":{"instructions":"initial","modelSelection":{"modelName":"model","options":{"api_key":"private-secret","effort":"high"}},"plugins":[{"id":"preserved"}]}
            })).await.unwrap();
            let target=&project["projectKey"];
            let mut edit=json!({
                "projectKey":target,"name":"Test","roots":[root.path()],
                "expectedProject":{"name":"Test","roots":["stale"]},
                "defaultProjectSpace":null
            });
            assert!(handler.upsert_local_project(edit.clone()).await.unwrap_err().message.contains("Project changed"));
            edit["expectedProject"]["roots"]=json!([root.path()]);
            handler.upsert_local_project(edit).await.unwrap();
            let changed=tool(&runtime,&context,"update_workbench_settings",json!({
                "scope":"project","target":target,"patch":{"instructions":"revised"}
            })).await;
            let read=tool(&runtime,&context,"get_workbench_settings",json!({"scope":"project","target":target})).await;
            assert_eq!(read["settings"]["instructions"],"revised");
            assert_eq!(read["settings"]["modelSelection"]["modelName"],"model");
            assert_eq!(read["settings"]["modelSelection"]["options"],json!({"effort":"high"}));
            assert_eq!(changed,read);
            let index=CodexGlobalProjectIndex::load();
            let saved=index.project_for_key("settings-test").unwrap();
            assert_eq!(saved.ai_settings.as_ref().unwrap()["plugins"][0]["id"],"preserved");
            for (scope,id) in [("task_sidebar",&current["conversation_id"]),("project_sidebar",target)] {
                for pinned in [true,false]{
                    let write=tool(&runtime,&context,"update_workbench_settings",json!({"scope":scope,"target":id,"patch":{"pinned":pinned}})).await;
                    let saved=tool(&runtime,&context,"get_workbench_settings",json!({"scope":scope,"target":id})).await;
                    assert_eq!(saved["settings"]["pinned"],pinned);
                    assert_eq!(write,saved);
                }
            }
            // Manual sorting must never assign either conversation to the project.
            let other=tempfile::tempdir().unwrap();
            handler.upsert_local_project(json!({"projectKey":"other","name":"Other","roots":[other.path()]})).await.unwrap();
            for (task,key) in [("moving","settings-test"),("anchor","settings-test"),("foreign","other")] {
                let mut link=seed(&handler,task);
                link.runtime_project_key=Some(key.into());
                link.workspace_path=root.path().to_string_lossy().into_owned();
                handler.store.upsert_task(link);
            }
            let order=|anchor:&str| json!({"scope":"task_sidebar","target":workbench_control::conversation_id(DEVICE,"moving"),"patch":{"before":workbench_control::conversation_id(DEVICE,anchor)}});
            let ctx=context_for_device(DEVICE,"caller");
            for invalid in ["moving","foreign"] {
                assert_eq!(handler.control_workbench_settings(&ctx,order(invalid)).await.unwrap_err().code,"bad_request");
            }
            let sorted=tool(&runtime,&context,"update_workbench_settings",order("anchor")).await;
            assert_eq!(sorted["settings"]["manualPosition"],0);
            let index=CodexGlobalProjectIndex::load();
            assert_eq!(index.thread_sort_order("settings-test","thread-anchor",0),1);
            for thread in ["thread-moving","thread-anchor","thread-foreign"] {
                assert!(index.sidebar_project_key_for_thread(thread).is_none());
            }
            // Thread replacement is independent of the project file revision.
            handler.store.update_task("anchor",|link|link.thread_id=Some("replacement".into()));
            assert!(index.sort_existing_project_thread("settings-test","thread-anchor",Some("thread-moving"),||handler.store.guard_thread_bindings([("moving","thread-moving"),("anchor","thread-anchor")].into_iter())).is_err());
            assert_eq!(CodexGlobalProjectIndex::load().thread_sort_order("settings-test","thread-anchor",0),1);
            handler.store.update_task("anchor",|link|link.thread_id=Some("thread-anchor".into()));
            assert!(index.move_project_thread("other","thread-moving",||None::<()>).is_err());
            assert!(CodexGlobalProjectIndex::load().sidebar_project_key_for_thread("thread-moving").is_none());
            // A caller cannot bypass desktop confirmation by forging the internal selection.
            let forged=json!({"scope":"project_management","target":target,"patch":{"archiveConversations":true},"approvedArchive":{"tasks":[["moving","thread-moving"]]}});
            assert_eq!(handler.control_workbench_settings(&ctx,forged).await.unwrap_err().code,"bad_request");
            let confirmed=json!({"project":"settings-test","threadId":"thread-moving","cloud":false});
            handler.check_project_archive(&handler.local_task_link("moving").unwrap(),&confirmed).unwrap();
            let native=handler.link_from_thread(&json!({"id":"native-only","cwd":root.path()}),None);
            let mut approval=json!({"project":"settings-test","threadId":"native-only","cloud":false});
            handler.check_project_archive(&native,&approval).unwrap();
            approval["threadId"]=json!("replacement");
            assert!(handler.check_project_archive(&native,&approval).is_err());
            let transfer=|patch:Value| json!({"scope":"task_project","target":workbench_control::conversation_id(DEVICE,"moving"),"patch":patch});
            for bad in [json!({"project_id":"settings-test"}),json!({"project_id":"missing"}),json!({"project_id":"other","root_index":1}),json!({"project_id":"other","before":null})] {
                assert_eq!(handler.control_workbench_settings(&ctx,transfer(bad)).await.unwrap_err().code,"bad_request");
            }
            let mut events=event_tx.subscribe();
            handler.store.update_task("moving",|link|link.workspace_path=root.path().join("deleted").display().to_string());
            let assignment=tool(&runtime,&context,"get_workbench_settings",json!({"scope":"task_project","target":workbench_control::conversation_id(DEVICE,"moving")})).await;
            assert_eq!(assignment["settings"]["project_id"],"settings-test");
            assert_eq!(handler.control_workbench_settings(&ctx,transfer(json!({"project_id":"other"}))).await.unwrap_err().code,"bad_request");
            assert!(events.is_empty());
            handler.store.update_task("moving",|link|link.workspace_path=root.path().display().to_string());
            let changed=tool(&runtime,&context,"update_workbench_settings",transfer(json!({"project_id":"other"}))).await;
            assert_eq!(changed["settings"]["project_id"],"other");
            assert!(handler.check_project_archive(&handler.local_task_link("moving").unwrap(),&confirmed).is_err());
            let event=events.try_recv().unwrap();
            assert_eq!(event["event"],"runtime.work.changed");
            assert_eq!(event["payload"]["deviceId"],DEVICE);
            assert_eq!(event["payload"]["taskId"],"moving");
            let index=CodexGlobalProjectIndex::load();
            assert_eq!(index.sidebar_project_key_for_thread("thread-moving"),Some("other"));
            assert!(index.sidebar_project_key_for_thread("thread-anchor").is_none());
            assert!(index.sidebar_project_key_for_thread("thread-foreign").is_none());
            let returned=tool(&runtime,&context,"update_workbench_settings",transfer(json!({"project_id":"settings-test"}))).await;
            assert_eq!(returned["settings"]["project_id"],"settings-test");
            let index=CodexGlobalProjectIndex::load();
            use crate::runtime_work::codex_global_state as sidebar;
            sidebar::reorder_codex_global_project_thread("other","thread-anchor",None,true).unwrap();
            assert!(index.sort_existing_project_thread("settings-test","thread-moving",Some("thread-anchor"),||Some(())).is_err());
            sidebar::set_codex_global_project_pinned("settings-test",true,None).unwrap();
            let pinned=CodexGlobalProjectIndex::load();
            sidebar::set_codex_global_project_pinned("settings-test",false,None).unwrap();
            assert!(pinned.sort_existing_project(pinned.project_for_key("settings-test").unwrap(),None).is_err());
            assert!(!CodexGlobalProjectIndex::load().project_for_key("settings-test").unwrap().pinned);
            let marker=json!({"kind":"emoji","emoji":"🌲"});
            crate::runtime_work::codex_global_state::set_codex_global_project_appearance("settings-test",Some(json!({"marker":marker,"color":1}))).unwrap();
            for color in [Value::Null, json!("green"), Value::Null]{
                let result=tool(&runtime,&context,"update_workbench_settings",json!({"scope":"project_sidebar","target":target,"patch":{"color":color}})).await;
                assert_eq!(result["settings"]["color"],color);
                let index=CodexGlobalProjectIndex::load();
                let appearance=index.project_for_key("settings-test").unwrap().appearance.as_ref().unwrap();
                assert_eq!(appearance["marker"],marker);
                assert_eq!(appearance.get("color"),color.as_str().map(|_|&color));
            }
            let moved=tool(&runtime,&context,"update_workbench_settings",json!({"scope":"project_sidebar","target":target,"patch":{"before":"other"}})).await;
            assert_eq!(moved["settings"]["position"],0);
            let hooks=tool(&runtime,&context,"get_workbench_settings",json!({"scope":"hook"})).await;
            assert!(hooks["settings"]["items"].is_array());
            let supervisor = tool(
                &runtime,
                &context,
                "get_conversation_supervisor",
                address.clone(),
            )
            .await;
            assert!(supervisor["supervisor"].is_null());
            assert_eq!(handler.control_operation(&ctx,"run_conversation_supervisor_now",address.clone()).await.unwrap_err().code,"bad_request");
            let original=handler.store.get_task("candidate").unwrap();
            let binding=json!({"taskId":"candidate","runtime":original.runtime,"workspacePath":original.workspace_path,"threadId":original.thread_id,"expiresAt":now_ms()+60000});
            let mut completed=original.clone();
            completed.status="completed".into();
            handler.validate_supervisor_target(&completed,&binding,false).unwrap();
            let mut replacement=original.clone();
            replacement.thread_id=Some("replacement".into());
            let changed_origin=|origin:Value|{
                let mut changed=original.clone();
                changed.runtime_handle=json!({"origin":origin});
                changed
            };
            for changed in [
                replacement,
                changed_origin(json!({"projectStore":"cloud"})),
                changed_origin(json!({"type":"connection_work"})),
                changed_origin(json!({"type":"issue_dispatch","projectStore":"local","loopItemId":"issue","humanAssignmentId":"human","cloudProjectId":"project"})),
            ]{
                handler.store.upsert_task(changed);
                let goal_control=GoalControl { context:&ctx,binding:binding.clone() };
                let request=json!({"taskId":"candidate","objective":"Do not apply","status":"paused"});
                assert_eq!(handler.set_task_goal_checked(request,Some(goal_control)).await.unwrap_err().code,"permission_denied");
                let stale=json!({"taskId":"candidate","expectedSupervisorTarget":binding});
                assert_eq!(handler.set_task_supervisor(stale.clone()).await.unwrap_err().code,"permission_denied");
                assert_eq!(handler.run_task_supervisor_now(stale).await.unwrap_err().code,"permission_denied");
                assert!(handler.store.get_task("candidate").unwrap().supervisor.is_none());
            }
            handler.store.upsert_task(original);
            tool(
                &runtime,
                &context,
                "clear_conversation_supervisor",
                address.clone(),
            )
            .await;
            let mut target = handler.store.get_task("candidate").unwrap();
            target.runtime = "acp".into();
            handler.store.upsert_task(target.clone());
            let mut set_goal = address.clone();
            set_goal["objective"] = json!("Review the patch");
            set_goal["status"] = json!("paused");
            set_goal["token_budget"] = json!(500);
            assert_eq!(handler.control_operation(&ctx,"set_conversation_goal",set_goal.clone()).await.unwrap_err().code,"bad_request");
            target.runtime = "claude_code".into();
            handler.store.upsert_task(target);
            let goal = tool(&runtime, &context, "get_conversation_goal", address.clone()).await;
            assert!(goal["goal"].is_null());
            let saved=tool(&runtime,&context,"set_conversation_goal",set_goal).await;
            assert_eq!(saved["accepted"],true);
            let read=tool(&runtime,&context,"get_conversation_goal",address.clone()).await;
            assert_eq!(read["goal"]["objective"],"Review the patch");
            assert_eq!(read["goal"]["status"],"paused");
            assert_eq!(read["goal"]["tokenBudget"],500);
            tool(&runtime, &context, "clear_conversation_goal", address).await;
            let reloaded = RuntimeWorkRpcHandler::new(DEVICE, "/bin/false");
            assert_eq!(
                reloaded.store.get_task("candidate").unwrap().title,
                "Selectable candidate"
            );
        });
}

#[test]
fn generated_interaction_uses_existing_operations_and_real_persistence() {
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let handler = RuntimeWorkRpcHandler::new(DEVICE, "/bin/false");
            seed(&handler, "app-caller");
            let runtime =
                TaskRuntime::new(LocalTaskStore::open(root.path().join("app.sqlite")).unwrap()).unwrap();
            let context = SpaceMcpRequestContext::control(context_for_device(DEVICE, "app-caller"));
            let initialized = rpc(&runtime, &context, "initialize", json!({})).await;
            assert!(initialized["result"]["capabilities"]["resources"].is_object());
            assert_eq!(
                initialized["result"]["instructions"],
                crate::workbench_control::INSTRUCTIONS
            );
            let resources = rpc(&runtime, &context, "resources/list", json!({})).await;
            let uri = resources["result"]["resources"][0]["uri"].as_str().unwrap();
            let resource = rpc(&runtime, &context, "resources/read", json!({"uri":uri})).await;
            assert_eq!(
                resource["result"]["contents"][0]["mimeType"],
                "text/html;profile=mcp-app"
            );
            let tools = rpc(&runtime, &context, "tools/list", json!({})).await;
            let list = tools["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == "present_interaction")
                .unwrap();
            assert_eq!(list["_meta"]["ui"]["resourceUri"], uri);
            assert_eq!(list["annotations"]["readOnlyHint"], true);
            let html = "<section id=generated><button data-testid=create>Create</button><script>const api = window.wework</script></section>";
            let opened = rpc(&runtime, &context, "tools/call", json!({"name":"present_interaction","arguments":{
                "title":"Generated workflow","html":html,"tools":["create_automation","list_conversations"]
            }})).await;
            assert_eq!(opened["result"]["isError"], false);
            assert_eq!(
                opened["result"]["structuredContent"],
                json!({"title":"Generated workflow"})
            );
            assert!(!opened["result"]["content"].to_string().contains("<section"));
            assert_eq!(opened["result"]["_meta"]["ui"]["html"], html);
            let bound = opened["result"]["_meta"]["ui"]["tools"].as_array().unwrap();
            assert_eq!(bound.len(), 2);
            assert!(bound
                .iter()
                .any(|tool| tool["name"] == "list_conversations"));
            let wrapped = rpc(&runtime, &context, "tools/call", json!({"name":"invoke_capability","arguments":{
                "name":"present_interaction","arguments":{"title":"Navigation","html":"<button>Open</button>","tools":[]}
            }})).await;
            assert_eq!(wrapped["result"]["isError"], false);
            assert_eq!(wrapped["result"]["_meta"]["ui"]["resourceUri"], uri);
            assert!(
                tool(&runtime, &context, "list_automations", json!({})).await["items"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
            let invalid_binding = rpc(
                &runtime,
                &context,
                "tools/call",
                json!({"name":"present_interaction","arguments":{"title":"Invalid","html":html,"tools":["invented_tool"]}}),
            )
            .await;
            assert_eq!(invalid_binding["result"]["isError"], true);
            let created = tool(&runtime, &context, "create_automation", json!({"name":"App schedule","prompt":"Check my work","schedule":{"type":"interval","value":2,"unit":"hours"},"timezone":"Asia/Shanghai","enabled":false})).await;
            let definitions = tools["result"]["tools"].as_array().unwrap();
            let create_schema = &definitions
                .iter()
                .find(|tool| tool["name"] == "create_automation")
                .unwrap()["outputSchema"];
            assert_eq!(create_schema["required"], json!(["automation"]));
            for field in create_schema["properties"]["automation"]["required"]
                .as_array()
                .unwrap()
            {
                assert!(
                    !created["automation"][field.as_str().unwrap()].is_null(),
                    "Missing declared result field: {field}"
                );
            }
            let id = created["automation"]["id"].as_str().unwrap();
            let persisted = handler.automation_store.get(id).unwrap();
            assert_eq!(persisted.task_request["sourceTaskId"], "app-caller");
            assert!(!created.to_string().contains("private-secret"));
            assert!(created["automation"].get("taskPayload").is_none());
            let listed = tool(&runtime, &context, "list_automations", json!({})).await;
            let list_schema = &definitions
                .iter()
                .find(|tool| tool["name"] == "list_automations")
                .unwrap()["outputSchema"];
            assert_eq!(list_schema["required"], json!(["items"]));
            assert_eq!(
                list_schema["properties"]["items"]["items"],
                create_schema["properties"]["automation"]
            );
            assert_eq!(listed["items"][0]["id"], id);
            let updated = tool(
                &runtime,
                &context,
                "update_automation",
                json!({"automation_id":id,"version":1,"name":"Edited in app"}),
            )
            .await;
            assert_eq!(updated["automation"]["version"], 2);
            let stale = rpc(&runtime, &context, "tools/call", json!({"name":"update_automation","arguments":{"automation_id":id,"version":1,"name":"Stale"}})).await;
            assert_eq!(stale["result"]["isError"], true);
            assert!(stale["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("conflict"));
            let enabled = tool(
                &runtime,
                &context,
                "toggle_automation",
                json!({"automation_id":id,"enabled":true}),
            )
            .await;
            assert_eq!(enabled["automation"]["enabled"], true);
            assert!(enabled["automation"]["nextRunAt"].is_string());
            let reloaded = RuntimeWorkRpcHandler::new(DEVICE, "/bin/false");
            assert_eq!(
                reloaded.automation_store.get(id).unwrap().name,
                "Edited in app"
            );
            let runs = tool(
                &runtime,
                &context,
                "list_automation_runs",
                json!({"automation_id":id}),
            )
            .await;
            assert_eq!(runs["items"], json!([]));
            let deleted = tool(
                &runtime,
                &context,
                "delete_automation",
                json!({"automation_id":id}),
            )
            .await;
            assert_eq!(deleted["deleted"], true);
            assert!(reloaded.automation_store.get(id).is_none());
        });
}

#[tokio::test]
async fn generated_interaction_resources_do_not_cross_mcp_surfaces_or_accept_arbitrary_paths() {
    let root = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap()).unwrap();
    let personal = SpaceMcpRequestContext::control(context_for_device(DEVICE, "source"));
    for uri in [
        "file:///etc/passwd",
        "ui://wework-control/../interaction.html",
        "ui://another/app.html",
    ] {
        let response = rpc(&runtime, &personal, "resources/read", json!({"uri":uri})).await;
        assert_eq!(response["error"]["code"], -32602);
    }
    let project = SpaceMcpRequestContext::default();
    let initialized = rpc(&runtime, &project, "initialize", json!({})).await;
    assert!(initialized["result"]["capabilities"]
        .get("resources")
        .is_none());
    assert!(initialized["result"].get("instructions").is_none());
    assert_eq!(
        rpc(&runtime, &project, "resources/list", json!({})).await["error"]["code"],
        -32601
    );
}

#[cfg(unix)]
#[test]
fn generated_interaction_restore_uses_native_unarchive_and_preserves_failures() {
    use std::os::unix::fs::PermissionsExt;

    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let _codex_home = EnvGuard::set("WEGENT_CODEX_HOME", root.path().to_str().unwrap());
            let binary = root.path().join("codex-restore.sh");
            let log = root.path().join("requests.jsonl");
            fs::write(&binary, crate::test_env::with_codex_bundled_catalog(&format!(r#"#!/bin/sh
        while IFS= read -r line; do
          printf '%s\n' "$line" >> '{}'
          id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
          [ -n "$id" ] || continue
          case "$line" in
            *'"method":"thread/unarchive"'*'"threadId":"thread-rejected"'*)
              printf '{{"id":%s,"error":{{"code":-32600,"message":"Native restoration failed"}}}}\n' "$id" ;;
            *) printf '{{"id":%s,"result":{{}}}}\n' "$id" ;;
          esac
        done
        "#, log.display()))).unwrap();
            fs::set_permissions(&binary, fs::Permissions::from_mode(0o755)).unwrap();
            let (event_tx, mut event_rx) = broadcast::channel(8);
            let handler = RuntimeWorkRpcHandler::with_event_sender(
                DEVICE,
                binary.to_str().unwrap(),
                event_tx,
            );
            seed(&handler, "caller");
            for task in ["archived", "rejected", "restricted"] {
                let mut link = seed(&handler, task);
                link.workspace_path = root.path().display().to_string();
                link.status = "archived".into();
                link.continuable = false;
                if task == "restricted" {
                    link.runtime_handle["origin"] = json!({"dispatchRole":"executor"});
                }
                handler.store.upsert_task(link);
            }
            let context = context_for_device(DEVICE, "caller");
            let args = |device: &str, task: &str| json!({"conversation_id":crate::workbench_control::conversation_id(device,task)});
            let restored = crate::workbench_control::call(
                &context,
                "unarchive_conversation",
                args(DEVICE, "archived"),
            )
            .await;
            assert_eq!(restored["isError"], false, "{restored}");
            crate::workbench_control::assert_output_contract(
                "unarchive_conversation",
                &restored["structuredContent"],
            );
            assert_eq!(restored["structuredContent"]["accepted"], true);
            let changed = std::iter::from_fn(|| event_rx.try_recv().ok())
                .find(|event| event["event"] == "runtime.work.changed")
                .unwrap();
            assert_eq!(changed["payload"]["taskId"], "archived");
            assert_eq!(changed["payload"]["data"]["archived"], false);
            let reloaded = RuntimeWorkRpcHandler::new(DEVICE, "/bin/false");
            let link = reloaded.store.get_task("archived").unwrap();
            assert_eq!(link.status, "active");
            assert!(link.continuable);
            assert_eq!(link.thread_id.as_deref(), Some("thread-archived"));

            let failed = handler
                .control_operation(
                    &context,
                    "unarchive_conversation",
                    args(DEVICE, "rejected"),
                )
                .await
                .unwrap();
            assert_eq!(failed["accepted"], false);
            assert!(failed.to_string().contains("Native restoration failed"));
            assert_eq!(
                handler.store.get_task("rejected").unwrap().status,
                "archived"
            );
            assert!(!std::iter::from_fn(|| event_rx.try_recv().ok())
                .any(|event| event["event"] == "runtime.work.changed"));
            for (device, task, code) in [
                (DEVICE, "restricted", "permission_denied"),
                ("other-device", "archived", "wrong_device"),
            ] {
                let error = handler
                    .control_operation(&context, "unarchive_conversation", args(device, task))
                    .await
                    .unwrap_err();
                assert_eq!(error.code, code);
            }
            handler.codex_app_server.restart().await;
            let calls: Vec<Value> = fs::read_to_string(log)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let mutations: Vec<_> = calls
                .iter()
                .filter(|call| call["method"] == "thread/unarchive")
                .collect();
            assert_eq!(mutations.len(), 2);
            assert_eq!(mutations[0]["params"]["threadId"], "thread-archived");
            assert_eq!(mutations[1]["params"]["threadId"], "thread-rejected");
            assert!(!calls.iter().any(|call| matches!(
                call["method"].as_str(),
                Some("thread/resume" | "turn/start")
            )));
        });
}

#[test]
fn late_goal_denial_releases_prepared_route_without_native_mutation() {
    let _guard = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let path = home.path().to_str().unwrap();
    let _env = EnvGuard::home(path);
    let _codex = EnvGuard::set("CODEX_HOME", path);
    let _executor_codex = EnvGuard::set("WEGENT_CODEX_HOME", path);
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            check_late_goal_denial(false).await;
            check_late_goal_denial(true).await;
        });
}

async fn check_late_goal_denial(native_activation: bool) {
    use crate::runtime_work::handler::tests::{
        install_native_history, isolated_runtime_work_handler,
    };
    use std::{fs, time::Duration};
    let (mut handler, root) = isolated_runtime_work_handler("late-goal-denial");
    seed(&handler, "caller");
    let mut target = seed(&handler, "task-1");
    let thread = "22222222-2222-4222-8222-222222222222";
    target.thread_id = Some(thread.into());
    target.goal_status = Some("paused".into());
    let request = ExecutionRequest {
        task_id: "task-1".into(),
        subtask_id: "request-1".into(),
        model_config: json!({"model_id":"goal-route-model","base_url":"http://synthetic.invalid/v1","api_key":"synthetic-key"}),
        ..Default::default()
    };
    store_runtime_execution_request(&mut target.runtime_handle, &request);
    handler.store.upsert_task(target);
    handler.retain_runtime_model_config("task-1", &request.model_config);
    install_native_history(&mut handler, &root, vec![], None);
    fs::write(root.join("thread_resume.defer"), "").unwrap();
    let writer = handler.clone();
    let action = tokio::spawn(async move {
        let ctx = context_for_device(&writer.device_id, "caller");
        let args = json!({"conversation_id":workbench_control::conversation_id(&writer.device_id,"task-1"),"objective":"Must not apply"});
        writer
            .control_operation(&ctx, "set_conversation_goal", args)
            .await
    });
    let resume = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(entry) = fs::read_to_string(root.join("requests.jsonl"))
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|entry| entry["method"] == "thread/resume")
            {
                break entry;
            }
            assert!(!action.is_finished(), "Goal ended before resume");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("Goal must reach thread/resume");
    let retained = || {
        handler.thread_event_routing.lock().unwrap().routes[thread]
            .goal_model_route
            .is_some()
    };
    assert!(retained());
    if native_activation {
        handler.route_codex_notification(json!({"method":"thread/goal/updated",
            "params":{"threadId":thread,"goal":{"status":"active"}}}));
        assert_eq!(
            handler
                .store
                .get_task("task-1")
                .unwrap()
                .goal_status
                .as_deref(),
            Some("active")
        );
        handler
            .store
            .update_task("task-1", |link| link.workspace_path = "/other".into());
    } else {
        handler
            .store
            .update_task("task-1", |link| link.thread_id = Some("replacement".into()));
    }
    fs::write(root.join("test_fence.json"), "{}").unwrap();
    fs::write(
        root.join("test_fence.notifications.jsonl"),
        json!({"id":resume["id"],"result":{"thread":{"id":thread,"modelProvider":"~"}}})
            .to_string()
            + "\n",
    )
    .unwrap();
    handler
        .call_codex_thread_method("test/fence", json!({"threadId":thread}))
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), action)
            .await
            .expect("Goal must reject changed binding")
            .unwrap()
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(retained(), native_activation);
    if native_activation {
        assert!(handler.thread_event_routing.lock().unwrap().routes[thread]
            .goal_model_route
            .as_ref()
            .unwrap()
            .is_inference_only());
        handler.sync_runtime_task_goal_status("task-1", Some("paused".into()), None);
        assert!(!retained());
    }
    assert!(!fs::read_to_string(root.join("requests.jsonl"))
        .unwrap()
        .contains("thread/goal/set"));
    handler.codex_app_server.restart().await;
    let _ = fs::remove_dir_all(root);
}
