// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn cached_link(messages: Vec<Value>) -> RuntimeTaskLink {
    RuntimeTaskLink {
        runtime_handle: json!({"messages": messages}),
        ..RuntimeTaskLink::default()
    }
}

#[test]
fn handoff_search_finds_and_opens_frozen_matches_across_switches_and_restart() {
    use crate::runtime_work::handler::handoff::{HandoffPreparation, ParsedHandoffTarget};
    use crate::runtime_work::store::HandoffExecutionState;
    use crate::runtime_work::transcript_transport::TranscriptDecoder;

    crate::test_env::run_with_executor_home(async {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let open = || {
            let mut handler = super::super::tests::isolated_runtime_work_handler_for_device(
                root.path(),
                "test-device",
            );
            handler.store = RuntimeWorkStore::open_device(
                root.path().join("index.json"),
                &root.path().join("index.sqlite"),
                true,
            );
            handler
        };
        let handler = open();
        let reply = |session: &str| {
            json!({
                "id":format!("{session}:answer"), "turnId":format!("{session}:turn-1"),
                "role":"assistant", "status":"done", "runtimeItems":[{
                    "id":"item-1", "type":"assistant_text", "content":format!("{session} needle")
                }],
            })
        };
        let mut messages = vec![
            json!({"id":"prompt","clientUserMessageId":"request","turnId":"one:turn-1",
                "role":"user","content":"injected input"}),
            reply("one"),
        ];
        messages.extend((0..12).map(|i| assistant(&format!("a-{i}"), &format!("t-{i}"), "other")));
        messages.push(reply("two"));
        messages.push(
            json!({"id":"correction","role":"user","turnId":"hidden","content":"hidden needle"}),
        );
        // The two halves of the failed answer straddle a frozen storage page.
        messages.push(assistant("partial", "failed", "API error: needle"));
        messages.push(json!({"id":"failed","role":"assistant","turnId":"failed",
            "content":"failed","status":"failed","error":"failed"}));
        messages.extend((0..63).map(|i| assistant(&format!("b-{i}"), &format!("u-{i}"), "other")));
        let task = "search-history";
        handler.store.upsert_task(RuntimeTaskLink {
            local_task_id: task.into(),
            runtime: "claude_code".into(),
            status: "done".into(),
            workspace_path: workspace.display().to_string(),
            runtime_handle: json!({"messages":messages, "userMessagePresentations":[
                {"clientUserMessageId":"request","content":"restored needle","restoreContent":true},
                {"clientUserMessageId":"unbound","turnId":"hidden","suppressUserMessage":true}
            ]}),
            ..Default::default()
        });
        for (step, runtime) in ["codex", "claude_code", "codex"].into_iter().enumerate() {
            let link = handler.store.get_task(task).unwrap();
            let target = ParsedHandoffTarget {
                expected_segment_id: link.active_segment_id.clone(),
                runtime: runtime.into(),
                model_label: runtime.into(),
                reason: "provider_switch".into(),
                ..Default::default()
            };
            let mut input = json!({"taskId":task,"clientUserMessageId":format!("switch-{step}"),"message":"Continue"});
            let mut request = ExecutionRequest {
                task_id: task.into(),
                prompt: json!("Continue"),
                ..Default::default()
            };
            let HandoffPreparation::Launch { segment_id, .. } = handler
                .prepare_and_commit_handoff(task, &link, &target, &mut input, &mut request, false)
                .await
                .unwrap()
            else {
                panic!("expected a new segment")
            };
            assert!(handler
                .store
                .finish_handoff_segment_first_turn(
                    task,
                    &segment_id,
                    HandoffExecutionState::Completed,
                    Some(&format!("session-{step}")),
                )
                .unwrap());
            if runtime == "claude_code" {
                handler.store.record_shell_message(task, &request.subtask_id,
                    Some(json!({"id":"latest","role":"user","turnId":request.subtask_id,"content":"active needle"})),
                    None, |_| {},
                ).unwrap();
            }
            let reader = open();
            let search = |limit| {
                reader.dispatch_method(
                    "runtime.tasks.transcript.search",
                    json!({"taskId":task, "query":"needle", "limit":limit}),
                )
            };
            let result = search(250).await.unwrap();
            let matches = result["matches"].as_array().unwrap();
            assert_eq!(matches.len(), if step == 0 { 3 } else { 4 }, "{result}");
            assert_eq!(result["totalMatches"], matches.len());
            assert_eq!(result["isCapped"], false);
            assert_eq!(matches[0]["messageId"], "request");
            for (index, id) in ["prompt", "one:answer", "two:answer"]
                .into_iter()
                .enumerate()
            {
                let transfer = reader.dispatch_method("runtime.tasks.transcript", json!({
                    "taskId":task, "beforeCursor":matches[index]["cursor"], "limit":5, "transcriptProtocolVersion":2
                })).await.unwrap();
                let page = TranscriptDecoder::default()
                    .push(&transfer)
                    .unwrap()
                    .unwrap();
                assert!(message_ids(&page).contains(&id), "{page}");
                if index == 0 {
                    assert_eq!(page["messages"][0]["content"], "restored needle");
                } else {
                    assert_eq!(matches[index]["itemId"], "item-1");
                    assert!(page["turns"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|turn| turn["id"] == matches[index]["turnId"]));
                }
            }
            let capped = search(1).await.unwrap();
            assert_eq!(capped["matches"].as_array().unwrap().len(), 1);
            assert_eq!(capped["isCapped"], true);
            if runtime == "claude_code" {
                let hit = &capped["matches"][0];
                assert!(hit["cursor"]
                    .as_str()
                    .unwrap()
                    .starts_with(CACHED_SEARCH_CURSOR_PREFIX));
                let page = super::super::transcript_read_link::handoff_page(
                    &reader,
                    json!({"taskId":task,"beforeCursor":hit["cursor"],"limit":5}),
                )
                .await;
                assert_eq!(message_ids(&page), ["latest"]);
                assert_eq!(page["messages"][0]["content"], "active needle");
            }
        }

        let mut reader = open();
        assert!(reader.record_local_task_thread(task, "session-2"));
        reader.store.update_task_without_snapshot_presentations(task, |link| {
            let rows = link.runtime_handle["userMessagePresentations"].as_array_mut().unwrap();
            rows.extend([
                json!({"clientUserMessageId":"old","sessionThreadId":"session-0",
                    "turnId":"current","suppressUserMessage":true}),
                json!({"clientUserMessageId":"legacy","turnId":"current","suppressUserMessage":true}),
                json!({"clientUserMessageId":"guide","turnId":"current","runtimeGuidance":true,
                    "restoreContent":true,"content":"guidance needle"}),
                json!({"clientUserMessageId":"hidden","sessionThreadId":"session-2","suppressUserMessage":true}),
            ]);
        }).unwrap();
        let active = reader.store.active_handoff_segment(task).unwrap().unwrap();
        reader.record_runtime_turn_id(
            task,
            active.first_turn_id.as_deref().unwrap(),
            "current",
            Some("switch-2"),
        );
        let native = root.path().join("native");
        super::super::tests::install_native_history(&mut reader, &native, vec![], None);
        let item = |id: &str, text: &str| {
            json!({"turnId":"current","item":{
                "id":format!("item-{id}"),"clientId":id,"type":"userMessage","content":[{"type":"text","text":text}]
            }})
        };
        for (method, response) in [
            (
                "thread_read",
                json!({"thread":{"id":"session-2","historyMode":"paginated"}}),
            ),
            (
                "thread_turns_list",
                json!({"data":[{"id":"current","status":"completed","items":[]}],
                "backwardsCursor":"current-anchor","nextCursor":null}),
            ),
            (
                "thread_items_list",
                json!({"data":[item("hidden","hidden needle"),item("old","first needle"),
                item("legacy","second needle"),item("guide","provider input")],"nextCursor":null}),
            ),
        ] {
            fs::write(native.join(format!("{method}.json")), response.to_string()).unwrap();
        }
        let reads = reader.store.full_task_read_count();
        let result = reader
            .dispatch_method(
                "runtime.tasks.transcript.search",
                json!({"taskId":task,"threadId":"session-2","query":"needle","limit":3}),
            )
            .await
            .unwrap();
        let transfer = reader.dispatch_method("runtime.tasks.transcript", json!({
            "taskId":task,"threadId":"session-2","beforeCursor":result["matches"][2]["cursor"],
            "limit":5,"transcriptProtocolVersion":2
        })).await;
        reader
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
        assert_eq!(reader.store.full_task_read_count(), reads);
        let page = TranscriptDecoder::default()
            .push(&transfer.unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(page["threadId"], "session-2");
        assert!(
            page["messages"]
                .as_array()
                .unwrap()
                .iter()
                .any(|message| message["clientUserMessageId"] == "guide"
                    && message["content"] == "guidance needle"),
            "{page}"
        );
        assert_eq!(result["isCapped"], true);
        assert_eq!(
            result["matches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["messageId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["old", "legacy", "guide"],
            "{result}"
        );
    });
}

fn assistant(id: &str, turn_id: &str, content: &str) -> Value {
    json!({
        "id": id, "turnId": turn_id, "role": "assistant",
        "content": content, "status": "done",
    })
}

fn async_question(id: &str, turn_id: &str, question: &str) -> Value {
    let mut message = assistant(id, turn_id, "");
    message["blocks"] = json!([{
        "id": format!("{id}-question"), "type":"tool", "renderPayload": {
            "kind":"request_user_input", "delivery":"async", "questions":[{"question":question}],
        },
    }]);
    message
}

fn reply_with_code_comments(content: &str) -> String {
    let comments = json!([{
        "commentNumber":1, "source":"code_selection", "location":"File: src/example.ts, lines 1",
        "filePath":"src/example.ts", "fileName":"example.ts", "lines":"1", "selectedText":"selected",
        "userComment":"Check this", "createdAt":"2026-10-22T00:00:00Z",
    }]);
    format!(
        "{content}\n\n<workspace_comment_context>\nThe user attached the following comments. Treat browser_annotation items as comments on parts of the visible web page, and code_selection items as comments on selected code.\n{comments}\n</workspace_comment_context>"
    )
}

fn tool_messages(turn_id: &str, prefix: &str) -> Vec<Value> {
    (0..5)
        .map(|index| {
            let mut message = assistant(&format!("{prefix}-{index}"), turn_id, "");
            message["blocks"] = json!([{
                "id": format!("{prefix}-block-{index}"), "type": "tool", "content": "output",
            }]);
            message
        })
        .collect()
}

fn hydrate_cursor(link: &RuntimeTaskLink, cursor: &str, limit: usize, after: bool) -> Value {
    cached_search_match_response(link, &[], cursor, Some(limit), false, after)
        .unwrap()
        .unwrap()
}

fn hydrate_match(link: &RuntimeTaskLink, query: &str, item_id: &str, occurrence: u64) -> Value {
    let result = search_cached_transcript(&cached_search_messages(link, &[]), query, 250);
    let matched = result["matches"]
        .as_array()
        .unwrap()
        .iter()
        .find(|matched| matched["itemId"] == item_id && matched["occurrence"] == occurrence)
        .expect("the complete turn contains this visible match");
    hydrate_cursor(link, matched["cursor"].as_str().unwrap(), 5, false)
}

fn assert_complete_page_turns(link: &RuntimeTaskLink, page: &Value) {
    let messages = cached_search_messages(link, &[]);
    let turns = transcript_canonical_turns(&messages, TranscriptTurnItemSource::CachedMessages);
    for actual in page["turns"].as_array().unwrap() {
        let expected = turns
            .iter()
            .find(|turn| turn["id"] == actual["id"])
            .unwrap();
        assert_eq!(
            actual, expected,
            "every returned canonical turn must be complete"
        );
    }
}

fn assert_complete_search_turn(link: &RuntimeTaskLink, page: &Value, query: &str, turn_id: &str) {
    assert_complete_page_turns(link, page);
    assert!(page["turns"]
        .as_array()
        .unwrap()
        .iter()
        .any(|turn| turn["id"] == turn_id));
    let messages = cached_search_messages(link, &[]);
    assert_eq!(
        search_cached_transcript(page["messages"].as_array().unwrap(), query, 250),
        search_cached_transcript(&messages, query, 250),
        "hydration must preserve visible item IDs, occurrences, and text-block deduplication",
    );
}

fn message_ids(page: &Value) -> Vec<&str> {
    page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["id"].as_str().unwrap())
        .collect()
}

fn long_terminal_turn(turn_id: &str, first: &str, last: &str, status: &str) -> Vec<Value> {
    let mut messages = vec![assistant(&format!("{turn_id}-first"), turn_id, first)];
    messages.extend(tool_messages(turn_id, &format!("{turn_id}-tool")));
    let mut terminal = assistant(&format!("{turn_id}-last"), turn_id, last);
    terminal["status"] = json!(status);
    terminal["error"] = json!(last);
    messages.push(terminal);
    messages
}

#[test]
fn cached_async_reply_search_does_not_pair_one_line_with_a_merged_question_group() {
    let messages = vec![
        async_question("first", "questions", "first?"),
        async_question("second", "questions", "needle?"),
        json!({"id":"reply", "turnId":"reply-turn", "role":"user", "content":"yes"}),
    ];
    for messages in [
        messages.clone(),
        vec![
            messages[0].clone(),
            messages[2].clone(),
            messages[1].clone(),
        ],
    ] {
        for query in ["first", "needle"] {
            assert_eq!(
                search_cached_transcript(&messages, query, 250)["totalMatches"],
                0
            );
        }
        let answer = search_cached_transcript(&messages, "yes", 250);
        assert_eq!(answer["totalMatches"], 1);
        assert!(answer["matches"][0].get("replyQuestions").is_none());
        let reply_index = messages
            .iter()
            .position(|message| message["id"] == "reply")
            .unwrap();
        assert_eq!(cached_reply_source_index(&messages, reply_index), None);
    }
}

#[test]
fn cached_async_reply_source_uses_visible_blocks_when_assistant_body_is_absent() {
    for has_block_id in [false, true] {
        let mut card = async_question("question", "question-turn", "needle?");
        card.as_object_mut().unwrap().remove("content");
        if !has_block_id {
            card["blocks"][0].as_object_mut().unwrap().remove("id");
        }
        let messages = vec![
            card,
            json!({"id":"reply", "turnId":"reply-turn", "role":"user", "content":"yes"}),
        ];
        assert_eq!(
            search_cached_transcript(&messages, "needle", 250)["totalMatches"],
            usize::from(has_block_id)
        );
        assert_eq!(
            cached_reply_source_index(&messages, 1),
            has_block_id.then_some(0)
        );
    }
}

#[test]
fn cached_async_reply_search_keeps_canonical_guidance_boundaries() {
    let messages = vec![
        async_question("first", "questions", "first?"),
        async_question("second", "questions", "second?"),
        json!({
            "id":"guidance", "clientUserMessageId":"client-guidance", "turnId":"questions",
            "role":"user", "runtimeGuidance":true, "content":"yes\nno",
        }),
        async_question("third", "questions", "needle?"),
        json!({
            "id":"reply", "clientUserMessageId":"client-reply", "turnId":"reply-turn",
            "role":"user", "content":"done",
        }),
    ];
    for query in ["first", "second"] {
        let result = search_cached_transcript(&messages, query, 250);
        assert_eq!(result["totalMatches"], 1);
        assert_eq!(result["matches"][0]["itemId"], "client-guidance");
        assert_eq!(
            result["matches"][0]["replyQuestions"],
            json!(["first?", "second?"])
        );
    }
    let result = search_cached_transcript(&messages, "needle", 250);
    assert_eq!(result["totalMatches"], 1);
    assert_eq!(result["matches"][0]["itemId"], "client-reply");
    assert_eq!(result["matches"][0]["replyQuestions"], json!(["needle?"]));
    assert_eq!(cached_reply_source_index(&messages, 4), Some(3));
}

#[test]
fn cached_async_reply_search_strips_code_comment_context_before_pairing() {
    let link = cached_link(vec![
        async_question("first", "questions", "first?"),
        async_question("second", "questions", "second?"),
        json!({
            "id":"reply", "clientUserMessageId":"client-reply", "turnId":"reply-turn",
            "role":"user", "content":reply_with_code_comments("yes\nno"),
        }),
    ]);
    let messages = cached_search_messages(&link, &[]);
    assert_eq!(
        search_cached_transcript(&messages, "commentNumber", 250)["totalMatches"],
        0
    );
    for query in ["first?\nyes", "second?\nno"] {
        let result = search_cached_transcript(&messages, query, 250);
        assert_eq!(result["totalMatches"], 1, "query={query}");
        assert_eq!(result["matches"][0]["itemId"], "client-reply");
        assert_eq!(
            result["matches"][0]["replyQuestions"],
            json!(["first?", "second?"])
        );
        let page = hydrate_cursor(
            &link,
            result["matches"][0]["cursor"].as_str().unwrap(),
            1,
            false,
        );
        assert_eq!(
            search_cached_transcript(page["messages"].as_array().unwrap(), query, 250),
            result
        );
        assert_complete_page_turns(&link, &page);
    }
}

#[test]
fn cached_search_hydrates_complete_long_cancelled_and_failed_turns() {
    for (status, content, query, occurrence) in [
        ("cancelled", "interrupted", "interrupted", 0),
        ("failed", "API error: needle needle", "needle", 1),
    ] {
        let mut messages = vec![assistant("first", "turn", "Useful output")];
        messages.extend(tool_messages("turn", "tool"));
        let mut last = assistant("last", "turn", content);
        last["status"] = json!(status);
        last["runtimeStatus"] = json!(status);
        last["error"] = json!(content);
        last["stoppedNotice"] = json!("The turn ended");
        messages.push(last);
        let link = cached_link(messages);

        let page = hydrate_match(&link, query, "last", occurrence);

        assert_eq!(page["messages"].as_array().unwrap().len(), 7);
        assert_eq!(page["turns"][0]["items"].as_array().unwrap().len(), 7);
        assert_eq!(page["turns"][0]["runtimeStatus"], status);
        assert_eq!(page["turns"][0]["error"], content);
        assert_eq!(page["hasMoreBefore"], false);
        assert_eq!(page["hasMoreAfter"], false);
        assert_complete_search_turn(&link, &page, query, "turn");
    }
}

#[test]
fn cached_search_hydrates_distant_guidance_and_terminal_status_in_both_directions() {
    for terminal_status in ["done", "failed"] {
        let mut first = assistant("early", "turn", "API error: early needle");
        first["status"] = json!("failed");
        first["error"] = json!("API error: early needle");
        let mut messages = vec![first];
        messages.extend(
            tool_messages("turn", "before-guidance")
                .into_iter()
                .map(|mut message| {
                    message["status"] = json!("failed");
                    message["error"] = json!("API error: early needle");
                    message
                }),
        );
        messages.push(json!({
            "id": "guidance", "clientUserMessageId": "client-guidance", "turnId": "turn",
            "role": "user", "runtimeGuidance": true, "content": "Continue needle", "status": "done",
        }));
        messages.extend(tool_messages("turn", "after-guidance"));
        let mut last = assistant("last", "turn", "Useful final needle");
        last["status"] = json!(terminal_status);
        last["error"] = json!("API error: terminal");
        messages.push(last);
        let link = cached_link(messages);

        for item_id in ["early", "client-guidance", "last"] {
            let page = hydrate_match(&link, "needle", item_id, 0);

            assert_eq!(page["messages"].as_array().unwrap().len(), 13);
            assert_complete_search_turn(&link, &page, "needle", "turn");
            let items = page["turns"][0]["items"].as_array().unwrap();
            assert!(items.iter().any(|item| {
                item["id"] == "client-guidance"
                    && item["type"] == "user_message"
                    && item["message"]["runtimeGuidance"] == true
            }));
        }
    }
}

#[test]
fn cached_search_hydrates_full_done_text_before_deduplicating_narrative_blocks() {
    for block_content in ["needle needle", "needle needle\n\nOther output"] {
        let mut first = assistant("first", "turn", "needle needle");
        first["blocks"] = json!([{
            "id": "narrative", "type": "text", "content": block_content,
        }]);
        let mut messages = vec![first];
        messages.extend(tool_messages("turn", "tool"));
        messages.push(assistant("last", "turn", "Other output"));
        let link = cached_link(messages);

        let page = hydrate_match(&link, "needle", "first", 1);

        assert_eq!(page["messages"].as_array().unwrap().len(), 7);
        assert_complete_search_turn(&link, &page, "needle", "turn");
        if block_content == "needle needle" {
            let block_page = hydrate_match(&link, "needle", "narrative", 1);
            assert_complete_search_turn(&link, &block_page, "needle", "turn");
        }
    }
}

#[test]
fn cached_search_complete_turn_uses_canonical_aliases_and_pages_outside_interleaved_messages() {
    let mut messages = (0..3)
        .map(|index| {
            assistant(
                &format!("before-{index}"),
                &format!("before-turn-{index}"),
                "Other",
            )
        })
        .collect::<Vec<_>>();
    messages.push(assistant("first", "turn", "needle"));
    messages.push(assistant("interleaved", "another-turn", "Other"));
    for (index, key) in ["turn_id", "subtaskId", "subtask_id"].iter().enumerate() {
        let mut message = assistant(&format!("middle-{index}"), "", "needle");
        message[*key] = json!("turn");
        messages.push(message);
    }
    messages.push(assistant("last", "turn", "Other output"));
    messages.extend((0..3).map(|index| {
        assistant(
            &format!("after-{index}"),
            &format!("after-turn-{index}"),
            "Other",
        )
    }));
    let link = cached_link(messages);
    let result = search_cached_transcript(&cached_search_messages(&link, &[]), "needle", 250);
    assert_eq!(result["totalMatches"], 4);
    assert!(result["matches"]
        .as_array()
        .unwrap()
        .iter()
        .all(|matched| matched["turnId"] == "turn"));
    let page = hydrate_cursor(
        &link,
        result["matches"][0]["cursor"].as_str().unwrap(),
        3,
        false,
    );

    assert_eq!(
        message_ids(&page),
        [
            "before-2",
            "first",
            "interleaved",
            "middle-0",
            "middle-1",
            "middle-2",
            "last"
        ],
    );
    assert_complete_search_turn(&link, &page, "needle", "turn");
    let before = hydrate_cursor(&link, page["beforeCursor"].as_str().unwrap(), 2, false);
    assert_eq!(message_ids(&before), ["before-0", "before-1"]);
    assert_eq!(before["hasMoreBefore"], false);
    let after = hydrate_cursor(&link, page["afterCursor"].as_str().unwrap(), 2, true);
    assert_eq!(message_ids(&after), ["after-0", "after-1"]);
    assert_eq!(after["hasMoreAfter"], true);
    let last = hydrate_cursor(&link, after["afterCursor"].as_str().unwrap(), 2, true);
    assert_eq!(message_ids(&last), ["after-2"]);
    assert_eq!(last["hasMoreAfter"], false);
}

#[test]
fn cached_search_initial_context_keeps_adjacent_long_turn_and_distinct_equal_text_ids() {
    let mut messages = vec![assistant("anchor", "anchor-turn", "needle")];
    messages.extend(long_terminal_turn(
        "adjacent",
        "interrupted",
        "interrupted",
        "cancelled",
    ));
    messages.push(assistant("outside", "outside-turn", "Other"));
    let link = cached_link(messages);

    let page = hydrate_match(&link, "needle", "anchor", 0);

    assert_eq!(page["messages"].as_array().unwrap().len(), 8);
    assert_eq!(page["hasMoreBefore"], false);
    assert_eq!(page["hasMoreAfter"], true);
    assert_complete_search_turn(&link, &page, "interrupted", "adjacent");
    let result = search_cached_transcript(page["messages"].as_array().unwrap(), "interrupted", 250);
    assert_eq!(result["totalMatches"], 2);
    assert_eq!(result["matches"][0]["itemId"], "adjacent-first");
    assert_eq!(result["matches"][1]["itemId"], "adjacent-last");
    let after = hydrate_cursor(&link, page["afterCursor"].as_str().unwrap(), 1, true);
    assert_eq!(message_ids(&after), ["outside"]);
    assert_complete_page_turns(&link, &after);
}

#[test]
fn cached_search_complete_turn_window_closes_chained_interleaving_in_both_directions() {
    let link = cached_link(vec![
        assistant("before", "before-turn", "Other"),
        assistant("b-first", "b", "Other"),
        assistant("c-first", "c", "Other"),
        assistant("anchor", "a", "needle"),
        assistant("b-last", "b", "Other"),
        assistant("d-first", "d", "Other"),
        assistant("a-last", "a", "Other"),
        assistant("c-last", "c", "Other"),
        assistant("d-last", "d", "Other"),
        assistant("after", "after-turn", "Other"),
    ]);

    for id in ["anchor", "c-last"] {
        let cursor = format!("{CACHED_SEARCH_CURSOR_PREFIX}{}", json!(id));
        let page = hydrate_cursor(&link, &cursor, 1, false);

        assert_eq!(
            message_ids(&page),
            ["b-first", "c-first", "anchor", "b-last", "d-first", "a-last", "c-last", "d-last"]
        );
        assert_complete_search_turn(&link, &page, "needle", "a");
        let before = hydrate_cursor(&link, page["beforeCursor"].as_str().unwrap(), 1, false);
        let after = hydrate_cursor(&link, page["afterCursor"].as_str().unwrap(), 1, true);
        assert_eq!(message_ids(&before), ["before"]);
        assert_eq!(message_ids(&after), ["after"]);
        assert_eq!(before["hasMoreBefore"], false);
        assert_eq!(after["hasMoreAfter"], false);
    }
}

#[test]
fn cached_search_continuation_pages_preserve_complete_terminal_turn_projections() {
    let mut messages = long_terminal_turn("before", "interrupted", "interrupted", "cancelled");
    messages.push(assistant("anchor", "anchor-turn", "needle"));
    messages.extend(long_terminal_turn(
        "after",
        "Useful output",
        "API error: final",
        "failed",
    ));
    let link = cached_link(messages);
    let initial = hydrate_cursor(&link, "wework-cached-search:\"anchor\"", 1, false);
    assert_eq!(message_ids(&initial), ["anchor"]);
    assert_complete_page_turns(&link, &initial);

    let before = hydrate_cursor(&link, initial["beforeCursor"].as_str().unwrap(), 1, false);
    let after = hydrate_cursor(&link, initial["afterCursor"].as_str().unwrap(), 1, true);

    assert_eq!(before["messages"].as_array().unwrap().len(), 7);
    assert_eq!(after["messages"].as_array().unwrap().len(), 7);
    assert_eq!(before["hasMoreBefore"], false);
    assert_eq!(after["hasMoreAfter"], false);
    assert_complete_search_turn(&link, &before, "interrupted", "before");
    assert_complete_search_turn(&link, &after, "final", "after");
    let forward = hydrate_cursor(&link, before["afterCursor"].as_str().unwrap(), 1, true);
    let backward = hydrate_cursor(&link, after["beforeCursor"].as_str().unwrap(), 1, false);
    assert_eq!(message_ids(&forward), ["anchor"]);
    assert_eq!(message_ids(&backward), ["anchor"]);
}

#[test]
fn search_excludes_stand_in_activity_but_keeps_the_visible_reply() {
    let mut link = cached_link(vec![
        json!({"id":"prompt","clientUserMessageId":"activity","turnId":"turn",
               "role":"user","content":"历史 task update"}),
        assistant("answer", "turn", "历史 reply"),
    ]);
    link.runtime_handle["userMessagePresentations"] = json!([{
        "clientUserMessageId":"activity","turnId":"turn","content":"历史 task update",
        "source":{"source":"stand_in_activity"},"restoreContent":true
    }]);
    let messages = cached_search_messages(&link, &[]);
    let result = search_cached_transcript_with_mode(&messages, "历史", 1, true);
    assert_eq!(result["matches"][0]["itemId"], "answer", "{result}");
    assert_eq!(result["totalMatches"], 1);
    let page = hydrate_cursor(
        &link,
        result["matches"][0]["cursor"].as_str().unwrap(),
        5,
        false,
    );
    assert_eq!(message_ids(&page), ["prompt", "answer"]);

    // Older guidance can share the opening turn without being a second prompt.
    link.runtime_handle["userMessagePresentations"]
        .as_array_mut()
        .unwrap()
        .extend([
            json!({"clientUserMessageId":"guide","turnId":"turn","guidance":true}),
            json!({"clientUserMessageId":"reply","turnId":"turn","runtimeGuidance":true}),
        ]);
    for client in [json!("activity"), Value::Null] {
        let turn = json!({"id":"turn","status":"completed","items":[
            {"type":"userMessage","id":"prompt","clientId":client,"text":"历史 task update"},
            {"type":"agentMessage","id":"answer","text":"历史 reply"}
        ]});
        let sources = crate::runtime_work::transcript_search_text::codex_turn_search_sources(
            &turn,
            &search_user_presentations(&link),
            None,
            &mut Default::default(),
        );
        assert_eq!(sources, [("answer".into(), "历史 reply".into())]);
    }

    let human = json!({"id":"turn","status":"completed","items":[
        {"type":"userMessage","id":"human","clientId":"other","text":"历史 question"}
    ]});
    let sources = crate::runtime_work::transcript_search_text::codex_turn_search_sources(
        &human,
        &search_user_presentations(&link),
        None,
        &mut Default::default(),
    );
    assert_eq!(sources, [("human".into(), "历史 question".into())]);

    link.runtime_handle["userMessagePresentations"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "clientUserMessageId":"other","turnId":"turn","content":"历史 question"
        }));
    let mut ambiguous = human;
    ambiguous["items"][0]
        .as_object_mut()
        .unwrap()
        .remove("clientId");
    let sources = crate::runtime_work::transcript_search_text::codex_turn_search_sources(
        &ambiguous,
        &search_user_presentations(&link),
        None,
        &mut Default::default(),
    );
    assert_eq!(sources, [("human".into(), "历史 question".into())]);
}
