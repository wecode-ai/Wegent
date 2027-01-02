// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{complete_request, initialize, AcpError, Launch, Transport};
use serde_json::{json, Value};

#[derive(Clone, Copy)]
pub enum SessionCommand<'a> {
    Options,
    History,
    Rename(&'a str),
    Delete,
}

/// A management connection must not allocate a new agent session or attach
/// interactive tools. Its target is resolved by the owning executor.
pub struct SessionCatalog {
    transport: Transport,
    capabilities: Value,
    cwd: String,
    directories: std::sync::Arc<Vec<std::path::PathBuf>>,
}

impl SessionCatalog {
    pub async fn connect(launch: &Launch) -> Result<Self, AcpError> {
        let (mut transport, mut init) = initialize(launch).await?;
        if launch.gemini_proxy {
            super::providers::authenticate_gemini(&mut transport, &init).await?;
        }
        let cwd = launch
            .cwd
            .to_str()
            .ok_or(AcpError::InvalidResponse("invalid workspace"))?;
        Ok(Self {
            transport,
            capabilities: init["agentCapabilities"].take(),
            cwd: cwd.to_owned(),
            directories: launch.additional_directories.clone(),
        })
    }

    fn capabilities(&self) -> Value {
        let caps = &self.capabilities["sessionCapabilities"];
        json!({
            "list":caps["list"].is_object(),
            "options":caps["options"].is_object() && super::resume_method(&self.capabilities).is_some(),
            "history":self.capabilities["loadSession"] == true,
            "rename":caps["title"].is_object(),
            "delete":caps["delete"].is_object()
        })
    }

    pub async fn list(&mut self, id: &str, cursor: Option<&str>) -> Result<CatalogPage, AcpError> {
        let support = self.capabilities();
        let mut result = json!({"sessions":[]});
        if support["list"] == true {
            let mut params = json!({"cwd":self.cwd});
            if let Some(cursor) = cursor {
                params["cursor"] = json!(cursor);
            }
            result = complete_request(&mut self.transport, "session/list", params, |_| {}).await?;
        }
        CatalogPage::new(&result, &self.cwd, id, cursor, support)
    }

    pub async fn execute(
        &mut self,
        id: &str,
        command: SessionCommand<'_>,
        mut replay: impl FnMut(Value),
    ) -> Result<Value, AcpError> {
        let caps = &self.capabilities["sessionCapabilities"];
        let support = self.capabilities();
        let mut params = json!({"sessionId":id});
        let (name, method) = match command {
            SessionCommand::Options => {
                params["cwd"] = json!(self.cwd);
                ("options", "session/options")
            }
            SessionCommand::History => {
                params["cwd"] = json!(self.cwd);
                params["mcpServers"] = json!([]);
                ("history", "session/load")
            }
            SessionCommand::Rename(title) => {
                if !valid_title(title) {
                    return Err(AcpError::InvalidResponse(
                        "session title exceeds size limit",
                    ));
                }
                params["title"] = json!(title);
                ("rename", "session/set_title")
            }
            SessionCommand::Delete => ("delete", "session/delete"),
        };
        if matches!(name, "history" | "options")
            && caps["additionalDirectories"].is_object()
            && !self.directories.is_empty()
        {
            params["additionalDirectories"] = json!(self.directories.as_ref());
        }
        if support[name] != true {
            return Err(AcpError::InvalidResponse("unsupported session operation"));
        }
        let result = complete_request(&mut self.transport, method, params, |mut event| {
            if name == "history" && event["sessionId"] == id {
                replay(event["update"].take());
            }
        })
        .await?;
        if !result.is_object() || result.get("sessionId").is_some_and(|value| value != id) {
            return Err(AcpError::InvalidResponse("unexpected session response"));
        }
        let mut reply = json!({"capabilities":support});
        match name {
            "rename" => {
                let title = result["title"]
                    .as_str()
                    .filter(|title| valid_title(title))
                    .ok_or(AcpError::InvalidResponse("invalid stored session title"))?;
                reply["session"] = json!({"title":title});
            }
            "options" => {
                if let Some(mode) = result["modes"]["currentModeId"].as_str() {
                    reply["modes"] = json!({"currentModeId":mode});
                }
                reply["configOptions"] = Value::Array(
                    result["configOptions"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|option| {
                            let name = option["name"].as_str()?;
                            let value = &option["currentValue"];
                            (value.is_boolean() || value.is_string())
                                .then(|| json!({"name":name,"currentValue":value}))
                        })
                        .collect(),
                );
            }
            "history" if caps["close"].is_object() => {
                complete_request(
                    &mut self.transport,
                    "session/close",
                    json!({"sessionId":id}),
                    |_| {},
                )
                .await?;
            }
            _ => {}
        }
        Ok(reply)
    }
}

const PAGE_ROWS: usize = 32;
const PAGE_BYTES: usize = 64 * 1024;
const MAX_FIELD: usize = 4096;

struct Row {
    id: Box<str>,
    title: Option<Box<str>>,
    updated: Option<Box<str>>,
    bytes: usize,
}

impl Row {
    fn from_item(item: &Value, cwd: &str) -> Option<Self> {
        if item["cwd"] != cwd {
            return None;
        }
        let id = item["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= MAX_FIELD)?;
        let title = item["title"].as_str().filter(|s| valid_title(s));
        let updated = item["updatedAt"].as_str().filter(|s| s.len() <= 128);
        // Charge control characters at their longest JSON escape and include
        // the object keys, quotes, separators and array delimiters.
        let bytes = 128
            + [Some(id), title, updated]
                .into_iter()
                .flatten()
                .map(escaped_bytes)
                .sum::<usize>();
        Some(Self {
            id: id.into(),
            title: title.map(Into::into),
            updated: updated.map(Into::into),
            bytes,
        })
    }

    fn value(&self) -> Value {
        json!({"sessionId":self.id,"title":self.title,"updatedAt":self.updated})
    }
}

fn valid_title(value: &str) -> bool {
    value.len() <= MAX_FIELD && escaped_bytes(value) <= MAX_FIELD * 3
}

fn escaped_bytes(value: &str) -> usize {
    value
        .bytes()
        .map(|b| match b {
            0..=31 => 6,
            34 | 92 => 2,
            _ => 1,
        })
        .sum()
}

/// Project one provider response once. Only the executor can resolve row ownership.
pub struct CatalogPage {
    rows: Box<[Row]>,
    bytes: usize,
    pub next: Option<String>,
    current: Option<Row>,
    capabilities: Value,
}

impl CatalogPage {
    fn new(
        result: &Value,
        cwd: &str,
        id: &str,
        cursor: Option<&str>,
        capabilities: Value,
    ) -> Result<Self, AcpError> {
        let invalid = || AcpError::InvalidResponse("invalid session page");
        let next = result["nextCursor"].as_str();
        if next.is_some_and(|token| token.len() > MAX_FIELD || Some(token) == cursor) {
            return Err(invalid());
        }
        let mut bytes = 4096 + next.map_or(0, str::len);
        let mut current = None;
        let mut rows = Vec::new();
        for item in result["sessions"].as_array().ok_or_else(invalid)? {
            let Some(row) = Row::from_item(item, cwd) else {
                continue;
            };
            bytes += row.bytes + std::mem::size_of::<Row>();
            if bytes > MAX_SNAPSHOT {
                return Err(AcpError::InvalidResponse(
                    "session snapshot exceeds capacity",
                ));
            }
            if row.id.as_ref() == id {
                current = Some(row);
            } else {
                rows.push(row);
            }
        }
        Ok(Self {
            rows: rows.into_boxed_slice(),
            bytes,
            next: next.map(str::to_owned),
            current,
            capabilities,
        })
    }
    pub fn bytes(&self) -> usize {
        self.bytes
    }
    /// Include the executor's task identifier in the database and UI budget.
    pub fn owned_row_bytes(&self, index: usize, owner: &str) -> usize {
        self.rows[index].bytes + escaped_bytes(owner)
    }

    pub fn slice(&self, offset: usize) -> (Value, Option<usize>) {
        let mut reply = json!({"capabilities":self.capabilities});
        if let Some(current) = &self.current {
            reply["session"] = current.value();
        }
        let mut remaining = PAGE_BYTES;
        let mut candidates = Vec::new();
        for row in self.rows.iter().skip(offset).take(PAGE_ROWS) {
            let Some(next) = remaining.checked_sub(row.bytes) else {
                break;
            };
            candidates.push(row.value());
            remaining = next;
        }
        let end = offset + candidates.len();
        reply["candidates"] = Value::Array(candidates);
        (reply, (end < self.rows.len()).then_some(end))
    }
}

const MAX_SNAPSHOT: usize = 32 * 1024 * 1024;

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn catalog_filters_large_pages_before_ownership_lookups() {
        for title in [
            "".to_owned(),
            "x".repeat(MAX_FIELD),
            "\x01".repeat(MAX_FIELD / 2),
        ] {
            let rows: Vec<_> = (0..PAGE_ROWS + 1)
                .map(|n| json!({"cwd":"/","sessionId":n.to_string(),"title":title}))
                .collect();
            let page = json!({"sessions":rows,"nextCursor":"after"});
            let page = CatalogPage::new(&page, "/", "current", Some("before"), json!({})).unwrap();
            let mut offset = 0;
            loop {
                let (reply, next) = page.slice(offset);
                let batch = reply["candidates"].as_array().unwrap();
                assert!(!batch.is_empty() && batch.len() <= PAGE_ROWS);
                assert!(serde_json::to_vec(batch).unwrap().len() <= PAGE_BYTES);
                assert_eq!(batch[0]["sessionId"], offset.to_string());
                offset += batch.len();
                if offset == rows.len() {
                    assert!(next.is_none());
                    assert_eq!(page.next.as_deref(), Some("after"));
                    break;
                }
                assert_eq!(next, Some(offset));
            }
        }
    }

    #[tokio::test]
    async fn catalog_filters_replay_and_never_creates_a_session() {
        let script = r#"
read_method() {
  IFS= read -r line || exit 10
  case "$line" in *"\"method\":\"$1\""*) ;; *) exit 11 ;; esac
}
read_method initialize
echo '{"id":0,"jsonrpc":"2.0","result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"list":{},"options":{},"title":{},"delete":{}}}}}'
read_method session/list
echo '{"id":1,"jsonrpc":"2.0","result":{"sessions":[{"cwd":"/tmp","sessionId":"other","title":"private"},{"cwd":"/other","sessionId":"mine","title":"wrong root"}],"nextCursor":"next"}}'
read_method session/list
case "$line" in *'"cursor":"next"'*) ;; *) exit 12 ;; esac
echo '{"id":2,"jsonrpc":"2.0","result":{"sessions":[{"cwd":"/tmp","sessionId":"mine","title":"owned"}]}}'
read_method session/options
echo '{"id":3,"jsonrpc":"2.0","result":{"configOptions":[]}}'
read_method session/load
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{"content":{"text":"hidden"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"mine","update":{"content":{"text":"visible"}}}}'
echo '{"id":4,"jsonrpc":"2.0","result":{}}'
read_method session/set_title
case "$line" in *'"title":"changed"'*) ;; *) exit 13 ;; esac
echo '{"id":5,"jsonrpc":"2.0","result":{"title":"Changed"}}'
read_method session/delete
case "$line" in *'"sessionId":"mine"'*) ;; *) exit 14 ;; esac
echo '{"id":6,"jsonrpc":"2.0","result":{}}'
"#;
        let launch = Launch::stdio(
            "/bin/sh".into(),
            vec!["-c".into(), script.into()],
            "/tmp".into(),
        );
        let mut catalog = SessionCatalog::connect(&launch).await.unwrap();
        let page = catalog.list("mine", None).await.unwrap();
        assert!(page.slice(0).0.get("session").is_none());
        let page = catalog.list("mine", page.next.as_deref()).await.unwrap();
        assert_eq!(page.slice(0).0["session"]["title"], "owned");
        let options = catalog
            .execute("mine", SessionCommand::Options, |_| {})
            .await
            .unwrap();
        assert_eq!(options["configOptions"], json!([]));
        let mut events = vec![];
        catalog
            .execute("mine", SessionCommand::History, |event| events.push(event))
            .await
            .unwrap();
        assert_eq!(events, vec![json!({"content":{"text":"visible"}})]);
        let renamed = catalog
            .execute("mine", SessionCommand::Rename("changed"), |_| {})
            .await
            .unwrap();
        assert_eq!(renamed["session"]["title"], "Changed");
        catalog
            .execute("mine", SessionCommand::Delete, |_| {})
            .await
            .unwrap();
    }
}
