// SPDX-License-Identifier: Apache-2.0
use super::*;
use rquickjs::{Context, Runtime};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::time::{Duration, Instant};

// Bound SQL batches and memory for untrusted arrays of very small values.
pub(super) const MAX_ROWS: usize = 4096;

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Config {
    pub name: String,
    pub url: String,
    pub method: String,
    pub format: String,
    pub interval: i64,
    pub import_existing: bool,
    pub enabled: bool,
    pub transform: Value,
    #[serde(default)]
    pub body: Option<Value>,
    #[serde(default)]
    pub credential: Option<String>,
    #[serde(default)]
    pub page: Option<Page>,
    #[serde(default)]
    pub extra: Vec<String>,
    pub automation_rule_id: Option<String>,
}
#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Page {
    pub parameter: String,
    pub next: String,
    #[serde(default)]
    pub watermark: Option<String>,
    #[serde(default)]
    pub since: Option<String>,
}
impl Config {
    pub fn parse(value: Value) -> Result<Self> {
        let c: Self = serde_json::from_value(value).map_err(|_| invalid("config"))?;
        if c.extra.len() > 4
            || !c.extra.is_empty()
                && (!c.transform.is_string() || c.format != "json" || c.method == "PUSH")
        {
            return Err(invalid("extra"));
        }
        if let Some(p) = &c.page {
            if c.method != "GET"
                || c.format != "json"
                || p.parameter.is_empty()
                || p.next.is_empty()
                || p.since.is_some() != p.watermark.is_some()
                || p.since
                    .as_ref()
                    .is_some_and(|s| s.is_empty() || s == &p.parameter)
                || p.watermark.as_ref().is_some_and(String::is_empty)
            {
                return Err(invalid("page"));
            }
        }
        if matches!(c.method.as_str(), "CONNECTOR" | "PUSH") {
            if c.format != "json"
                || c.credential.is_some()
                || (c.method == "CONNECTOR"
                    && (wegent_protocol::connector::split_tool(&c.url).is_none()
                        || !c.body.as_ref().is_some_and(Value::is_object)))
            {
                return Err(invalid("provider"));
            }
        } else {
            let url = url::Url::parse(&c.url).map_err(|_| invalid("url"))?;
            if url.scheme() != "https"
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
                || url.query_pairs().any(|(k, _)| {
                    [
                        "token",
                        "password",
                        "secret",
                        "api_key",
                        "apikey",
                        "authorization",
                        "credential",
                        "cookie",
                    ]
                    .iter()
                    .any(|p| k.to_lowercase().contains(p))
                })
            {
                return Err(invalid("url"));
            }
        }
        if c.name.trim().is_empty()
            || c.name.chars().count() > 100
            || !matches!(c.method.as_str(), "GET" | "POST" | "CONNECTOR" | "PUSH")
            || !matches!(c.format.as_str(), "json" | "text" | "hex")
            || c.interval < 1
            || c.interval > 525600
            || c.url.len() > 4096
            || c.credential.as_ref().is_some_and(|s| {
                s.is_empty()
                    || s.len() > 64
                    || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            })
        {
            return Err(invalid("config"));
        }
        if c.transform.is_object() {
            if c.format != "json"
                || ["key", "title"]
                    .iter()
                    .any(|k| text(&c.transform[k]).is_empty())
            {
                return Err(invalid("mapping"));
            }
        } else if text(&c.transform).is_empty() || text(&c.transform).len() > 131072 {
            return Err(invalid("script"));
        }
        Ok(c)
    }
    #[cfg(test)]
    pub fn convert(&self, bytes: Vec<u8>) -> Result<Vec<Value>> {
        let input = match self.format.as_str() {
            "json" => serde_json::from_slice(&bytes).map_err(|_| invalid("json"))?,
            "text" => Value::String(String::from_utf8(bytes).map_err(|_| invalid("text"))?),
            _ => Value::String(bytes.iter().map(|b| format!("{b:02x}")).collect()),
        };
        self.normalize(&input).and_then(|(rows, rejected)| {
            if !rejected.is_empty() && rows.is_empty() {
                Err(invalid("row"))
            } else {
                Ok(rows)
            }
        })
    }
    pub fn normalize(&self, input: &Value) -> Result<(Vec<Value>, Vec<Value>)> {
        let map = &self.transform;
        let output;
        let result = if let Some(script) = map.as_str() {
            output = sandbox(script, input).map_err(|_| invalid("script"))?;
            &output
        } else {
            path(input, text(&map["list"]))
        };
        let rows = result.as_array().ok_or_else(|| invalid("list"))?;
        if rows.len() > MAX_ROWS {
            return Err(invalid("pageSize"));
        }
        let mut ids = HashSet::new();
        let mut out = Vec::new();
        let mut rejected = vec![];
        for row in rows {
            let mut candidate = if map.is_string() {
                row.clone()
            } else {
                let mut record = json!({});
                for field in [
                    "key",
                    "title",
                    "description",
                    "tags",
                    "priority",
                    "due_at",
                    "start_at",
                ] {
                    let path_key = text(&map[field]);
                    if !path_key.is_empty() {
                        record[field] = path(row, path_key).clone()
                    }
                }
                record
            };
            if !candidate.is_object() {
                candidate = json!({})
            }
            match self.validate_row(&candidate) {
                Ok(record) => {
                    if ids.insert(text(&record["key"]).to_owned()) {
                        out.push(record);
                    }
                }
                Err(_) => rejected.push(candidate),
            }
        }
        Ok((out, rejected))
    }

    pub(super) fn validate_row(&self, row: &Value) -> Result<Value> {
        let key = match &row["key"] {
            Value::String(s) if !s.trim().is_empty() && s.len() <= 512 => s.trim().to_string(),
            Value::Number(n)
                if n.as_i64()
                    .is_some_and(|v| v.unsigned_abs() <= 9007199254740991) =>
            {
                n.to_string()
            }
            _ => return Err(invalid("key")),
        };
        let mut record = json!({"key":key});
        let title = text(&row["title"]);
        let description = text(&row["description"]);
        if title.is_empty() || title.chars().count() > 255 {
            return Err(invalid("title"));
        }
        if (!row["description"].is_null() && !row["description"].is_string())
            || description.len() > 65535
        {
            return Err(invalid("description"));
        }
        record["title"] = json!(title);
        record["description"] = json!(description);
        for field in ["priority", "tags", "due_at", "start_at"] {
            if !row[field].is_null() {
                record[field] = row[field].clone()
            }
        }
        Ok(record)
    }
}
pub(super) fn path<'a>(mut node: &'a Value, path: &str) -> &'a Value {
    if !path.is_empty() {
        for k in path.split('.') {
            node = if node.is_array() {
                &node[k.parse::<usize>().unwrap_or(usize::MAX)]
            } else {
                &node[k]
            };
        }
    }
    node
}

// Only plain JSON crosses this boundary. No modules, host callbacks, network or filesystem.
fn sandbox(script: &str, input: &Value) -> anyhow::Result<Value> {
    let rt = Runtime::new()?;
    rt.set_memory_limit(64 * 1024 * 1024);
    rt.set_max_stack_size(512 * 1024);
    let deadline = Instant::now() + Duration::from_secs(2);
    rt.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    let ctx = Context::full(&rt)?;
    let output = ctx.with(|ctx| -> rquickjs::Result<String> {
        ctx.globals().set("payload", input.to_string())?;
        ctx.eval(format!(
            "JSON.stringify(({}\n)(JSON.parse(payload)))",
            script
        ))
    })?;
    anyhow::ensure!(output.len() <= 8 * 1024 * 1024);
    Ok(serde_json::from_str(&output)?)
}
