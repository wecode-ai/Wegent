// SPDX-License-Identifier: Apache-2.0
//! Public provider protocols from app.services.mcp_providers.providers.
use super::{McpServer, Value};
use brz_http::RequestHttp;
#[derive(Clone, Copy)]
pub(super) enum Provider {
    Bailian,
    ModelScope,
    Router,
}
use Provider::*;

impl Provider {
    pub(super) fn named(key: &str) -> Option<Self> {
        Some(match key {
            "bailian" => Bailian,
            "modelscope" => ModelScope,
            "mcp_router" => Router,
            _ => return None,
        })
    }
    pub(super) async fn fetch(
        self,
        http: RequestHttp<'_>,
        token: &str,
    ) -> Result<Vec<McpServer>, String> {
        let mut servers = vec![];
        for page in 1_u64.. {
            let req=match self {
Bailian=>http.get(format!("https://dashscope.aliyuncs.com/api/v1/mcps/user/list?pageNo={page}&pageSize=20")),
ModelScope=>http.get(format!("https://www.modelscope.cn/api/v1/mcp/services/operational?pageNum={page}&pageSize=20")),
Router=>http.post("https://api.mcprouter.to/v1/list-servers").map(|req|req.header("HTTP-Referer","https://cherry-ai.com").header("X-Title","Wegent").json(&serde_json::json!({"page":page,"limit":100})))
}.map_err(network)?;
            let response = req
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {token}"))
                .send()
                .await
                .map_err(network)?;
            match response.status().as_u16() {
                200..=299 => {}
                401 | 403 => return Err("unauthorized".into()),
                500 => return Err("server_error".into()),
                status => return Err(format!("http_error:{status}")),
            }
            let data: Value = response.json().await.map_err(|_| "error:Invalid JSON")?;
            let (items, total) = self.page(&data)?;
            servers.extend(items.iter().filter_map(|row| self.server(row, token)));
            if items.is_empty() || page.saturating_mul(20) >= total {
                break;
            }
        }
        Ok(servers)
    }
    fn page(self, data: &Value) -> Result<(&[Value], u64), String> {
        let (ok, items, total) = match self {
            Bailian => (data["success"] == true, "/data", data["total"].as_u64()),
            ModelScope => (
                data["Success"] == true,
                "/Data/Result",
                data["Data"]["total"].as_u64(),
            ),
            Router => (data["code"] == 0, "/data/servers", None),
        };
        if !ok {
            return Err("api_error".into());
        }
        Ok((
            data.pointer(items)
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default(),
            total.unwrap_or_default(),
        ))
    }
    fn server(self, row: &Value, token: &str) -> Option<McpServer> {
        let field = |k: &str| text(&row[k]);
        let (prefix, id, name, url, kind, provider, logo) = match self {
            Bailian => (
                "bailian",
                "id",
                "name",
                "/operationalUrl",
                "type",
                field("provider")
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "阿里云百炼".into()),
                field("logoUrl"),
            ),
            ModelScope => (
                "modelscope",
                "id",
                "chinese_name",
                "/operational_urls/0/url",
                "server_type",
                "ModelScope".into(),
                field("logo_url"),
            ),
            Router => (
                "mcprouter",
                "server_key",
                "title",
                "/server_url",
                "type",
                "MCPRouter".into(),
                None,
            ),
        };
        let id = field(id).filter(|s| !s.is_empty())?;
        let base_url = [url, "/operational_urls/0/url"]
            .into_iter()
            .find_map(|p| text(row.pointer(p)?).filter(|s| !s.is_empty()))?;
        Some(McpServer {
            id: format!("@{prefix}/{id}"),
            name: field(name).filter(|s| !s.is_empty()).unwrap_or_else(|| {
                if matches!(self, Bailian) {
                    "Unknown"
                } else {
                    "name"
                }
                .into()
            }),
            description: field("description"),
            server_type: field(kind)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "streamable-http".into()),
            base_url: Some(base_url),
            command: Some(String::new()),
            args: Some(vec![]),
            env: Some(Default::default()),
            headers: Some([("Authorization".into(), format!("Bearer {token}"))].into()),
            is_active: !matches!(self, Bailian)
                || row["active"].is_null()
                || brz_json::adapters::python_truthy(&row["active"]),
            provider,
            provider_url: None,
            logo_url: logo,
            tags: if matches!(self, Router) {
                None
            } else {
                row["tags"]
                    .as_array()
                    .map(|a| a.iter().filter_map(text).collect())
            },
            install_state: "not_installed".into(),
            installed_mcp_id: None,
            enabled: false,
        })
    }
}
fn text(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        _ => Some(v.to_string()),
    }
}
fn network(e: brz_http::Error) -> String {
    if e.is_timeout() {
        "timeout"
    } else if e.to_string().contains("proxy") {
        "proxy_error"
    } else {
        "connect_error"
    }
    .into()
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn public_catalogs() {
        for (provider, body, id, total) in [
            (
                Bailian,
                json!({"success":true,"total":21,"data":[{"id":1,"operationalUrl":"url","active":false}]}),
                "@bailian/1",
                21,
            ),
            (
                ModelScope,
                json!({"Success":true,"Data":{"total":2,"Result":[{"id":"2","operational_urls":[{"url":"url"}]}]}}),
                "@modelscope/2",
                2,
            ),
            (
                Router,
                json!({"code":0,"data":{"servers":[{"server_key":"3","server_url":"url"}]}}),
                "@mcprouter/3",
                0,
            ),
        ] {
            let (items, n) = provider.page(&body).unwrap();
            assert_eq!(n, total);
            let s = provider.server(&items[0], "test").unwrap();
            assert_eq!(s.id, id);
            assert_eq!(s.is_active, total != 21);
            assert!(provider.server(&json!({"id":3}), "test").is_none());
            assert!(provider.page(&json!({})).is_err());
        }
    }
}
