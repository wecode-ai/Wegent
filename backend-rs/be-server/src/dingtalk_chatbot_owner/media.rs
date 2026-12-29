// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! DingTalk Stream downloads carry opaque codes. Only the channel's OpenAPI
//! response may supply the download URL. Card uploads have a separate policy.
use crate::task_store::TaskStore;
use std::sync::Arc;
use std::{sync::OnceLock, time::Duration};

use anyhow::{Context, Result, ensure};
use brz_mysql::{MysqlService, MysqlTransactionService};
use serde_json::{Value, json};
use wegent_channel_streaming::dingtalk_chatbot::ChatbotMessage;
use wegent_python_compat::json_compat::python_truthy;

use crate::{
    attachment_access::upload_services,
    attachments::upload::{delete_unlinked_context, max_file_size, upload_attachment_context},
    background_jobs::project::notifications::{
        active_dingtalk_channel_config, dingtalk_access_token, dingtalk_credentials,
    },
    responses::create::session::ChatSessionSetup,
};

mod card;
#[cfg(test)]
mod tests;

struct Attachment {
    filename: String,
    data: Vec<u8>,
}

struct Download {
    code: String,
    filename: Option<String>,
}

#[derive(Default)]
pub(crate) struct Media {
    prompt: String,
    image_turn: bool,
    attachments: Vec<Attachment>,
}

impl Media {
    pub(crate) fn is_image_turn(&self) -> bool {
        self.image_turn
    }

    pub(crate) fn prompt(&self) -> &str {
        &self.prompt
    }

    pub(crate) async fn download(
        decision_http: &brz_http::Client,
        mysql: &MysqlService,
        message: &ChatbotMessage,
    ) -> Self {
        let downloads = requests(message.callback_data(), message.image_download_codes());
        let mut media = Self {
            prompt: message.text().to_owned(),
            ..Self::default()
        };
        if !downloads.is_empty()
            && media
                .fetch(decision_http, mysql, message.channel_id(), downloads)
                .await
                .is_err()
        {
            tracing::warn!(
                channel_id = message.channel_id(),
                "DingTalk media authorization failed"
            );
        }
        media
    }

    async fn fetch(
        &mut self,
        decision_http: &brz_http::Client,
        mysql: &MysqlService,
        channel_id: i64,
        downloads: Vec<Download>,
    ) -> Result<()> {
        let config = active_dingtalk_channel_config(mysql, channel_id).await?;
        let (robot, secret) =
            dingtalk_credentials(&config).context("Missing channel credentials")?;
        // This client never redirects, so the access token stays on OpenAPI.
        let auth = decision_http;
        let access = dingtalk_access_token(auth, robot, secret).await?;
        let mut images = 0;
        for request in downloads {
            match request.fetch(auth, robot, &access.token).await {
                Ok((mime, data)) => {
                    let filename = match request.filename {
                        Some(name) => name,
                        None => {
                            images += 1;
                            image_filename(images, &mime)
                        }
                    };
                    self.attachments.push(Attachment { filename, data });
                }
                // Preserve successfully downloaded siblings and the text.
                Err(_) => tracing::warn!(channel_id, "DingTalk media download failed"),
            }
        }
        self.image_turn = images > 0;
        if self.prompt.is_empty() {
            self.prompt = fallback(&self.attachments, images);
        }
        Ok(())
    }

    /// Upload outside the task transaction. Pass zero for a staged upload and
    /// call link in the transaction that creates the user turn.
    pub(crate) async fn persist(
        &self,
        mysql: &MysqlService,
        attachment_upload: &Arc<dyn crate::attachments::upload::AttachmentUploadBackend>,
        user_id: i64,
        subtask_id: i64,
    ) -> Vec<i64> {
        let mut ids = Vec::new();
        for file in &self.attachments {
            match upload_attachment_context(
                upload_services(mysql, attachment_upload),
                user_id,
                &file.filename,
                &file.data,
                subtask_id,
                None,
            )
            .await
            {
                Ok(id) => ids.push(id),
                Err(_) => tracing::warn!(user_id, subtask_id, "DingTalk attachment upload failed"),
            }
        }
        ids
    }

    pub(crate) async fn runtime_attachments(
        &self,
        mysql: &MysqlService,
        attachment_upload: &Arc<dyn crate::attachments::upload::AttachmentUploadBackend>,
        user_id: i64,
    ) -> Result<Vec<Value>> {
        let ids = self.persist(mysql, attachment_upload, user_id, 0).await;
        if ids.len() != self.attachments.len() {
            discard(mysql, attachment_upload, user_id, &ids).await;
            anyhow::bail!("DingTalk runtime attachment upload incomplete");
        }
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let ordered = ids.iter().copied().collect();
        let result = mysql
            .with_transaction(async |tx| {
                crate::socketio::load_comment_attachments(tx, user_id, &ordered).await
            })
            .await;
        if result.as_ref().is_ok_and(|items| items.len() == ids.len()) {
            return Ok(result?);
        }
        discard(mysql, attachment_upload, user_id, &ids).await;
        result?;
        anyhow::bail!("DingTalk runtime attachment lookup incomplete")
    }
}

pub(crate) async fn link(
    task_store: &Arc<dyn TaskStore>,
    tx: &mut MysqlTransactionService,
    user_id: i64,
    setup: &ChatSessionSetup,
    ids: &[i64],
) -> Result<()> {
    if !ids.is_empty() {
        let invalid = wegent_execution_request::contexts::link_chat_attachments(
            tx,
            user_id,
            setup.user_subtask_id,
            ids.to_vec(),
            setup.task_id,
            task_store.table_templates().subtasks,
        )
        .await?;
        ensure!(
            invalid.is_empty(),
            "DingTalk attachment no longer available"
        );
    }
    Ok(())
}

pub(crate) async fn discard(
    mysql: &MysqlService,
    attachment_upload: &Arc<dyn crate::attachments::upload::AttachmentUploadBackend>,
    user_id: i64,
    ids: &[i64],
) {
    for &id in ids {
        if delete_unlinked_context(upload_services(mysql, attachment_upload), id, user_id)
            .await
            .is_err()
        {
            tracing::warn!(id, user_id, "DingTalk unlinked attachment removal failed");
        }
    }
}

fn fallback(attachments: &[Attachment], images: usize) -> String {
    let files = &attachments[images..];
    if !files.is_empty() {
        let names: Vec<_> = files.iter().map(|f| f.filename.as_str()).collect();
        format!("[文件] {}", names.join(", "))
    } else if images > 0 {
        "[图片]".to_owned()
    } else {
        String::new()
    }
}

fn requests(data: &Value, images: &[String]) -> Vec<Download> {
    let mut downloads: Vec<_> = images
        .iter()
        .map(|code| Download {
            code: code.clone(),
            filename: None,
        })
        .collect();
    let text = &data["text"];
    let reply = &text["repliedMsg"];
    let quoted = data["msgtype"] == "text"
        && python_truthy(&text["isReplyMsg"])
        && matches!(
            reply["msgType"].as_str(),
            Some("file" | "picture" | "richText")
        );
    let (kind, raw) = if quoted {
        (&reply["msgType"], &reply["content"])
    } else if data["msgtype"] == "file" {
        (&data["msgtype"], &data["content"])
    } else {
        return downloads;
    };
    let parsed;
    let content = if let Some(encoded) = raw.as_str() {
        parsed = serde_json::from_str::<Value>(encoded).unwrap_or(Value::Null);
        &parsed
    } else {
        raw
    };
    let mut append = |item: &Value| {
        if let Some(code) = item["downloadCode"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
        {
            downloads.push(Download {
                code: code.to_owned(),
                filename: (kind == "file").then(|| {
                    item["fileName"]
                        .as_str()
                        .unwrap_or("unknown_file")
                        .to_owned()
                }),
            });
        }
    };
    if kind == "richText" {
        for part in content["richText"].as_array().into_iter().flatten() {
            append(part);
        }
    } else {
        append(content);
    }
    downloads
}

fn image_filename(index: usize, mime: &str) -> String {
    let extension = match mime {
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        "image/webp" => "webp",
        _ => "png",
    };
    format!("im_image_{index}.{extension}")
}

impl Download {
    async fn fetch(
        &self,
        auth: &brz_http::Client,
        robot: &str,
        token: &str,
    ) -> Result<(String, Vec<u8>)> {
        let response = auth
            .post("https://api.dingtalk.com/v1.0/robot/messageFiles/download")?
            .header("x-acs-dingtalk-access-token", token)
            .json(&json!({"robotCode":robot,"downloadCode":self.code}))
            .send()
            .await?;
        ensure!(response.status().is_success(), "Download URL unavailable");
        let value: Value = response.json().await?;
        let url = value["downloadUrl"]
            .as_str()
            .context("Missing download URL")?;
        let timeout = Duration::from_secs(if self.filename.is_some() { 60 } else { 30 });
        static CLIENT: OnceLock<Option<brz_http::Client>> = OnceLock::new();
        let client = CLIENT
            .get_or_init(|| {
                brz_http::Client::builder()
                    .configure(|http| {
                        http.https_only(true)
                            .redirect(brz_http::reqwest::redirect::Policy::limited(10))
                    })
                    .build()
                    .ok()
            })
            .as_ref()
            .context("Download client unavailable")?;
        let mut response = client.get(url)?.timeout(timeout).send().await?;
        ensure!(response.status().is_success(), "File download failed");
        let mime = content_type(&response);
        let bytes = read_limited(&mut response, max_file_size().try_into()?).await?;
        Ok((mime, bytes))
    }
}

fn content_type(response: &brz_http::Response) -> String {
    response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

async fn read_limited(response: &mut brz_http::Response, limit: usize) -> Result<Vec<u8>> {
    if let Some(size) = response.headers().get("content-length") {
        ensure!(size.to_str()?.parse::<usize>()? <= limit, "File too large");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(chunk.len() <= limit - bytes.len(), "File too large");
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
