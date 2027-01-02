// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::borrow::Cow;

#[derive(Default)]
pub(super) struct Projection {
    tools: BTreeMap<String, AcpToolCallState>,
    children: BTreeMap<String, Value>,
    messages: BTreeMap<String, MessageCursor>,
    message_bytes: usize,
    plan_id: Option<String>,
}

#[derive(Default)]
struct MessageCursor {
    // response.block.updated offsets count Unicode scalar values.
    chars: usize,
    bytes: usize,
}

pub(super) fn acp_update_confirms_prompt_started(update: &Value) -> bool {
    let value = match update["sessionUpdate"].as_str() {
        Some("agent_message_chunk" | "agent_thought_chunk") => {
            let block = &update["content"];
            return match block["type"].as_str() {
                Some("image" | "audio") => {
                    block["data"].as_str().is_some_and(|data| !data.is_empty())
                }
                Some("resource") => block["resource"]["uri"].is_string(),
                Some("resource_link") => block["uri"].is_string(),
                _ => block["text"].as_str().is_some_and(|text| !text.is_empty()),
            };
        }
        Some("tool_call") => &update["toolCallId"],
        _ => return false,
    };
    value.as_str().is_some_and(|value| !value.is_empty())
}

#[derive(Default)]
struct AcpToolCallState {
    input: Value,
    output: Option<String>,
}

pub(super) fn project_context_usage(
    update: &Value,
    builder: &ResponsesEventBuilder,
    sink: &ShellRuntimeEventSink,
) {
    // ACP reports the occupied part of the current context window.
    if let (Some(used), Some(size)) = (update["used"].as_u64(), update["size"].as_u64()) {
        if size > 0 {
            drop(sink.send(builder.envelope(
                "thread/tokenUsage/updated",
                json!({"tokenUsage": {"totalTokens": used, "modelContextWindow": size, "cost":update["cost"]}}),
            )));
        }
    }
}

pub(super) fn project_update(
    update: &Value,
    builder: &ResponsesEventBuilder,
    sink: &ShellRuntimeEventSink,
    output: &mut String,
    output_offset: &mut usize,
    projection: &mut Projection,
) {
    match update["sessionUpdate"].as_str() {
        Some("usage_update") => project_context_usage(update, builder, sink),
        Some("agent_message_chunk") => {
            if let Some(text) = content_markdown(&update["content"]).as_deref() {
                output.push_str(text);
                drop(sink.send(builder.response_text_delta(text, *output_offset)));
                // The renderer applies offsets to JavaScript strings.
                *output_offset += text.encode_utf16().count();
            }
        }
        Some("agent_thought_chunk") => {
            if let Some(text) = content_markdown(&update["content"]).as_deref() {
                drop(sink.send(builder.response_reasoning_delta(text)));
            }
        }
        Some("tool_call" | "tool_call_update") => projection.tool(update, None, builder, sink),
        _ => projection.auxiliary(update, None, builder, sink),
    }
}

impl Projection {
    fn tool(
        &mut self,
        update: &Value,
        parent: Option<&str>,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
    ) {
        let Some(id) = update["toolCallId"].as_str() else {
            return;
        };
        let scoped_id = parent.map(|parent| format!("{parent}:tool:{id}"));
        let id = scoped_id.as_deref().unwrap_or(id);
        let raw_input = acp_tool_input(update).or_else(|| {
            update
                .get("locations")
                .filter(|locations| locations.as_array().is_some_and(|items| !items.is_empty()))
        });
        let extracted_output = acp_tool_output(update);
        let (created, state) = match self.tools.entry(id.to_owned()) {
            Entry::Vacant(tool) => (
                true,
                tool.insert(AcpToolCallState {
                    input: raw_input.cloned().unwrap_or(Value::Null),
                    output: extracted_output,
                }),
            ),
            Entry::Occupied(tool) => {
                let state = tool.into_mut();
                if let Some(raw_input) = raw_input {
                    state.input = raw_input.clone();
                }
                if let Some(extracted_output) = extracted_output {
                    state.output = Some(extracted_output);
                }
                (false, state)
            }
        };
        if created {
            let tool_name = acp_tool_name(update);
            drop(sink.send(builder.response_tool_block_created(
                id,
                tool_name,
                &state.input,
                parent,
            )));
        }
        if matches!(update["status"].as_str(), Some("completed" | "failed")) {
            drop(sink.send(builder.response_tool_block_updated(
                id,
                &state.input,
                state.output.as_deref(),
                update["status"] == "failed",
                parent,
            )));
        }
    }
}

fn is_acp_web_search_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("web_search")
        || name.eq_ignore_ascii_case("search_web")
        || name.eq_ignore_ascii_case("websearch")
}

fn acp_tool_name(update: &Value) -> &str {
    if update["name"].as_str().is_some_and(is_acp_web_search_name)
        || update["title"].as_str().is_some_and(is_acp_web_search_name)
    {
        return "web_search";
    }
    update["title"]
        .as_str()
        .or_else(|| update["name"].as_str())
        .or_else(|| update["kind"].as_str())
        .unwrap_or("Tool")
}

fn acp_tool_input(update: &Value) -> Option<&Value> {
    update
        .get("rawInput")
        .filter(|value| !value.is_null())
        .or_else(|| update.get("args").filter(|value| !value.is_null()))
}

fn acp_tool_output(update: &Value) -> Option<String> {
    if let Some(raw_output) = update.get("rawOutput").filter(|value| !value.is_null()) {
        if let Some(text) = raw_output.as_str() {
            if !text.is_empty() {
                return Some(text.to_owned());
            }
        } else if !is_empty_json_container(raw_output) {
            if let Ok(serialized) = serde_json::to_string_pretty(raw_output) {
                return Some(serialized);
            }
        }
    }
    acp_content_text(update.get("content")?)
}

fn is_empty_json_container(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.is_empty(),
        Value::Array(items) => items.is_empty(),
        _ => false,
    }
}

fn acp_content_text(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        return (!text.is_empty()).then(|| text.to_owned());
    }
    if let Some(text) = content_item_text(content) {
        return Some(text.into_owned());
    }
    let items = content.as_array()?;
    let mut parts = Vec::new();
    for item in items {
        if let Some(text) = content_item_text(item) {
            parts.push(text);
        }
    }
    (!parts.is_empty()).then(|| parts.join("\n"))
}

fn content_item_text(item: &Value) -> Option<Cow<'_, str>> {
    match item["type"].as_str() {
        Some("diff") => {
            let path = item["path"].as_str()?;
            let new = item["newText"].as_str()?;
            let old = item["oldText"].as_str().unwrap_or_default();
            Some(Cow::Owned(format!(
                "--- {path}\n+++ {path}\n-{}\n+{}",
                old.replace('\n', "\n-"),
                new.replace('\n', "\n+")
            )))
        }
        Some("terminal") => Some(Cow::Owned(format!(
            "terminal {}",
            item["terminalId"].as_str()?
        ))),
        Some("content") => content_markdown(&item["content"]),
        _ => content_markdown(item),
    }
    .filter(|text| !text.is_empty())
}

impl Projection {
    pub(super) fn tool_count(&self) -> usize {
        self.tools.len()
    }

    fn auxiliary(
        &mut self,
        update: &Value,
        parent: Option<&str>,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
    ) {
        match update["sessionUpdate"].as_str() {
            Some("plan" | "plan_update" | "plan_removed") if parent.is_none() => {
                self.plan(update, builder, sink)
            }
            Some("_child_event") if parent.is_none() => {
                let Some(sender) = update["sender"].as_str() else {
                    return;
                };
                let parent = format!("acp:child:{sender}");
                if !self.children.contains_key(&parent) {
                    self.child(&json!({"sessionId":sender}), None, builder, sink);
                }
                self.auxiliary(&update["event"], Some(&parent), builder, sink);
            }
            Some("subagent_update") => self.child(update, parent, builder, sink),
            Some("tool_call" | "tool_call_update") => self.tool(update, parent, builder, sink),
            Some(
                "agent_message_chunk"
                | "agent_thought_chunk"
                | "session_message_chunk"
                | "compaction_summary_chunk"
                | "session_message"
                | "compaction_update",
            ) => self.message(update, parent, builder, sink),
            Some("notice") => {
                let Some(title) = update["title"].as_str() else {
                    return;
                };
                let description = update["description"].as_str().unwrap_or_default();
                drop(sink.send(builder.response_process_block_created(
                    &uuid::Uuid::new_v4().to_string(),
                    "text",
                    "notice",
                    &format!("{title}\n{description}"),
                )));
            }
            _ => {}
        }
    }

    fn plan(
        &mut self,
        update: &Value,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
    ) {
        let plan = match update["sessionUpdate"].as_str() {
            Some("plan_removed") if self.plan_id.as_deref() != update["planId"].as_str() => return,
            Some("plan_removed") => &Value::Null,
            Some("plan_update") => &update["plan"],
            _ => update,
        };
        self.plan_id = plan["planId"].as_str().map(str::to_owned);
        let mut steps: Vec<Value> = plan["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let step = item["content"].as_str()?;
                let status = match item["status"].as_str()? {
                    "in_progress" => "inProgress",
                    "completed" => "completed",
                    "pending" => "pending",
                    _ => return None,
                };
                Some(json!({"step":step,"status":status,"priority":item["priority"]}))
            })
            .collect();
        if let Some(markdown) = plan["content"].as_str().filter(|text| !text.is_empty()) {
            steps.push(json!({"step":markdown,"status":"inProgress"}));
        }
        drop(sink.send(builder.envelope(
            "runtime.plan.updated",
            json!({"plan":steps,"explanation":plan["content"]}),
        )));
    }

    fn child(
        &mut self,
        update: &Value,
        parent: Option<&str>,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
    ) {
        let Some(id) = update["sessionId"].as_str() else {
            return;
        };
        let key = format!("acp:child:{id}");
        let created = !self.children.contains_key(&key);
        let info = self
            .children
            .entry(key.clone())
            .or_insert_with(|| json!({}));
        for field in ["title", "description", "state"] {
            if let Some(value) = update.get(field) {
                info[field] = value.clone();
            }
        }
        let status = if info["state"]["state"] == "idle" {
            "done"
        } else {
            "running"
        };
        if created {
            drop(sink.send(builder.response_subagent_block_created(
                &key,
                "Agent",
                info,
                parent,
                info["title"].as_str(),
                Some(status),
            )));
        } else {
            let mut event = builder.response_subagent_block_updated(
                &key,
                Some(status),
                None,
                None,
                parent,
                None,
            );
            for field in ["title", "description"] {
                if let Some(value) = update.get(field) {
                    event.data["updates"][field] = value.clone();
                }
            }
            drop(sink.send(event));
        }
    }

    fn message(
        &mut self,
        update: &Value,
        parent: Option<&str>,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
    ) {
        let kind = update["sessionUpdate"].as_str().unwrap_or_default();
        let id = update["messageId"]
            .as_str()
            .or_else(|| update["compactionId"].as_str())
            .unwrap_or(kind);
        let category = match kind {
            "agent_thought_chunk" => "thinking",
            "agent_message_chunk" => "text",
            "compaction_update" | "compaction_summary_chunk" => "compaction",
            _ => "session_message",
        };
        let key = format!("acp:{category}:{}:{id}", parent.unwrap_or_default());
        let replace = matches!(kind, "compaction_update" | "session_message");
        if kind == "compaction_update" && update["status"] == "completed" && parent.is_none() {
            drop(sink.send(builder.response_context_compaction_completed(id)));
        }
        let content = if replace {
            let field = if kind == "compaction_update" {
                "summary"
            } else {
                "content"
            };
            let Some(parts) = update.get(field) else {
                return;
            };
            Cow::Owned(acp_content_text(parts).unwrap_or_default())
        } else {
            let Some(text) = content_markdown(&update["content"]) else {
                return;
            };
            text
        };
        self.publish_message(key, category, parent, content, replace, builder, sink);
    }

    #[allow(clippy::too_many_arguments)]
    fn publish_message(
        &mut self,
        key: String,
        category: &str,
        parent: Option<&str>,
        mut content: Cow<'_, str>,
        replace: bool,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
    ) {
        let created = !self.messages.contains_key(&key);
        if key.len() > 4096
            || (created
                && (self.messages.len() >= 1024
                    || self.message_bytes >= 8 * 1024 * 1024
                    || content.is_empty()))
        {
            return;
        }
        if replace {
            if let Some(cursor) = self.messages.get_mut(&key) {
                self.message_bytes -= cursor.bytes;
                *cursor = MessageCursor::default();
            }
        }
        let available = (8 * 1024 * 1024usize).saturating_sub(self.message_bytes);
        if content.len() > available {
            let prefix = &content[..content.floor_char_boundary(available.saturating_sub(3))];
            content = Cow::Owned(if available >= 3 {
                format!("{prefix}…")
            } else {
                String::new()
            });
        }
        if content.is_empty() && (created || !replace) {
            return;
        }
        let cursor = self.messages.entry(key.clone()).or_default();
        let offset = cursor.chars;
        cursor.chars += content.chars().count();
        cursor.bytes += content.len();
        self.message_bytes += content.len();
        let event = if created {
            match parent {
                Some(parent) => builder.response_child_block_created(
                    &key,
                    if category == "thinking" {
                        "thinking"
                    } else {
                        "text"
                    },
                    parent,
                    &content,
                ),
                None => builder.response_process_block_created(&key, "text", category, &content),
            }
        } else {
            let mut updates = if replace {
                json!({"content":content})
            } else {
                json!({"content_delta":content,"content_offset":offset})
            };
            if let Some(parent) = parent {
                updates["parent_tool_use_id"] = json!(parent);
            }
            let mut data = json!({"type":"response.block.updated","block_id":key});
            data["updates"] = updates;
            builder.envelope("response.block.updated", data)
        };
        drop(sink.send(event));
    }
}
