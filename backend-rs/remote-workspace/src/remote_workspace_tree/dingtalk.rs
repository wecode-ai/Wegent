// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Deliver an authorized workspace file through the caller's bound DingTalk bot.
use std::{
    io::{Cursor, Write},
    time::Duration,
};

use brz_http::Client;
use brz_http_server::StatusCode;
use brz_mysql::Mysql;
use serde_json::{Value, json};
use wegent_http_compat::FastApiError;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

#[brz_http_server::post("/api/tasks/:task_id/remote-workspace/send-to-dingtalk",group=remote_workspace_tree)]
async fn send_remote_workspace_file_to_dingtalk(
    #[inject(rwt)] state: &crate::TreeState,
    task_id: u64,
    #[auth] current_user: crate::auth::SessionUser,
    path: Option<String>,
) -> Result<Value, FastApiError> {
    let path = path.ok_or_else(|| {
        FastApiError::validation(
            json!([{"type":"missing","loc":["query","path"],"msg":"Field required","input":null}]),
        )
    })?;
    let (content, _, normalized) =
        super::file::fetch_file(state, task_id, i64::from(current_user.id), &path)
            .await
            .map_err(|e| FastApiError::detail(e.status(), e.detail()))?;
    let filename = normalized
        .rsplit('/')
        .next()
        .filter(|v| !v.is_empty())
        .unwrap_or("download");
    let sender = resolve_binding(&state.mysql, current_user.id).await?;
    sender
        .send(&state.http, filename, &content.0)
        .await
        .map_err(|reason| {
            FastApiError::detail(
                StatusCode::BAD_GATEWAY,
                format!("Failed to send file via DingTalk robot: {reason}"),
            )
        })?;
    Ok(json!({"message":"File sent via DingTalk","filename":filename}))
}

struct Sender {
    client_id: String,
    secret: String,
    recipient: String,
}

async fn resolve_binding(mysql: &impl Mysql, user: i32) -> Result<Sender, FastApiError> {
    let query = crate::auth::USER_BY_NAME_QUERY
        .replace("users.user_name = ?", &format!("users.id = {user}"));
    let row: Option<crate::auth::UserRow> = mysql
        .fetch_optional(query, ())
        .await
        .map_err(|_| FastApiError::internal())?;
    let preferences = row
        .and_then(|r| serde_json::from_str::<Value>(&r.preferences).ok())
        .unwrap_or_default();
    for (id, binding) in preferences["im_channels"].as_object().into_iter().flatten() {
        if binding["channel_type"] != "dingtalk"
            || !binding["sender_id"].is_string()
            || ["sender_staff_id", "last_active_at", "last_conversation_id"]
                .into_iter()
                .any(|key| !binding[key].is_null() && !binding[key].is_string())
        {
            continue;
        }
        let Ok(id) = id.parse::<i64>() else { continue };
        let sql = format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id} AND kinds.kind = 'Messager' AND kinds.is_active = true LIMIT 1"
        );
        let channel: Option<KindRow> = mysql
            .fetch_optional(sql, ())
            .await
            .map_err(|_| FastApiError::internal())?;
        let Some(channel) = channel else { continue };
        let spec = &channel.json.0["spec"];
        if spec["channelType"] != "dingtalk" {
            continue;
        }
        let Some(recipient) = ["sender_staff_id", "sender_id"]
            .iter()
            .find_map(|k| binding[*k].as_str().filter(|s| !s.is_empty()))
        else {
            continue;
        };
        let config = &spec["config"];
        let credential = |name: &str| {
            config[name]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    FastApiError::detail(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "DingTalk channel is missing client_id or client_secret configuration",
                    )
                })
        };
        let client_id = credential("client_id")?.to_owned();
        let secret =
            wegent_identity::sensitive_data::decrypt_sensitive_data(credential("client_secret")?)
                .map_err(|_| FastApiError::internal())?;
        return Ok(Sender {
            client_id,
            secret,
            recipient: recipient.into(),
        });
    }
    Err(FastApiError::json_body(
        StatusCode::BAD_REQUEST,
        json!({"detail":{"error_code":"no_dingtalk_binding","message":"No DingTalk channel binding found for this user. Please find the WegentBot robot in DingTalk and send '绑定' to bind your account."}}),
    ))
}

fn prepare(filename: &str, content: &[u8]) -> anyhow::Result<(String, String, Vec<u8>)> {
    let extension = filename
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(
        extension.as_str(),
        "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "zip" | "pdf" | "rar"
    ) {
        return Ok((filename.into(), extension, content.to_vec()));
    }
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let safe_name = filename
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !matches!(*s, "" | "." | ".."))
        .unwrap_or("download");
    zip.start_file(
        safe_name,
        zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated),
    )?;
    zip.write_all(content)?;
    Ok((
        format!("{filename}.zip"),
        "zip".into(),
        zip.finish()?.into_inner(),
    ))
}

impl Sender {
    async fn upload(&self, http: &Client, name: &str, data: Vec<u8>) -> anyhow::Result<String> {
        let credentials = http
            .get("https://oapi.dingtalk.com/gettoken")?
            .query(&[("appkey", &self.client_id), ("appsecret", &self.secret)])
            .timeout(Duration::from_secs(10))
            .send()
            .await?;
        anyhow::ensure!(credentials.status().is_success(), "token request failed");
        let credentials = credentials.json::<Value>().await?;
        let token = credentials["access_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow::anyhow!("missing token"))?;
        let boundary = wegent_identity::random_token_urlsafe(24);
        let filename = name
            .replace('\r', "%0D")
            .replace('\n', "%0A")
            .replace('"', "%22")
            .replace('\\', "\\\\");
        let mut body=format!("--{boundary}\r\nContent-Disposition: form-data; name=\"type\"\r\n\r\nfile\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"media\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
        body.extend_from_slice(&data);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let response = http
            .post("https://oapi.dingtalk.com/media/upload")?
            .query(&[("access_token", token)])
            .header(
                "content-type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(body)
            .timeout(Duration::from_secs(60))
            .send()
            .await?;
        anyhow::ensure!(response.status().is_success(), "upload failed");
        let value = response.json::<Value>().await?;
        anyhow::ensure!(
            value["errcode"].as_i64().unwrap_or(0) == 0,
            "upload rejected"
        );
        value["media_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| anyhow::anyhow!("missing media ID"))
    }

    async fn send(&self, http: &Client, filename: &str, data: &[u8]) -> Result<(), String> {
        let (name, kind, data) =
            prepare(filename, data).map_err(|_| "Failed to wrap file in ZIP")?;
        let media_id = self
            .upload(http, &name, data)
            .await
            .map_err(|_| format!("Media upload failed for '{name}'"))?;
        let response = http
            .post("https://api.dingtalk.com/v1.0/oauth2/accessToken")
            .map_err(|_| "Invalid token endpoint")?
            .json(&json!({"appKey":self.client_id,"appSecret":self.secret}))
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|_| "Failed to get access token")?;
        let status = response.status();
        let credentials = response
            .json::<Value>()
            .await
            .map_err(|_| "Invalid access token response")?;
        if !status.is_success() || credentials.get("code").is_some() {
            return Err(format!(
                "Failed to get access token: {}",
                credentials["message"].as_str().unwrap_or("Unknown error")
            ));
        }
        let token = credentials["accessToken"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Missing accessToken in response")?;
        let params = wegent_python_compat::json_compat::python_json_value_no_ascii(
            &json!({"mediaId":media_id,"fileName":name,"fileType":kind}),
        );
        let response=http.post("https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend").map_err(|_|"Invalid robot endpoint")?.header("x-acs-dingtalk-access-token",token).json(&json!({"robotCode":self.client_id,"userIds":[self.recipient],"msgKey":"sampleFile","msgParam":params})).timeout(Duration::from_secs(30)).send().await.map_err(|_|"Failed to send file")?;
        let status = response.status();
        let response = response
            .json::<Value>()
            .await
            .map_err(|_| "Invalid robot response")?;
        if !status.is_success() {
            return Err(format!(
                "{}: {}",
                response["code"].as_str().unwrap_or("HTTP_ERROR"),
                response["message"].as_str().unwrap_or("Unknown error")
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sends_supported_types_and_wraps_other_files() {
        assert_eq!(
            prepare("a.PDF", b"ok").unwrap(),
            ("a.PDF".into(), "pdf".into(), b"ok".to_vec())
        );
        let (name, kind, content) = prepare("file.txt", b"hello").unwrap();
        assert_eq!(name, "file.txt.zip");
        assert_eq!(kind, "zip");
        let mut archive = zip::ZipArchive::new(Cursor::new(content)).unwrap();
        assert_eq!(
            std::io::read_to_string(archive.by_name("file.txt").unwrap()).unwrap(),
            "hello"
        );
    }
}
