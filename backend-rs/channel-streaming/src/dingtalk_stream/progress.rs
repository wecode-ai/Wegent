// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Compact progress projection. No tool arguments, raw reasoning or execution
//! payloads belong in a card or its Redis state.
use super::*;
use regex::Regex;
use std::sync::LazyLock;
use wegent_python_compat::json_compat::python_truthy;

fn compact(value: &str, limit: usize) -> String {
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
        r#"(?i)(?:github_pat_\w+|gh[po]_\w{36,}|glpat-[\w-]{20,}|sk-[\w-]{48,}|AKIA[A-Z0-9]{16}|"#,
        r#"eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+|-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]+?(?:-----END [A-Z ]+PRIVATE KEY-----|$))"#,
        r#"|(?:export\s+\w+=|(?:password|passwd|pwd|token|secret|api[_-]?key|secret[_-]?(?:access[_-]?)?key|authorization)["'\s:=]+)(?:"[^"]*"|'[^']*'|(?:bearer\s+)?[^\s"',]+)"#,
        r#"|(?:mysql|postgresql|mongodb)://[^:]+:[^@]+@"#
    )).expect("valid credential patterns")
    });
    let line = SECRET
        .replace_all(value, "[redacted]")
        .replace(['*', '_', '>', '#', '\u{60}'], "")
        .replace(|c: char| c.is_ascii_control(), " ");
    let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= limit {
        return line;
    }
    format!(
        "{}…",
        line.chars().take(limit - 1).collect::<String>().trim_end()
    )
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

impl ProgressState {
    fn set(&mut self, line: &str, complete: bool) {
        let label = compact(line, 80);
        self.reasoning_summary.clear();
        if !complete {
            self.current = label;
            return;
        }
        let recent = self.recent.as_array_mut().expect("progress recent array");
        if recent.last().and_then(Value::as_str) != Some(label.as_str()) {
            recent.push(json!(label));
            recent.drain(..recent.len().saturating_sub(2));
        }
        self.current = "继续处理…".to_owned();
    }

    fn block(&mut self, raw: &Value, id: &str) {
        let mut fields = json!({"id":id});
        for (key, width) in [
            ("type", 24),
            ("status", 24),
            ("process_kind", 32),
            ("tool_name", 40),
            ("display_name", 40),
            ("title", 80),
            ("agent_type", 40),
        ] {
            let value = compact(text(&raw[key]), width);
            fields[key] = json!(if matches!(key, "type" | "status" | "process_kind") {
                value.to_lowercase()
            } else {
                value
            });
        }
        let kind = text(&fields["type"]);
        if matches!(kind, "text" | "plan") {
            fields["content"] = json!(compact(text(&raw["content"]), 80));
        }
        let waiting = python_truthy(&raw["needs_input"])
            || raw["render_payload"]["kind"] == "request_user_input"
            || raw["tool_name"] == "request_user_input";
        fields["needs_input"] = json!(waiting);
        let status = text(&fields["status"]);
        let done = matches!(status, "done" | "completed" | "success");
        let failed = matches!(status, "error" | "failed");
        let label = |keys: &[&str], fallback: &str| {
            keys.iter()
                .map(|k| text(&fields[*k]))
                .find(|v| !v.is_empty())
                .unwrap_or(fallback)
                .to_owned()
        };
        match text(&fields["type"]) {
            _ if waiting => self.set("等待你在 Wework 中确认…", false),
            "thinking" => self.set("正在分析…", false),
            "tool" => self.tool(&label(&["display_name", "tool_name"], "工具"), done, failed),
            "subagent" => {
                let prefix = if failed {
                    "协作任务失败"
                } else if done {
                    "协作任务完成"
                } else {
                    "正在协同处理"
                };
                self.set(
                    &format!(
                        "{prefix}：{}",
                        label(&["title", "display_name", "agent_type"], "协作任务")
                    ),
                    done,
                );
            }
            "text" | "plan" if !text(&fields["content"]).is_empty() => {
                self.set(text(&fields["content"]), done)
            }
            "text" | "plan" => self.set("正在整理过程…", false),
            _ => self.set("正在处理新步骤…", false),
        }
        if !id.is_empty() {
            let blocks = self.blocks.as_object_mut().expect("progress block map");
            if blocks.len() >= 20 && !blocks.contains_key(id) {
                let first = blocks.keys().next().unwrap().clone();
                blocks.shift_remove(&first);
            }
            blocks.insert(id.to_owned(), fields);
        }
    }

    fn tool(&mut self, label: &str, done: bool, failed: bool) {
        let prefix = if failed {
            "工具执行失败"
        } else if done {
            "工具完成"
        } else {
            "正在使用工具"
        };
        self.set(&format!("{prefix}：{label}"), done && !failed);
    }

    pub(super) fn apply(&mut self, event: &ExecutionEvent) -> bool {
        if self.mode != "progress" {
            return false;
        }
        let data = &event.data;
        let attr = |name: &str| data.get(name).and_then(Value::as_str).unwrap_or_default();
        match event.event_type.as_str() {
            "start" => (),
            "thinking"
                if attr("thinking_kind") == "reasoning_summary" && !event.content.is_empty() =>
            {
                let summary = compact(
                    &format!("{}{}", self.reasoning_summary, event.content),
                    usize::MAX,
                );
                if summary.is_empty() {
                    self.set("正在分析…", false);
                } else {
                    self.reasoning_summary = tail(&summary, 240);
                    self.current = if summary.chars().count() > 75 {
                        format!("正在分析：…{}", tail(&summary, 74))
                    } else {
                        format!("正在分析：{summary}")
                    };
                }
            }
            "thinking" => self.set("正在分析…", false),
            "tool_start" | "tool_result" => {
                let label = compact(
                    if attr("display_name").is_empty() {
                        event.tool_name.as_deref().unwrap_or_default()
                    } else {
                        attr("display_name")
                    },
                    40,
                );
                let done = event.event_type == "tool_result";
                let failed = done
                    && (matches!(attr("status").to_lowercase().as_str(), "failed" | "error")
                        || data.get("error").is_some_and(python_truthy));
                self.tool(if label.is_empty() { "工具" } else { &label }, done, failed);
            }
            "block_created" => {
                let Some(block) = data.get("block").filter(|v| v.is_object()) else {
                    return false;
                };
                self.block(block, text(&block["id"]).trim());
            }
            "block_updated" => {
                let id = attr("block_id").trim();
                let Some(updates) = data
                    .get("updates")
                    .and_then(Value::as_object)
                    .filter(|_| !id.is_empty())
                else {
                    return false;
                };
                let mut block = self.blocks.get(id).cloned().unwrap_or_else(|| json!({}));
                for (key, value) in updates {
                    if matches!(
                        key.as_str(),
                        "type"
                            | "status"
                            | "process_kind"
                            | "tool_name"
                            | "display_name"
                            | "title"
                            | "agent_type"
                            | "content"
                            | "render_payload"
                    ) {
                        block[key] = value.clone();
                    }
                }
                self.block(&block, id);
            }
            "status_updated"
                if data.get("context_compaction").is_some_and(python_truthy)
                    || attr("phase").eq_ignore_ascii_case("summary_compact") =>
            {
                self.set("正在整理上下文…", false)
            }
            "progress" => {
                let percent = event.progress.clamp(0, 100);
                let status = compact(&event.status, 50);
                if percent == 0 && status.is_empty() {
                    return false;
                }
                let mut label = if percent == 0 {
                    "正在处理".to_owned()
                } else {
                    format!("任务进度 {percent}%")
                };
                if !status.is_empty() {
                    label.push('：');
                    label.push_str(&status);
                }
                self.set(&label, false);
            }
            _ => return false,
        }
        true
    }

    pub(super) fn render(&self) -> String {
        let mut display = "**执行进度**".to_owned();
        for item in self
            .recent
            .as_array()
            .expect("progress recent array")
            .iter()
            .rev()
            .take(2)
            .rev()
        {
            display.push_str(&format!("\n✅ {}", compact(text(item), 80)));
        }
        display.push_str(&format!("\n⏳ {}", compact(&self.current, 80)));
        display.chars().take(320).collect()
    }
}

fn tail(s: &str, n: usize) -> String {
    s.chars()
        .skip(s.chars().count().saturating_sub(n))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn projection_masks_labels_and_keeps_the_answer_authoritative() {
        let mut state = ProgressState::default();
        let mut event = ExecutionEvent {
            event_type: "block_created".into(),
            ..Default::default()
        };
        event.data.insert(
            "block".into(),
            json!({"type":"tool","id":"1","tool_name":"test token=abcdef","arguments":"hidden"}),
        );
        assert!(state.apply(&event));
        assert!(!state.blocks.to_string().contains("hidden"));
        assert!(!state.render().contains("abcdef"));
        event.event_type = "block_updated".into();
        event.data.insert("block_id".into(), json!("1"));
        event
            .data
            .insert("updates".into(), json!({"status":"done"}));
        assert!(state.apply(&event));
        assert!(state.render().contains("✅ 工具完成：test"));
        state.mode = "answer".into();
        assert!(!state.apply(&event));
    }
}
