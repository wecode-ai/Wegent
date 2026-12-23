// SPDX-License-Identifier: Apache-2.0
use super::*;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use transform::path;

pub(super) struct Batch {
    pub rows: Vec<Value>,
    pub progress: Value,
    pub rejected: Vec<Value>,
}

fn grant(project: i64, alias: &str) -> Result<Value> {
    if alias.is_empty()
        || alias.len() > 64
        || !alias
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        return Err(invalid("credential"));
    }
    let raw = crate::config::env_or_dotenv(&format!("WEGENT_SOURCE_{project}_{alias}"))
        .ok_or_else(|| invalid("credential"))?;
    let grant: Value = serde_json::from_str(&raw).map_err(|_| invalid("credential"))?;
    let fields = grant.as_object().ok_or_else(|| invalid("credential"))?;
    if fields.keys().any(|field| {
        !matches!(
            field.as_str(),
            "url"
                | "method"
                | "headers"
                | "body"
                | "cursorParameter"
                | "sinceParameter"
                | "privateAddress"
                | "signingKey"
                | "allowJoin"
        )
    }) {
        return Err(invalid("credential"));
    }
    Ok(grant)
}

async fn download(url: &str, g: &Value, body: Option<&Value>) -> Result<Vec<u8>> {
    let address = g
        .get("privateAddress")
        .map(|v| text(v).parse().map_err(|_| invalid("credential")))
        .transpose()?;
    let mut headers = g.get("headers").cloned().unwrap_or(json!({}));
    if !headers.is_object() {
        return Err(invalid("credential"));
    }
    if let Some(key) = g.get("signingKey") {
        if text(key).is_empty() {
            return Err(invalid("credential"));
        }
        let stamp = now().to_string();
        let mut mac = Hmac::<Sha256>::new_from_slice(text(key).as_bytes())
            .map_err(|_| invalid("credential"))?;
        mac.update(
            format!(
                "{stamp}\n{}\n{url}\n",
                if body.is_some() { "POST" } else { "GET" }
            )
            .as_bytes(),
        );
        if let Some(body) = body {
            mac.update(body.to_string().as_bytes());
        }
        headers["X-Source-Time"] = json!(stamp);
        headers["X-Source-Signature"] = json!(format!("{:x}", mac.finalize().into_bytes()));
    }
    wegent_network_policy::public_download::source(
        url,
        4 * 1024 * 1024,
        Some(&headers),
        body,
        address,
    )
    .await
    .map_err(|_| invalid("download"))
}

fn token(value: &Value) -> Result<Option<String>> {
    match value {
        Value::Null => Ok(None),
        Value::String(s) if s.is_empty() => Ok(None),
        Value::String(s) if s.len() <= 2048 => Ok(Some(s.clone())),
        Value::Number(n) => Ok(Some(n.to_string())),
        _ => Err(invalid("page")),
    }
}

impl Config {
    fn progress(&self, input: &Value, old: &Value) -> Result<Value> {
        let Some(p) = &self.page else {
            return Ok(Value::Null);
        };
        let cursor = token(path(input, &p.next))?;
        if cursor.is_some() && cursor == token(&old["cursor"])? {
            return Err(invalid("page"));
        }
        let mut watermark = old["watermark"].clone();
        if let Some(field) = &p.watermark
            && cursor.is_none()
        {
            if let Some(v) = token(path(input, field))? {
                watermark = json!(v);
            }
        }
        Ok(json!({"cursor":cursor,"watermark":watermark}))
    }

    async fn fetch(
        &self,
        state: &AppState,
        project: i64,
        actor: i32,
        old: &Value,
    ) -> Result<Vec<u8>> {
        if self.method == "CONNECTOR" {
            let value = wegent_connector_apps::read_project_tool(
                &state.mysql,
                actor,
                &self.url,
                self.body.as_ref().ok_or_else(denied)?,
            )
            .await
            .ok_or_else(|| invalid("connector"))?;
            return serde_json::to_vec(&value).map_err(|_| invalid("json"));
        }
        let g = if let Some(alias) = &self.credential {
            let grant = grant(project, alias)?;
            if grant["url"] != self.url
                || grant["method"] != self.method
                || !grant["headers"].is_object()
                || (self.method == "POST"
                    && grant["body"] != *self.body.as_ref().unwrap_or(&Value::Null))
                || self.page.as_ref().is_some_and(|p| {
                    grant["cursorParameter"] != p.parameter
                        || grant["sinceParameter"] != json!(p.since)
                })
            {
                return Err(invalid("credential"));
            }
            grant
        } else {
            Value::Null
        };
        let mut url = url::Url::parse(&self.url).map_err(|_| invalid("url"))?;
        if let Some(p) = &self.page {
            if let Some(cursor) = token(&old["cursor"])? {
                url.query_pairs_mut().append_pair(&p.parameter, &cursor);
            }
            if let Some(since) = &p.since
                && let Some(w) = token(&old["watermark"])?
            {
                url.query_pairs_mut().append_pair(since, &w);
            }
        }
        download(
            url.as_str(),
            &g,
            (self.method == "POST").then_some(self.body.as_ref().unwrap_or(&Value::Null)),
        )
        .await
    }
    async fn extra_data(&self, project: i64) -> Result<Vec<Value>> {
        futures_util::future::try_join_all(self.extra.iter().map(|alias| async move {
            let g = grant(project, alias)?;
            if g["method"] != "GET" || g["allowJoin"] != true {
                return Err(invalid("credential"));
            }
            let bytes = download(text(&g["url"]), &g, None).await?;
            serde_json::from_slice(&bytes).map_err(|_| invalid("json"))
        }))
        .await
    }
    pub async fn read(
        &self,
        state: &AppState,
        project: i64,
        actor: i32,
        old: &Value,
        push: Option<&Value>,
    ) -> Result<Batch> {
        let (bytes, extra) = if self.method == "PUSH" {
            (
                serde_json::to_vec(push.ok_or_else(|| invalid("payload"))?)
                    .map_err(|_| invalid("json"))?,
                vec![],
            )
        } else {
            tokio::time::timeout(Duration::from_secs(25), async {
                tokio::try_join!(
                    self.fetch(state, project, actor, old),
                    self.extra_data(project)
                )
            })
            .await
            .map_err(|_| invalid("timeout"))??
        };
        if bytes.len() > 4194304 {
            return Err(invalid("size"));
        }
        let c = self.clone();
        let old = old.clone();
        tokio::task::spawn_blocking(move || {
            if c.format != "json" {
                let value = if c.format == "text" {
                    Value::String(String::from_utf8(bytes).map_err(|_| invalid("text"))?)
                } else {
                    Value::String(bytes.iter().map(|b| format!("{b:02x}")).collect())
                };
                let (rows, rejected) = c.normalize(&value)?;
                return Ok(Batch {
                    rows,
                    progress: Value::Null,
                    rejected,
                });
            }
            let mut input: Value = serde_json::from_slice(&bytes).map_err(|_| invalid("json"))?;
            let progress = c.progress(&input, &old)?;
            if !extra.is_empty() {
                input = json!({"data":input,"extra":extra});
            }
            let (rows, rejected) = c.normalize(&input)?;
            Ok(Batch {
                rows,
                progress,
                rejected,
            })
        })
        .await
        .map_err(|_| invalid("script"))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_terminal_page_commits_the_watermark() {
        let c = Config::parse(json!({
            "url":"https://example.org/items","method":"GET","format":"json","interval":1,
            "name":"Items","enabled":true,"importExisting":false,
            "transform":{"list":"items","key":"id","title":"name"},
            "page":{"parameter":"after","next":"meta.next","since":"since","watermark":"meta.until"}
        }))
        .unwrap();
        let page =
            json!({"items":[{"id":"a","name":"A"},{"id":"b"}],"meta":{"next":"n","until":11}});
        let (rows, rejected) = c.normalize(&page).unwrap();
        assert_eq!((rows.len(), rejected.len()), (1, 1));
        let pending = c.progress(&page, &json!({"watermark":"10"})).unwrap();
        assert_eq!(pending, json!({"cursor":"n","watermark":"10"}));
        assert!(c.progress(&page, &pending).is_err());
        assert_eq!(
            c.progress(&json!({"meta":{"next":null,"until":12}}), &pending)
                .unwrap(),
            json!({"cursor":null,"watermark":"12"})
        );
    }
}
