// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Correction web search is restricted to the deployment's configured engines.
use super::*;
use crate::llm_proxy::model_config::Protocol;
use brz_redis::RedisService;
use wegent_python_compat::json_compat::{python_json_value_no_ascii, python_str};

fn engine(config: &Value, selected: Option<&str>) -> Option<Value> {
    let engines = config["engines"].as_object()?;
    selected
        .filter(|s| !s.is_empty())
        .and_then(|name| engines.get(name))
        .or_else(|| engines.values().next())
        .cloned()
}

fn string<'a>(config: &'a Value, key: &str, default: &'a str) -> &'a str {
    config[key].as_str().unwrap_or(default)
}

fn results(config: &Value, data: &Value, limit: u64) -> Vec<Value> {
    let path = string(config, "response_path", "");
    let rows = path
        .split('.')
        .filter(|s| !s.is_empty())
        .fold(data, |v, key| &v[key]);
    let count = limit.min(config["max_results"].as_u64().unwrap_or(10));
    rows.as_array().into_iter().flatten().take(count as usize).filter(|v|v.is_object()).map(|row|{
        let field=|key:&str,default:&str|{
            let value=&row[string(config,key,default)];
            if value.is_null(){String::new()}else{python_str(value).trim().to_owned()}
        };
        json!({"title":field("title_field","title"),"url":field("url_field","url"),"snippet":field("snippet_field","snippet"),"content":field("content_field","main_content")})
    }).collect()
}

async fn execute(
    http: &brz_http::RequestHttp<'_>,
    selection: Option<&str>,
    args: &Value,
) -> Option<Value> {
    let query = args["query"].as_str()?;
    let limit = args["max_results"].as_u64().unwrap_or(10);
    let config = crate::config::env_or_dotenv("WEB_SEARCH_ENABLED")
        .filter(|flag| {
            matches!(
                flag.trim().to_ascii_lowercase().as_str(),
                "true" | "1" | "yes" | "on"
            )
        })
        .and_then(|_| crate::config::env_or_dotenv("WEB_SEARCH_ENGINES"))
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| engine(&v, selection));
    let Some(config) = config.filter(|v| v["base_url"].as_str().is_some_and(|s| !s.is_empty()))
    else {
        return Some(
            json!({"error":"Web search service not configured. Set WEB_SEARCH_ENABLED=true and configure WEB_SEARCH_ENGINES."}),
        );
    };
    let mut params = json!({});
    params[string(&config, "query_param", "q")] = json!(query);
    if let Some(extra) = config["extra_params"].as_object() {
        for (key, value) in extra {
            params[key] = value.clone();
        }
    }
    if config.get("limit_param").is_none() {
        params["limit"] = json!(limit);
    } else if let Some(key) = config["limit_param"].as_str().filter(|s| !s.is_empty()) {
        params[key] = json!(limit);
    }
    let mut request = http
        .get(config["base_url"].as_str()?)
        .ok()?
        .query(&params)
        .timeout(std::time::Duration::from_secs(
            config["timeout"].as_u64().unwrap_or(10),
        ));
    if let Some(headers) = config["auth_header"].as_object() {
        for (name, value) in headers {
            request = request.header(name.as_str(), value.as_str()?);
        }
    }
    let response = request.send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let data: Value = serde_json::from_slice(&response.bytes().await.ok()?).ok()?;
    let rows = results(&config, &data, limit);
    Some(json!({"query":query,"results":rows,"count":rows.len()}))
}

pub(super) fn enable(payload: &mut Value, protocol: Protocol) {
    let schema = json!({"type":"object","properties":{"query":{"type":"string"},"max_results":{"type":["integer","null"]}},"required":["query"]});
    let description = "Search the web for information. Returns a list of relevant web pages with titles, URLs, and snippets.";
    let function = json!({"name":"web_search","description":description,"parameters":schema});
    let tool = match protocol {
        Protocol::AnthropicMessages => {
            json!({"name":"web_search","description":description,"input_schema":schema})
        }
        Protocol::OpenAiChatCompletions => json!({"type":"function","function":function}),
        Protocol::OpenAiResponses => {
            json!({"type":"function","name":"web_search","description":description,"parameters":schema})
        }
    };
    payload["tools"]
        .as_array_mut()
        .expect("correction tools")
        .push(tool);
    // Consume a complete tool-call batch, including every id needed by the next turn.
    payload["stream"] = json!(false);
}

pub(super) async fn follow_up(
    socketio_redis: Option<&RedisService>,
    http: &brz_http::RequestHttp<'_>,
    body: &CorrectionRequest,
    protocol: Protocol,
    payload: &mut Value,
    reply: &Value,
) -> Option<()> {
    let (messages, calls) = match protocol {
        Protocol::AnthropicMessages => ("messages", reply["content"].as_array()?),
        Protocol::OpenAiChatCompletions => (
            "messages",
            reply["choices"][0]["message"]["tool_calls"].as_array()?,
        ),
        Protocol::OpenAiResponses => ("input", reply["output"].as_array()?),
    };
    let history = payload[messages].as_array_mut()?;
    match protocol {
        Protocol::AnthropicMessages => history.push(json!({"role":"assistant","content":calls})),
        Protocol::OpenAiChatCompletions => history.push(reply["choices"][0]["message"].clone()),
        Protocol::OpenAiResponses => history.extend(calls.iter().cloned()),
    }
    let mut blocks = Vec::new();
    let mut searched = false;
    for call in calls {
        let function = call.get("function").unwrap_or(call);
        if function["name"] != "web_search" {
            continue;
        }
        let id = call.get("call_id").or_else(|| call.get("id"))?.as_str()?;
        let args = if protocol == Protocol::AnthropicMessages {
            function["input"].clone()
        } else {
            serde_json::from_str(function["arguments"].as_str()?).ok()?
        };
        body.emit(
            socketio_redis,
            "correction:progress",
            json!({"stage":"verifying_facts","tool_name":"web_search"}),
        )
        .await;
        let result = execute(http, body.search_engine.as_deref(), &args)
            .await
            .unwrap_or_else(|| json!({"error":"Web search failed"}));
        let output = python_json_value_no_ascii(&result);
        match protocol {
            Protocol::AnthropicMessages => {
                blocks.push(json!({"type":"tool_result","tool_use_id":id,"content":output}))
            }
            Protocol::OpenAiChatCompletions => {
                history.push(json!({"role":"tool","tool_call_id":id,"content":output}))
            }
            Protocol::OpenAiResponses => {
                history.push(json!({"type":"function_call_output","call_id":id,"output":output}))
            }
        }
        searched = true;
    }
    if !blocks.is_empty() {
        history.push(json!({"role":"user","content":blocks}));
    }
    searched.then_some(())
}

#[test]
fn engine_selection_uses_server_config_and_limits_results() {
    let config = json!({"engines":{"a":{"response_path":"data.hits","title_field":"heading","max_results":1},"b":{"max_results":3}}});
    assert_eq!(engine(&config, Some("b")).unwrap()["max_results"], 3);
    let fallback = engine(&config, Some("unknown")).unwrap();
    let rows = results(
        &fallback,
        &json!({"data":{"hits":[{"heading":" result ","main_content":"body"},{"heading":"second"}]}}),
        10,
    );
    assert_eq!(
        rows,
        json!([{"title":"result","url":"","snippet":"","content":"body"}])
            .as_array()
            .unwrap()
            .clone()
    );
}
