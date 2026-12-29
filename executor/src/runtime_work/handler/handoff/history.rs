// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::{store::PreparedHistory, transcript_work};
use std::io::{Read, Seek, SeekFrom, Write};

fn incomplete() -> AppIpcError {
    AppIpcError::new(
        "handoff_history_incomplete",
        "Could not read the complete Codex history. The original conversation is unchanged.",
    )
}

#[derive(Default)]
pub(super) struct Export {
    pub(super) prepared: PreparedHistory,
    pub(super) tail: std::collections::VecDeque<Value>,
    pub(super) first_user: Option<Value>,
    pub(super) earlier_messages: usize,
}

// Walk newest-first provider cursors only once. Keep offsets rather than
// retaining tool bodies. Interleaved fragments reunite at their oldest position.
struct Pages {
    data: tempfile::SpooledTempFile,
    buffer: Vec<u8>,
    parts: HashMap<String, Vec<(u64, usize)>>,
    order: Vec<String>,
    legacy: HashMap<String, Value>,
}

impl Pages {
    fn new() -> Self {
        Self {
            data: tempfile::spooled_tempfile(2 * 1024 * 1024),
            buffer: Vec::new(),
            parts: HashMap::new(),
            order: Vec::new(),
            legacy: HashMap::new(),
        }
    }

    async fn spool(mut self, thread: Value) -> Result<Self, AppIpcError> {
        transcript_work::run(move |cancel| {
            cancel.check()?;
            self.append(thread).map_err(|_| incomplete())?;
            Ok(self)
        })
        .await
    }

    fn append(&mut self, mut thread: Value) -> std::io::Result<()> {
        let Value::Array(turns) = thread["turns"].take() else {
            return Err(std::io::Error::other("Missing Codex turns"));
        };
        for turn in turns.into_iter().rev() {
            let id = string_field(&turn, "id")
                .ok_or_else(|| std::io::Error::other("Missing Codex turn id"))?;
            if !turn["items"].as_array().is_some_and(|items| {
                items
                    .iter()
                    .all(crate::runtime_work::codex_rollout_page::valid_export_item)
            }) {
                return Err(std::io::Error::other("Invalid Codex turn items"));
            }
            let part = self.write(&turn)?;
            self.parts.entry(id.clone()).or_default().push(part);
            self.order.push(id);
        }
        Ok(())
    }

    fn write(&mut self, value: &Value) -> std::io::Result<(u64, usize)> {
        let offset = self.data.stream_position()?;
        let mut writer = std::io::BufWriter::new(&mut self.data);
        serde_json::to_writer(&mut writer, value)?;
        writer.flush()?;
        drop(writer);
        let length = usize::try_from(self.data.stream_position()? - offset)
            .map_err(std::io::Error::other)?;
        Ok((offset, length))
    }

    fn read(&mut self, offset: u64, len: usize) -> std::io::Result<Value> {
        self.data.seek(SeekFrom::Start(offset))?;
        // Slice parsing avoids the per-byte reader on normal pages. Never keep
        // a second full copy of an oversized answer or tool result.
        if len <= 2 * 1024 * 1024 {
            self.buffer.resize(len, 0);
            self.data.read_exact(&mut self.buffer)?;
            return Ok(serde_json::from_slice(&self.buffer)?);
        }
        let mut reader = std::io::BufReader::new(Read::by_ref(&mut self.data).take(len as u64));
        let value = serde_json::from_reader(&mut reader)?;
        if reader.get_ref().limit() != 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "Incomplete handoff page",
            ));
        }
        Ok(value)
    }
}

// Keep large tool bodies out of the merged turn. The projector needs their
// identity for ordering, but only needs one output at a time to render it.
type OutputOffset = (&'static str, u64, usize);

#[derive(Default)]
struct DeferredOutputs {
    offsets: HashMap<String, HashMap<String, OutputOffset>>,
    strings: HashMap<String, (u64, usize)>,
}

impl DeferredOutputs {
    // Preserve the status fields the native MCP projector reads. Offload a
    // result as a whole, even when it consists of thousands of tiny strings.
    fn stage_result(&mut self, pages: &mut Pages, result: &mut Value) -> std::io::Result<()> {
        if let Value::Object(fields) = result {
            if fields.contains_key("Ok")
                || fields.contains_key("ok")
                || fields.contains_key("Err")
                || fields.contains_key("err")
            {
                for key in ["Ok", "ok", "Err", "err"] {
                    if let Some(value) = fields.get_mut(key) {
                        self.stage_result(pages, value)?;
                    }
                }
                return Ok(());
            }
            if fields
                .get("isError")
                .or_else(|| fields.get("is_error"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                for (key, value) in fields {
                    if key != "isError" && key != "is_error" {
                        self.stage_result(pages, value)?;
                    }
                }
                return Ok(());
            }
        }
        if result.is_array() || result.is_object() || result.is_string() {
            pages.data.seek(SeekFrom::End(0))?;
            let (offset, len) = pages.write(result)?;
            if len > 4096 {
                let token = uuid::Uuid::new_v4().to_string();
                self.strings.insert(token.clone(), (offset, len));
                *result = Value::String(token);
            }
        }
        Ok(())
    }

    fn stage(
        &mut self,
        pages: &mut Pages,
        turn: &str,
        item: &mut Value,
        split_exits: Option<&mut HashSet<String>>,
    ) -> std::io::Result<()> {
        let kind = crate::runtime_work::util::item_type(item);
        if matches!(kind.as_str(), "mcptoolcall" | "mcpcall" | "mcptoolcallend") {
            if let Some(result) = item.get_mut("result") {
                self.stage_result(pages, result)?;
            }
        }
        let Some(id) = item["id"]
            .as_str()
            .filter(|id| !id.is_empty() && id.trim() == *id)
            .map(str::to_owned)
        else {
            return Ok(());
        };
        // A late yield is ignored by merge_codex_command_item. It must not
        // replace the separately spooled output of an already exited command.
        if let Some(exited) = split_exits.filter(|_| kind == "commandexecution") {
            if super::command_items::command_has_exited(item) {
                exited.insert(id.clone());
            } else if exited.contains(&id) {
                return Ok(());
            }
        }
        if let Some((key, offset, len)) = self
            .offsets
            .get_mut(turn)
            .and_then(|items| items.remove(&id))
        {
            if key == "aggregatedOutput" && kind == "commandexecution" {
                let prior = pages.read(offset, len)?;
                if prior
                    .as_str()
                    .is_some_and(|text| text.starts_with(item[key].as_str().unwrap_or_default()))
                {
                    item[key] = prior;
                }
            }
        }
        if !matches!(
            kind.as_str(),
            "commandexecution"
                | "shellcall"
                | "localshellcall"
                | "execcommandend"
                | "functioncalloutput"
                | "customtoolcalloutput"
        ) {
            return Ok(());
        }
        let Some(key) = ["aggregatedOutput", "aggregated_output", "output"]
            .into_iter()
            .find(|key| item[*key].as_str().is_some_and(|s| s.len() > 4096))
        else {
            return Ok(());
        };
        pages.data.seek(SeekFrom::End(0))?;
        let (offset, len) = pages.write(&item[key])?;
        item[key] = Value::String(String::new());
        self.offsets
            .entry(turn.to_owned())
            .or_default()
            .insert(id, (key, offset, len));
        Ok(())
    }

    fn restore(
        &mut self,
        pages: &mut Pages,
        turn: &str,
        item: &mut Value,
    ) -> std::io::Result<Option<String>> {
        let Some(items) = self.offsets.get_mut(turn) else {
            return Ok(None);
        };
        if let Some((key, offset, len)) = item["id"].as_str().and_then(|id| items.remove(id)) {
            // An older short snapshot may have filled the empty slot during
            // page merge. The latest output was already chosen in stage().
            let token = uuid::Uuid::new_v4().to_string();
            self.strings.insert(token.clone(), (offset, len));
            if matches!(
                crate::runtime_work::util::item_type(item).as_str(),
                "functioncalloutput" | "customtoolcalloutput"
            ) {
                // Parse structured interactions before releasing the raw result.
                item[key] = pages.read(offset, len)?;
                return Ok(Some(token));
            }
            item[key] = Value::String(token);
        }
        Ok(None)
    }
}

// Only complete, already serialized JSON values written by this export are
// substituted. Defer the opening quote until the first fragment identifies
// whether the value is an internal reference or an ordinary JSON string.
struct OutputFormatter<'a> {
    data: &'a mut tempfile::SpooledTempFile,
    strings: &'a HashMap<String, (u64, usize)>,
    state: StringState,
}

enum StringState {
    Pending,
    Quoted,
    Restored,
}

impl OutputFormatter<'_> {
    fn open_quote<W: Write + ?Sized>(&mut self, writer: &mut W) -> std::io::Result<()> {
        match self.state {
            StringState::Pending => {
                self.state = StringState::Quoted;
                writer.write_all(b"\"")
            }
            StringState::Quoted => Ok(()),
            StringState::Restored => Err(std::io::Error::other("Invalid tool output reference")),
        }
    }
}

impl serde_json::ser::Formatter for OutputFormatter<'_> {
    fn begin_string<W: Write + ?Sized>(&mut self, _: &mut W) -> std::io::Result<()> {
        self.state = StringState::Pending;
        Ok(())
    }

    fn write_string_fragment<W: Write + ?Sized>(
        &mut self,
        writer: &mut W,
        fragment: &str,
    ) -> std::io::Result<()> {
        if matches!(self.state, StringState::Pending) && fragment.len() == 36 {
            if let Some(&(offset, len)) = self.strings.get(fragment) {
                self.data.seek(SeekFrom::Start(offset))?;
                if std::io::copy(&mut self.data.take(len as u64), writer)? != len as u64 {
                    return Err(std::io::Error::other("Incomplete tool output"));
                }
                self.state = StringState::Restored;
                return Ok(());
            }
        }
        self.open_quote(writer)?;
        writer.write_all(fragment.as_bytes())
    }

    fn write_char_escape<W: Write + ?Sized>(
        &mut self,
        writer: &mut W,
        escape: serde_json::ser::CharEscape,
    ) -> std::io::Result<()> {
        self.open_quote(writer)?;
        serde_json::ser::CompactFormatter.write_char_escape(writer, escape)
    }

    fn end_string<W: Write + ?Sized>(&mut self, writer: &mut W) -> std::io::Result<()> {
        if matches!(self.state, StringState::Restored) {
            return Ok(());
        }
        self.open_quote(writer)?;
        writer.write_all(b"\"")
    }
}

// A split turn may contain thousands of items. Link each new item to its
// predecessor so a later snapshot can insert before a known item in O(1).
#[derive(Default)]
struct HistoryItems {
    positions: HashMap<String, usize>,
    nodes: Vec<(Value, Option<usize>)>,
    last: Option<usize>,
}

impl HistoryItems {
    fn extend(&mut self, items: Vec<Value>) -> Option<()> {
        let mut pending = Vec::new();
        for item in items {
            let id = string_field(&item, "id")?;
            if let Some(&slot) = self.positions.get(&id) {
                let previous = self.nodes[slot].1;
                let previous = self.insert(previous, std::mem::take(&mut pending));
                let (existing, before) = &mut self.nodes[slot];
                *before = previous;
                let position = existing.get("position").cloned();
                *existing = super::command_items::merge_codex_command_item(existing.take(), item);
                if let Some(position) = position {
                    existing["position"] = position;
                }
            } else {
                pending.push((id, item));
            }
        }
        self.last = self.insert(self.last, pending);
        Some(())
    }

    fn insert(&mut self, mut prior: Option<usize>, items: Vec<(String, Value)>) -> Option<usize> {
        for (id, item) in items {
            let slot = self.nodes.len();
            self.positions.insert(id, slot);
            self.nodes.push((item, prior));
            prior = Some(slot);
        }
        prior
    }

    fn finish(mut self) -> Value {
        let mut items = Vec::with_capacity(self.nodes.len());
        while let Some(slot) = self.last {
            let (item, previous) = &mut self.nodes[slot];
            items.push(item.take());
            self.last = *previous;
        }
        items.reverse();
        Value::Array(items)
    }
}

// Timeline pages can split a turn between the prompt, progress and final answer.
// Project only after rejoining items, since projection assigns one ID per answer.
#[derive(Default)]
struct HistoryBatch {
    turns: Vec<Value>,
    indexes: HashMap<String, usize>,
    split: HashMap<usize, HistoryItems>,
}

impl HistoryBatch {
    fn append(&mut self, mut turn: Value) -> Option<()> {
        let id = string_field(&turn, "id")?;
        let Some(&index) = self.indexes.get(&id) else {
            self.indexes.insert(id, self.turns.len());
            self.turns.push(turn);
            return Some(());
        };
        let Self { turns, split, .. } = self;
        let prior = &mut turns[index];
        let Value::Array(items) = turn["items"].take() else {
            return None;
        };
        let history = match split.entry(index) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let mut history = HistoryItems::default();
                let Value::Array(first) = prior["items"].take() else {
                    return None;
                };
                history.extend(first)?;
                entry.insert(history)
            }
        };
        history.extend(items)?;
        for key in [
            "completedAt",
            "durationMs",
            "status",
            "error",
            "timelineCompleted",
        ] {
            if !turn[key].is_null() {
                prior[key] = turn[key].take();
            }
        }
        Some(())
    }

    fn finish(mut self) -> Value {
        for (index, history) in self.split {
            self.turns[index]["items"] = history.finish();
        }
        Value::Array(self.turns)
    }
}

#[test]
fn split_command_keeps_its_exit_and_spooled_output_after_a_late_yield() {
    let mut pages = Pages::new();
    let mut outputs = DeferredOutputs::default();
    let mut exits = HashSet::new();
    let mut history = HistoryItems::default();
    let final_output = "completed".repeat(1024);
    for mut command in [
        json!({"id":"cmd", "type":"commandExecution", "exitCode":0, "aggregatedOutput":final_output}),
        json!({"id":"cmd", "type":"commandExecution", "status":"inProgress", "aggregatedOutput":"late".repeat(2048)}),
    ] {
        outputs
            .stage(&mut pages, "turn", &mut command, Some(&mut exits))
            .unwrap();
        history.extend(vec![command]).unwrap();
    }
    let mut items = history.finish();
    outputs.restore(&mut pages, "turn", &mut items[0]).unwrap();
    let mut encoded = Vec::new();
    let formatter = OutputFormatter {
        data: &mut pages.data,
        strings: &outputs.strings,
        state: StringState::Pending,
    };
    serde::Serialize::serialize(
        &items,
        &mut serde_json::Serializer::with_formatter(&mut encoded, formatter),
    )
    .unwrap();
    let restored: Value = serde_json::from_slice(&encoded).unwrap();
    assert_eq!(restored[0]["exitCode"], 0);
    assert_eq!(restored[0]["aggregatedOutput"], final_output);
}

#[cfg(test)]
pub(super) fn join_codex_history_pages(
    pages: Vec<Value>,
    superseded: &HashSet<String>,
) -> Option<Value> {
    let mut batch = HistoryBatch::default();
    for mut page in pages.into_iter().rev() {
        let Value::Array(turns) = page["turns"].take() else {
            return None;
        };
        for turn in turns {
            if !superseded.contains(&string_field(&turn, "id")?) {
                batch.append(turn)?;
            }
        }
    }
    Some(json!({"turns":batch.finish()}))
}

impl RuntimeWorkRpcHandler {
    /// Never replace the visible segment with a partial page sequence.
    pub(super) async fn materialize_codex_segment_messages(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<Export, AppIpcError> {
        if !is_codex_runtime(&link.runtime) {
            return Ok(Export::default());
        }
        let Some(thread_id) = runtime_session_id_from_link(link) else {
            return Ok(Export::default());
        };
        let codex_client = self
            .conversation_history_client(link)
            .map_err(|_| incomplete())?;
        let prefer_rollout_history = super::queries::uses_rollout_history(link);
        use crate::runtime_work::codex_transcript_page::{load_from_metadata, transcript_metadata};
        let metadata = transcript_metadata(&codex_client, &thread_id)
            .await
            .map_err(|_| incomplete())?;
        let mut timeline_metadata = None;
        let mut pages = Pages::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors = HashSet::new();
        if metadata["historyMode"] == "legacy" {
            let path = string_field(&metadata, "path").ok_or_else(incomplete)?;
            pages = transcript_work::run(move |cancel| {
                let file = std::fs::File::open(path).map_err(|_| incomplete())?;
                let turns = crate::runtime_work::codex_legacy_search::export_history(
                    std::io::BufReader::new(file),
                    cancel,
                    |item| pages.write(item),
                )
                .map_err(|_| incomplete())?;
                for (turn, items) in turns.into_iter().rev() {
                    let id = string_field(&turn, "id").ok_or_else(incomplete)?;
                    if pages.legacy.insert(id.clone(), turn).is_some() {
                        return Err(incomplete());
                    }
                    pages.parts.insert(id.clone(), items);
                    pages.order.push(id);
                }
                Ok(pages)
            })
            .await?;
        } else {
            // Overlap one provider read with spooling its predecessor. There is
            // only one RPC in flight, and a slow disk cannot queue more pages.
            let mut pending = None;
            loop {
                let read = async {
                    load_from_metadata(
                        &codex_client,
                        CodexTranscriptRequest {
                            thread_id: &thread_id,
                            cursor: cursor.as_deref(),
                            limit: CODEX_TRANSCRIPT_PAGE_SIZE,
                            direction: CodexTranscriptDirection::Descending,
                            full_content: false,
                            bounded_items: true,
                            prefer_rollout_history,
                            include_context_usage: false,
                        },
                        metadata.clone(),
                        Some(&mut timeline_metadata),
                    )
                    .await
                    .map_err(|_| incomplete())
                };
                let spool = async move {
                    match pending {
                        Some(thread) => pages.spool(thread).await,
                        None => Ok(pages),
                    }
                };
                let (page, saved) = tokio::try_join!(read, spool)?;
                let Some(next_cursor) = page.before_cursor.filter(|c| !c.trim().is_empty()) else {
                    pages = saved.spool(page.thread).await?;
                    break;
                };
                if !seen_cursors.insert(next_cursor.clone()) {
                    return Err(incomplete());
                }
                pending = Some(page.thread);
                pages = saved;
                cursor = Some(next_cursor);
            }
        }
        let superseded = self
            .store
            .read_task(&link.local_task_id, |task| {
                superseded_transcript_turn_ids(&task.runtime_handle)
            })
            .ok_or_else(incomplete)?;
        let recovery =
            json!({"overloadRecoveryTurnIds":link.runtime_handle["overloadRecoveryTurnIds"]});
        let device_id = self.device_id.clone();
        let handler = self.clone();
        let task_id = link.local_task_id.clone();
        transcript_work::run(move |cancel| {
            let recovery_ids = overload_recovery_turn_ids(&recovery);
            let mut result = Export::default();
            let mut used = HashSet::new();
            let mut oldest = true;
            let mut thread = metadata;
            let mut order = std::mem::take(&mut pages.order).into_iter().rev();
            loop {
                cancel.check()?;
                let mut batch_turns = HistoryBatch::default();
                let mut outputs = DeferredOutputs::default();
                let mut bytes = 0;
                for id in order.by_ref() {
                    if superseded.contains(&id) {
                        continue;
                    }
                    let Some(parts) = pages.parts.remove(&id) else {
                        continue;
                    };
                    if let Some(mut legacy) = pages.legacy.remove(&id) {
                        let mut items = Vec::with_capacity(parts.len());
                        for (offset, len) in parts {
                            cancel.check()?;
                            let mut item = pages.read(offset, len).map_err(|_| incomplete())?;
                            outputs
                                .stage(&mut pages, &id, &mut item, None)
                                .map_err(|_| incomplete())?;
                            items.push(item);
                            bytes += len;
                        }
                        legacy["items"] = Value::Array(items);
                        batch_turns.append(legacy).ok_or_else(incomplete)?;
                    } else {
                        let mut split_exits = (parts.len() > 1).then(HashSet::new);
                        for (offset, len) in parts.into_iter().rev() {
                            cancel.check()?;
                            // Merge overlapping snapshots immediately instead of retaining
                            // every version of a long-running command until the turn ends.
                            let mut part = pages.read(offset, len).map_err(|_| incomplete())?;
                            for item in part["items"].as_array_mut().ok_or_else(incomplete)? {
                                outputs
                                    .stage(&mut pages, &id, item, split_exits.as_mut())
                                    .map_err(|_| incomplete())?;
                            }
                            batch_turns.append(part).ok_or_else(incomplete)?;
                            bytes += len;
                        }
                    }
                    if bytes >= 2 * 1024 * 1024 || batch_turns.turns.len() >= 64 {
                        break;
                    }
                }
                if batch_turns.turns.is_empty() && !oldest {
                    break;
                }
                let mut batch = thread.take();
                batch["turns"] = batch_turns.finish();
                normalize_recovered_turns(&mut batch, &recovery_ids);
                let mut out = crate::runtime_work::transcript::project_handoff_messages(
                    &batch,
                    &device_id,
                    cancel,
                    &mut used,
                    &mut |turn, item| {
                        outputs
                            .restore(&mut pages, turn, item)
                            .map_err(|_| incomplete())
                    },
                )?;
                let legacy = (oldest && batch["historyMode"] == "legacy").then_some(&batch);
                handler.bind_history(&task_id, &thread_id, &mut out, legacy)?;
                for mut message in out {
                    cancel.check()?;
                    result
                        .prepared
                        .push_with_formatter(
                            &message,
                            OutputFormatter {
                                data: &mut pages.data,
                                strings: &outputs.strings,
                                state: StringState::Pending,
                            },
                        )
                        .and_then(|()| result.prepared.stage_batch(&handler.store))
                        .map_err(|err| AppIpcError::new("storage_error", err.to_string()))?;
                    if message["suppressedUserMessage"] == true {
                        continue;
                    }
                    // Context uses only prompt text, attachment counts and concise outcomes.
                    if let Some(object) = message.as_object_mut() {
                        object.remove("runtimeItems");
                        if let Some(blocks) = object.get_mut("blocks").and_then(Value::as_array_mut)
                        {
                            blocks.retain(|block| {
                                matches!(block["type"].as_str(), Some("command" | "exec"))
                            });
                        }
                    }
                    if result.first_user.is_none() && message["role"] == "user" {
                        result.first_user = Some(message.clone());
                    }
                    if result.tail.len() == HANDOFF_HISTORY_WINDOW * 2 {
                        result.tail.pop_front();
                        result.earlier_messages += 1;
                    }
                    result.tail.push_back(message);
                }
                oldest = false;
                batch
                    .as_object_mut()
                    .ok_or_else(incomplete)?
                    .remove("turns");
                thread = batch;
            }
            Ok(result)
        })
        .await
    }

    fn bind_history(
        &self,
        task_id: &str,
        thread_id: &str,
        out: &mut Vec<Value>,
        legacy: Option<&Value>,
    ) -> Result<(), AppIpcError> {
        let incomplete = || {
            AppIpcError::new(
                "handoff_history_incomplete",
                "Missing Codex history binding",
            )
        };
        let turns = out.iter().filter_map(|m| m["turnId"].as_str()).collect();
        let prompts: HashSet<_> = out
            .iter()
            .filter(|m| m["role"] == "user")
            .filter_map(|m| m["turnId"].as_str())
            .collect();
        let clients = out
            .iter()
            .filter_map(|m| m["clientUserMessageId"].as_str())
            .collect();
        let rows = self
            .store
            .read_indexed_task(task_id, |task, index| {
                let ordinals = index.matching(Some(thread_id), &turns, &clients);
                let mut bindings = Vec::with_capacity(ordinals.len());
                for ordinal in ordinals {
                    let row = task.runtime_handle["userMessagePresentations"]
                        .get(ordinal)
                        .ok_or_else(incomplete)?;
                    let mut binding = row.clone();
                    if row["turnId"]
                        .as_str()
                        .is_some_and(|id| prompts.contains(id))
                    {
                        binding["ensureVisible"] = Value::Bool(false);
                    }
                    bindings.push(binding);
                }
                Ok::<_, AppIpcError>(bindings)
            })
            .ok_or_else(incomplete)??;
        let presentations = filter_presentations_for_codex_thread(rows, thread_id);
        if !presentations.is_empty() {
            bind_native_user_presentations(out, &presentations);
            // A native turn can contain only an answer. Restore its saved
            // prompt once, before assigning segment-qualified IDs.
            let mut missing: HashMap<String, Vec<Value>> = HashMap::new();
            let mut existing = Vec::new();
            for row in presentations {
                if row["ensureVisible"] == true {
                    if let Some(id) = string_field(&row, "turnId") {
                        missing.entry(id).or_default().push(row);
                        continue;
                    }
                }
                existing.push(row);
            }
            attach_user_message_presentations_for_page(out, existing, &[], &[], false, false);
            if !missing.is_empty() {
                let mut restored = Vec::with_capacity(out.len() + missing.len());
                for message in out.drain(..) {
                    if let Some(rows) = message["turnId"].as_str().and_then(|id| missing.remove(id))
                    {
                        let mut prompts = Vec::new();
                        attach_user_message_presentations_for_page(
                            &mut prompts,
                            rows,
                            &[],
                            &[],
                            false,
                            false,
                        );
                        restored.extend(prompts);
                    }
                    restored.push(message);
                }
                *out = restored;
            }
        }
        if let Some(thread) = legacy {
            attach_legacy_thread_preview(out, thread, false);
        }
        // Namespace materialized Codex message/turn IDs with the outgoing thread ID so
        // fresh Codex threads on later hops (`Codex -> Claude -> Codex`) never collide
        // with prior segments' per-thread IDs (`turn-1`, `item-1`), while keeping
        // `clientUserMessageId` untouched for presentation and divider binding.
        let prefix = format!("{thread_id}:");
        for msg in out {
            if let Some(obj) = msg.as_object_mut() {
                if let Some(id) = obj.get("id").and_then(Value::as_str).map(str::to_owned) {
                    if !id.starts_with(&prefix) {
                        obj.insert("id".to_owned(), Value::String(format!("{prefix}{id}")));
                    }
                }
                if let Some(tid) = obj.get("turnId").and_then(Value::as_str).map(str::to_owned) {
                    if !tid.starts_with(&prefix) {
                        obj.insert("turnId".to_owned(), Value::String(format!("{prefix}{tid}")));
                    }
                }
            }
        }
        Ok(())
    }
}
