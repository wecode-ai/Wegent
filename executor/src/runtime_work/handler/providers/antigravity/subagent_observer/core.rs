// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Deterministic incremental projection state machine for Antigravity subagents and Swarm.

use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    fs,
    path::PathBuf,
};

use serde_json::{json, Map, Value};

use crate::emitter::{EventEnvelope, ResponsesEventBuilder};

use super::{
    parsing::{
        is_safe_id, parse_parent_subagent_completion, parse_swarm_brief, parse_swarm_worker_role,
        project_child_transcript_entry, read_child_initial_prompt, read_json_if_changed,
        settle_pending_child_tools, short_id, subagent_block_id, truncate_utf8, FileCursor,
        FileStamp, ParentTranscriptLine, MAX_CHILD_TEXT_BYTES,
    },
    CoordinationHint, TerminalOutcome,
};

const MAX_CHILD_BLOCKS_PER_SUBAGENT: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChildState {
    Streaming,
    Done,
    Interrupted,
    Error,
}

pub(super) struct PendingChildTool {
    pub block_id: String,
    pub input: Value,
}

pub(super) struct TrackedChild {
    pub block_id: String,
    is_swarm: bool,
    swarm_name: Option<String>,
    state: ChildState,
    cursor: FileCursor,
    next_seq: usize,
    pub pending_tools: VecDeque<PendingChildTool>,
    pub latest_text: Option<String>,
    last_summary: Option<String>,
    last_output: Option<String>,
}

impl TrackedChild {
    fn new(child_id: &str, is_swarm: bool, swarm_name: Option<String>, state: ChildState) -> Self {
        Self {
            block_id: subagent_block_id(child_id),
            is_swarm,
            swarm_name,
            state,
            cursor: FileCursor::default(),
            next_seq: 0,
            pending_tools: VecDeque::new(),
            latest_text: None,
            last_summary: None,
            last_output: None,
        }
    }

    pub(super) fn next_child_block_id(&mut self, kind: &str) -> Option<String> {
        if self.next_seq >= MAX_CHILD_BLOCKS_PER_SUBAGENT {
            return None;
        }
        self.next_seq += 1;
        Some(format!("{}:{:06}-{kind}", self.block_id, self.next_seq))
    }
}

#[derive(Clone)]
struct SwarmMemberSnapshot {
    name: String,
    conversation_id: String,
    role: String,
    model: Option<String>,
    workspace_mode: Option<String>,
    running: bool,
}

struct SubagentFileSnapshot {
    conversation_id: String,
    role: Option<String>,
    type_name: Option<String>,
    killed: bool,
    spawn_step_index: Option<u64>,
}

/// Deterministic incremental projection engine for Antigravity subagents and Swarm.
pub(in crate::runtime_work::handler) struct ObserverCore {
    brain_root: PathBuf,
    session_id: String,
    builder: ResponsesEventBuilder,
    parent_initialized: bool,
    parent_transcript: FileCursor,
    board_bootstrapped: bool,
    board_cursor: FileCursor,
    members_stamp: Option<FileStamp>,
    cached_swarm_members: Vec<SwarmMemberSnapshot>,
    subagents_dir_stamp: Option<FileStamp>,
    subagent_stamps: BTreeMap<String, FileStamp>,
    failed_subagent_stamps: BTreeMap<String, FileStamp>,
    known_spawn_steps: BTreeMap<String, Option<u64>>,
    pending_prompts: BTreeMap<String, VecDeque<String>>,
    fallback_prompts: VecDeque<String>,
    acp_swarm_briefs: BTreeMap<String, String>,
    board_briefs: BTreeMap<String, String>,
    board_latest_posts: BTreeMap<String, String>,
    active_recipients: BTreeSet<String>,
    reactivated_children: Vec<String>,
    turn_start_step: Option<u64>,
    children: BTreeMap<String, TrackedChild>,
}

impl ObserverCore {
    pub(in crate::runtime_work::handler) fn new(
        brain_root: PathBuf,
        session_id: String,
        builder: ResponsesEventBuilder,
    ) -> Self {
        Self {
            brain_root,
            session_id,
            builder,
            parent_initialized: false,
            parent_transcript: FileCursor::default(),
            board_bootstrapped: false,
            board_cursor: FileCursor::default(),
            members_stamp: None,
            cached_swarm_members: Vec::new(),
            subagents_dir_stamp: None,
            subagent_stamps: BTreeMap::new(),
            failed_subagent_stamps: BTreeMap::new(),
            known_spawn_steps: BTreeMap::new(),
            pending_prompts: BTreeMap::new(),
            fallback_prompts: VecDeque::new(),
            acp_swarm_briefs: BTreeMap::new(),
            board_briefs: BTreeMap::new(),
            board_latest_posts: BTreeMap::new(),
            active_recipients: BTreeSet::new(),
            reactivated_children: Vec::new(),
            turn_start_step: None,
            children: BTreeMap::new(),
        }
    }

    pub(in crate::runtime_work::handler) fn record_hint(&mut self, hint: CoordinationHint) {
        match hint {
            CoordinationHint::Subagent { role, prompt } => {
                if let Some(role) = role {
                    self.pending_prompts
                        .entry(role)
                        .or_default()
                        .push_back(prompt);
                } else {
                    self.fallback_prompts.push_back(prompt);
                }
            }
            CoordinationHint::SwarmAdd {
                name,
                brief,
                tasks,
                count,
            } => {
                if !tasks.is_empty() {
                    for (index, slice_text) in tasks.into_iter().enumerate() {
                        let worker = format!("{name}-{}", index + 1);
                        let combined = match (brief.as_deref(), slice_text.as_deref()) {
                            (Some(b), Some(s)) => {
                                truncate_utf8(&format!("{b}\n\n{s}"), MAX_CHILD_TEXT_BYTES)
                            }
                            (Some(b), None) => b.to_owned(),
                            (None, Some(s)) => s.to_owned(),
                            (None, None) => continue,
                        };
                        self.acp_swarm_briefs.insert(worker, combined);
                    }
                } else if let Some(brief) = brief {
                    if count > 1 && count <= 64 {
                        for index in 1..=count {
                            self.acp_swarm_briefs
                                .insert(format!("{name}-{index}"), brief.clone());
                        }
                    } else {
                        self.acp_swarm_briefs.insert(name, brief);
                    }
                }
            }
            CoordinationHint::SendMessage { recipient } => {
                self.active_recipients.insert(recipient.clone());
                if let Some(child) = self.children.get_mut(&recipient) {
                    if !child.is_swarm && child.state != ChildState::Streaming {
                        child.state = ChildState::Streaming;
                        self.reactivated_children.push(recipient);
                    }
                } else {
                    self.subagents_dir_stamp = None;
                    let file_key = format!("{recipient}.json");
                    self.subagent_stamps.remove(&file_key);
                    self.failed_subagent_stamps.remove(&file_key);
                    self.members_stamp = None;
                }
            }
        }
    }

    #[cfg(test)]
    pub(in crate::runtime_work::handler) fn record_coordination_tool(
        &mut self,
        tool_name: &str,
        raw_input: &Value,
    ) {
        if let Some(hint) = super::extract_coordination_hint(tool_name, raw_input) {
            self.record_hint(hint);
        }
    }

    pub(in crate::runtime_work::handler) fn poll(
        &mut self,
        flush_partial: bool,
    ) -> Vec<EventEnvelope> {
        let mut events = Vec::new();
        self.emit_reactivated_children(&mut events);
        let parent_completions = self.poll_parent_transcript(flush_partial);
        let board_changed_agents = self.poll_swarm_board(flush_partial);
        let (swarm_updates, created_swarm) =
            self.poll_swarm_members(&mut events, &board_changed_agents, flush_partial);
        let killed_subagents = self.poll_subagent_descriptors(&mut events, flush_partial);
        self.wake_running_swarm_workers(&mut events, &swarm_updates);
        self.poll_child_transcripts(&mut events, flush_partial);
        self.apply_swarm_updates(
            &mut events,
            swarm_updates,
            &board_changed_agents,
            created_swarm,
        );
        for (child_id, output) in parent_completions {
            self.complete_normal_subagent(&mut events, &child_id, output);
        }
        for child_id in killed_subagents {
            self.complete_normal_subagent(&mut events, &child_id, None);
        }
        events
    }

    pub(in crate::runtime_work::handler) fn settle(
        &mut self,
        terminal: TerminalOutcome,
    ) -> Vec<EventEnvelope> {
        let mut events = Vec::new();
        let (target_state, block_status, agent_status, tool_error) = match terminal {
            TerminalOutcome::Completed => (ChildState::Done, "done", Some("done"), false),
            TerminalOutcome::Cancelled => {
                (ChildState::Interrupted, "error", Some("interrupted"), true)
            }
            TerminalOutcome::Failed => (ChildState::Error, "error", Some("done"), true),
        };
        for child in self.children.values_mut() {
            // Final flush can discover trailing tool calls even on an already-Done child;
            // always close any open nested tool blocks before persisting the turn.
            settle_pending_child_tools(&self.builder, child, tool_error, &mut events);
            if child.state != ChildState::Streaming {
                continue;
            }
            child.state = target_state;
            let output = if terminal == TerminalOutcome::Completed && child.last_output.is_none() {
                child.latest_text.clone()
            } else {
                None
            };
            if let Some(text) = &output {
                child.last_output = Some(text.clone());
            }
            events.push(self.builder.response_subagent_block_updated(
                &child.block_id,
                Some(block_status),
                output.as_deref(),
                None,
                None,
                agent_status,
            ));
        }
        events
    }

    fn session_system_dir(&self) -> PathBuf {
        self.brain_root
            .join(&self.session_id)
            .join(".system_generated")
    }

    fn poll_parent_transcript(&mut self, flush_partial: bool) -> Vec<(String, Option<String>)> {
        let path = self.session_system_dir().join("logs/transcript.jsonl");
        if !self.parent_initialized {
            self.parent_initialized = true;
            self.parent_transcript.seek_to_last_user_input(&path);
        }
        let mut completions = Vec::new();
        let turn_start_step = &mut self.turn_start_step;
        self.parent_transcript
            .visit_new_lines(&path, flush_partial, |line| {
                let Ok(entry) = serde_json::from_str::<ParentTranscriptLine>(line) else {
                    return;
                };
                match entry.kind.as_deref() {
                    Some("USER_INPUT") => {
                        if let Some(step) = entry.step_index {
                            if turn_start_step.is_none_or(|prev| step >= prev) {
                                *turn_start_step = Some(step);
                                completions.clear();
                            }
                        }
                    }
                    Some("SYSTEM_MESSAGE") => {
                        let min_step = turn_start_step.unwrap_or(0);
                        if entry.step_index.is_some_and(|step| step < min_step) {
                            return;
                        }
                        if let Some(content) = entry.content.as_deref() {
                            if let Some(completion) = parse_parent_subagent_completion(content) {
                                completions.push(completion);
                            }
                        }
                    }
                    _ => {}
                }
            });
        completions
    }

    fn emit_reactivated_children(&mut self, events: &mut Vec<EventEnvelope>) {
        let reactivated = std::mem::take(&mut self.reactivated_children);
        for child_id in reactivated {
            if let Some(child) = self.children.get(&child_id) {
                if child.state == ChildState::Streaming {
                    events.push(self.builder.response_subagent_block_updated(
                        &child.block_id,
                        Some("streaming"),
                        None,
                        None,
                        None,
                        Some("running"),
                    ));
                }
            }
        }
    }

    fn poll_swarm_board(&mut self, flush_partial: bool) -> BTreeSet<String> {
        let path = self.session_system_dir().join("swarm/board.jsonl");
        let mut updated_agents = BTreeSet::new();
        let is_initial_replay = !self.board_bootstrapped;
        self.board_bootstrapped = true;
        let board_briefs = &mut self.board_briefs;
        let board_latest_posts = &mut self.board_latest_posts;
        self.board_cursor
            .visit_new_lines(&path, flush_partial, |line| {
                let Ok(entry) = serde_json::from_str::<Value>(line) else {
                    return;
                };
                let text = entry["text"].as_str().map(str::trim).unwrap_or_default();
                if text.is_empty() {
                    return;
                }
                if entry["kind"] == "brief" {
                    if let Some((target, body)) = parse_swarm_brief(text) {
                        board_briefs.insert(target, body);
                    }
                    return;
                }
                let Some(agent) = entry["agent"]
                    .as_str()
                    .map(str::trim)
                    .filter(|name| !name.is_empty() && *name != "coordinator")
                else {
                    return;
                };
                board_latest_posts
                    .insert(agent.to_owned(), truncate_utf8(text, MAX_CHILD_TEXT_BYTES));
                // Do not treat historical board posts replayed from offset 0 on turn
                // bootstrap as current-turn activity for stopped prior-turn workers.
                if !is_initial_replay {
                    updated_agents.insert(agent.to_owned());
                }
            });
        updated_agents
    }

    fn poll_swarm_members(
        &mut self,
        events: &mut Vec<EventEnvelope>,
        board_changed_agents: &BTreeSet<String>,
        flush_partial: bool,
    ) -> (Vec<(String, ChildState)>, bool) {
        let path = self.session_system_dir().join("swarm/members.json");
        if flush_partial {
            self.members_stamp = None;
        }
        let refreshed = if let Some(root) = read_json_if_changed(&path, &mut self.members_stamp) {
            self.cached_swarm_members = parse_swarm_members(&root);
            true
        } else {
            false
        };
        if !refreshed && board_changed_agents.is_empty() {
            return (Vec::new(), false);
        }
        let snapshots = self.cached_swarm_members.clone();
        let mut desired_states = Vec::new();
        let mut created_any = false;
        for member in snapshots {
            let desired = if member.running {
                ChildState::Streaming
            } else {
                ChildState::Done
            };
            if let Some(existing) = self.children.get_mut(&member.conversation_id) {
                existing.is_swarm = true;
                existing.swarm_name = Some(member.name.clone());
                if refreshed {
                    desired_states.push((member.conversation_id, desired));
                }
                continue;
            }
            if !member.running
                && !board_changed_agents.contains(&member.name)
                && !self.active_recipients.contains(&member.conversation_id)
                && !self.acp_swarm_briefs.contains_key(&member.name)
                && self.is_historical_subagent(&member.conversation_id)
            {
                continue;
            }
            let brief = self
                .board_briefs
                .get(&member.name)
                .or_else(|| self.acp_swarm_briefs.get(&member.name))
                .cloned();
            let mut input = Map::new();
            input.insert("name".into(), json!(member.name));
            input.insert("agent_type".into(), json!(member.role));
            if let Some(brief) = &brief {
                input.insert("description".into(), json!(brief));
            }
            if let Some(model) = &member.model {
                input.insert("model".into(), json!(model));
            }
            if let Some(mode) = &member.workspace_mode {
                input.insert("workspace_mode".into(), json!(mode));
            }
            let block_id = subagent_block_id(&member.conversation_id);
            events.push(self.builder.response_subagent_block_created(
                &block_id,
                "swarm",
                &Value::Object(input),
                None,
                Some(&member.name),
                Some("streaming"),
            ));
            self.children.insert(
                member.conversation_id.clone(),
                TrackedChild::new(
                    &member.conversation_id,
                    true,
                    Some(member.name),
                    ChildState::Streaming,
                ),
            );
            created_any = true;
            desired_states.push((member.conversation_id, desired));
        }
        (desired_states, created_any)
    }

    fn poll_subagent_descriptors(
        &mut self,
        events: &mut Vec<EventEnvelope>,
        flush_partial: bool,
    ) -> Vec<String> {
        let dir = self.session_system_dir().join("subagents");
        let Ok(dir_meta) = fs::metadata(&dir) else {
            return Vec::new();
        };
        let next_dir_stamp = FileStamp::from_metadata(&dir_meta);
        let dir_changed =
            flush_partial || self.subagents_dir_stamp.as_ref() != Some(&next_dir_stamp);
        let retry_failed = !dir_changed && self.any_failed_descriptor_changed(&dir);
        if !dir_changed && !retry_failed {
            return self.poll_active_subagent_states(&dir);
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        self.subagents_dir_stamp = Some(next_dir_stamp);
        let mut snapshots = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            let key = entry.file_name().to_string_lossy().into_owned();
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            let current_stamp = FileStamp::from_metadata(&meta);
            if self.subagent_stamps.get(&key) == Some(&current_stamp)
                || self.failed_subagent_stamps.get(&key) == Some(&current_stamp)
            {
                continue;
            }
            let mut stamp = self.subagent_stamps.get(&key).cloned();
            let Some(doc) = read_json_if_changed(&path, &mut stamp) else {
                self.failed_subagent_stamps.insert(key, current_stamp);
                continue;
            };
            self.failed_subagent_stamps.remove(&key);
            if let Some(stamp) = stamp {
                self.subagent_stamps.insert(key, stamp);
            }
            let Some(snapshot) = parse_subagent_descriptor(&doc) else {
                continue;
            };
            self.known_spawn_steps
                .insert(snapshot.conversation_id.clone(), snapshot.spawn_step_index);
            snapshots.push(snapshot);
        }
        snapshots.sort_by(|left, right| {
            (
                left.spawn_step_index.unwrap_or(u64::MAX),
                &left.conversation_id,
            )
                .cmp(&(
                    right.spawn_step_index.unwrap_or(u64::MAX),
                    &right.conversation_id,
                ))
        });
        let min_step = self.turn_start_step.unwrap_or(0);
        let mut killed_ids = Vec::new();
        for item in snapshots {
            if let Some(existing) = self.children.get(&item.conversation_id) {
                if !existing.is_swarm && item.killed && existing.state == ChildState::Streaming {
                    killed_ids.push(item.conversation_id);
                }
                continue;
            }
            if item.spawn_step_index.is_some_and(|step| step < min_step)
                && !self.active_recipients.contains(&item.conversation_id)
            {
                continue;
            }
            let swarm_name = item.role.as_deref().and_then(parse_swarm_worker_role);
            let is_swarm = swarm_name.is_some();
            let title = swarm_name
                .clone()
                .or_else(|| item.role.clone())
                .or_else(|| item.type_name.clone())
                .unwrap_or_else(|| short_id(&item.conversation_id));
            let description = if let Some(worker) = &swarm_name {
                self.board_briefs
                    .get(worker)
                    .or_else(|| self.acp_swarm_briefs.get(worker))
                    .cloned()
            } else {
                self.take_prompt_for(item.role.as_deref(), &item.conversation_id)
            };
            let mut input = Map::new();
            if let Some(type_name) = &item.type_name {
                input.insert("agent_type".into(), json!(type_name));
            }
            if let Some(role) = &item.role {
                input.insert("Role".into(), json!(role));
            }
            if let Some(description) = &description {
                input.insert("description".into(), json!(description));
            }
            let block_id = subagent_block_id(&item.conversation_id);
            events.push(self.builder.response_subagent_block_created(
                &block_id,
                if is_swarm { "swarm" } else { "invoke_subagent" },
                &Value::Object(input),
                None,
                Some(&title),
                Some("streaming"),
            ));
            self.children.insert(
                item.conversation_id.clone(),
                TrackedChild::new(
                    &item.conversation_id,
                    is_swarm,
                    swarm_name,
                    ChildState::Streaming,
                ),
            );
            if !is_swarm && item.killed {
                killed_ids.push(item.conversation_id);
            }
        }
        killed_ids
    }

    fn any_failed_descriptor_changed(&self, dir: &std::path::Path) -> bool {
        self.failed_subagent_stamps.iter().any(|(key, stamp)| {
            fs::metadata(dir.join(key))
                .ok()
                .is_some_and(|meta| FileStamp::from_metadata(&meta) != *stamp)
        })
    }

    fn poll_active_subagent_states(&mut self, dir: &std::path::Path) -> Vec<String> {
        let mut killed_ids = Vec::new();
        for (child_id, child) in &self.children {
            if child.is_swarm || child.state != ChildState::Streaming {
                continue;
            }
            let key = format!("{child_id}.json");
            let path = dir.join(&key);
            let mut stamp = self.subagent_stamps.get(&key).cloned();
            let Some(doc) = read_json_if_changed(&path, &mut stamp) else {
                continue;
            };
            if let Some(stamp) = stamp {
                self.subagent_stamps.insert(key, stamp);
            }
            if doc["state"] == "SUBAGENT_STATE_KILLED" {
                killed_ids.push(child_id.clone());
            }
        }
        killed_ids
    }

    fn wake_running_swarm_workers(
        &mut self,
        events: &mut Vec<EventEnvelope>,
        member_states: &[(String, ChildState)],
    ) {
        for (child_id, desired) in member_states {
            if *desired != ChildState::Streaming {
                continue;
            }
            let Some(child) = self.children.get_mut(child_id) else {
                continue;
            };
            if child.is_swarm && child.state != ChildState::Streaming {
                child.state = ChildState::Streaming;
                events.push(self.builder.response_subagent_block_updated(
                    &child.block_id,
                    Some("streaming"),
                    None,
                    None,
                    None,
                    Some("running"),
                ));
            }
        }
    }

    fn poll_child_transcripts(&mut self, events: &mut Vec<EventEnvelope>, flush_partial: bool) {
        let builder = &self.builder;
        for (child_id, child) in &mut self.children {
            if child.state != ChildState::Streaming && !flush_partial {
                continue;
            }
            let path = self
                .brain_root
                .join(child_id)
                .join(".system_generated/logs/transcript.jsonl");
            let mut cursor = std::mem::take(&mut child.cursor);
            cursor.visit_new_lines(&path, flush_partial, |line| {
                if !line.contains("\"PLANNER_RESPONSE\"") && !line.contains("\"GENERIC\"") {
                    return;
                }
                if let Ok(entry) = serde_json::from_str::<Value>(line) {
                    project_child_transcript_entry(builder, child, &entry, events);
                }
            });
            child.cursor = cursor;
        }
    }

    fn apply_swarm_updates(
        &mut self,
        events: &mut Vec<EventEnvelope>,
        member_states: Vec<(String, ChildState)>,
        board_changed_agents: &BTreeSet<String>,
        created_swarm: bool,
    ) {
        if member_states.is_empty() && board_changed_agents.is_empty() && !created_swarm {
            return;
        }
        let state_map: BTreeMap<String, ChildState> = member_states.into_iter().collect();
        for (child_id, child) in &mut self.children {
            if !child.is_swarm {
                continue;
            }
            let desired_state = state_map.get(child_id).copied();
            let state_changed = desired_state.is_some_and(|next| next != child.state);
            let latest_post = child.swarm_name.as_deref().and_then(|name| {
                if board_changed_agents.contains(name) || child.last_summary.is_none() {
                    self.board_latest_posts.get(name).cloned()
                } else {
                    None
                }
            });
            let summary_changed = latest_post.is_some() && latest_post != child.last_summary;
            if !state_changed && !summary_changed {
                continue;
            }
            let (status, agent_status) = match desired_state {
                Some(ChildState::Streaming) if state_changed => {
                    child.state = ChildState::Streaming;
                    (Some("streaming"), Some("running"))
                }
                Some(ChildState::Done) if state_changed => {
                    settle_pending_child_tools(&self.builder, child, false, events);
                    child.state = ChildState::Done;
                    (Some("done"), Some("done"))
                }
                _ => (None, None),
            };
            let summary = if summary_changed {
                child.last_summary = latest_post.clone();
                latest_post
            } else {
                None
            };
            events.push(self.builder.response_subagent_block_updated(
                &child.block_id,
                status,
                None,
                summary.as_deref(),
                None,
                agent_status,
            ));
        }
    }

    fn complete_normal_subagent(
        &mut self,
        events: &mut Vec<EventEnvelope>,
        child_id: &str,
        output: Option<String>,
    ) {
        let Some(child) = self.children.get_mut(child_id) else {
            return;
        };
        if child.is_swarm {
            return;
        }
        let normalized_output = output
            .map(|text| truncate_utf8(text.trim(), MAX_CHILD_TEXT_BYTES))
            .filter(|text| !text.is_empty())
            .or_else(|| child.latest_text.clone());
        let output_changed = normalized_output.is_some() && normalized_output != child.last_output;
        if child.state == ChildState::Done && !output_changed {
            return;
        }
        settle_pending_child_tools(&self.builder, child, false, events);
        child.state = ChildState::Done;
        if let Some(text) = &normalized_output {
            child.last_output = Some(text.clone());
        }
        events.push(self.builder.response_subagent_block_updated(
            &child.block_id,
            Some("done"),
            if output_changed {
                normalized_output.as_deref()
            } else {
                None
            },
            None,
            None,
            Some("done"),
        ));
    }

    fn take_prompt_for(&mut self, role: Option<&str>, child_id: &str) -> Option<String> {
        if let Some(role) = role {
            if let Some(queue) = self.pending_prompts.get_mut(role) {
                if let Some(prompt) = queue.pop_front() {
                    return Some(prompt);
                }
            }
        }
        if let Some(prompt) = self.fallback_prompts.pop_front() {
            return Some(prompt);
        }
        read_child_initial_prompt(&self.brain_root, child_id)
    }

    fn is_historical_subagent(&mut self, child_id: &str) -> bool {
        let Some(min_step) = self.turn_start_step else {
            return false;
        };
        if min_step == 0 || self.active_recipients.contains(child_id) {
            return false;
        }
        if let Some(cached) = self.known_spawn_steps.get(child_id) {
            return cached.is_some_and(|step| step < min_step);
        }
        let path = self
            .session_system_dir()
            .join("subagents")
            .join(format!("{child_id}.json"));
        let spawn_step = fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|doc| doc["spawnStepIndex"].as_u64());
        self.known_spawn_steps
            .insert(child_id.to_owned(), spawn_step);
        spawn_step.is_some_and(|step| step < min_step)
    }
}

fn parse_swarm_members(root: &Value) -> Vec<SwarmMemberSnapshot> {
    let Some(members) = root.get("members").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut snapshots = Vec::new();
    for (name, value) in members {
        if name == "coordinator" || value["role"] == "coordinator" {
            continue;
        }
        let Some(conversation_id) = value["conversation_id"]
            .as_str()
            .filter(|id| is_safe_id(id))
        else {
            continue;
        };
        let killed = value["killed"].as_bool().unwrap_or(false);
        let phase = value["phase"].as_str().unwrap_or_default();
        snapshots.push(SwarmMemberSnapshot {
            name: name.clone(),
            conversation_id: conversation_id.to_owned(),
            role: value["role"].as_str().unwrap_or("worker").to_owned(),
            model: value["model"].as_str().map(str::to_owned),
            workspace_mode: value["workspace_mode"].as_str().map(str::to_owned),
            running: !killed && phase.eq_ignore_ascii_case("RUNNING"),
        });
    }
    snapshots.sort_by(|left, right| left.name.cmp(&right.name));
    snapshots
}

fn parse_subagent_descriptor(doc: &Value) -> Option<SubagentFileSnapshot> {
    let conversation_id = doc["conversationId"].as_str().filter(|id| is_safe_id(id))?;
    let descriptor = &doc["subagentDescriptor"];
    Some(SubagentFileSnapshot {
        conversation_id: conversation_id.to_owned(),
        role: descriptor["role"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        type_name: descriptor["typeName"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        killed: doc["state"] == "SUBAGENT_STATE_KILLED",
        spawn_step_index: doc["spawnStepIndex"].as_u64(),
    })
}
