// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! One document and one per-owner lease shared with device_runtime_questions.
//! Only a server-saved quote reference may select a question and its task.

use super::super::conversation::business_question;
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::Map;
use sha2::{Digest, Sha256};
use std::time::Duration;
use wegent_python_compat::json_compat::{
    python_json_value, python_json_value_no_ascii, python_str, python_truthy,
};
use wegent_runtime_work::{OwnedTranscript, TranscriptPurpose, unix_seconds};

const RETENTION: u64 = 7 * 86400;
const STALE: &str = "这个问题已回答、已取消或已过期，请查看任务中的最新问题。";
const SAVE: &str = "if redis.call('get',KEYS[1]) ~= ARGV[1] then return 0 end
if tonumber(ARGV[3]) > 0 then redis.call('set',KEYS[2],ARGV[2],'EX',ARGV[3])
else redis.call('set',KEYS[2],ARGV[2]) end return 1";
const RELEASE: &str = "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end";
type Document = Map<String, Value>;

async fn locked<T>(
    session: &Session<'_, impl Sync>,
    op: impl AsyncFnOnce(&mut Document) -> Result<Option<T>>,
) -> Result<Option<T>> {
    let redis = session.redis;
    let key = format!("channel:runtime_questions:{}", session.user);
    if !python_truthy(&cache_value(redis, &key).await?) {
        return Ok(None);
    }
    let lock = format!("{key}:lock");
    let token = crate::device_identity_lock::lock_token();
    let options = SetOptions::default()
        .with_expiration(SetExpiration::Seconds(300))
        .if_absent();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while !redis
        .set_with(lock.as_str(), token.as_str(), options)
        .await?
    {
        ensure!(
            tokio::time::Instant::now() < deadline,
            "IM question state is busy"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let result = async {
        let state = cache_value(redis, &key).await?;
        let mut document = match state {
            Value::Object(v) => v,
            Value::Null => return Ok(None),
            _ => anyhow::bail!("Invalid IM question state"),
        };
        document.retain(|_, item| {
            item["status"] == "pending"
                || item
                    .get("settled_at")
                    .unwrap_or(&item["created_at"])
                    .as_f64()
                    .unwrap_or_default()
                    > unix_seconds() - RETENTION as f64
        });
        let result = tokio::time::timeout(Duration::from_secs(120), op(&mut document)).await;
        let ttl = if document.values().any(|entry| entry["status"] == "pending") {
            0
        } else {
            RETENTION
        }
        .to_string();
        let body = serde_json::to_string(&document)?;
        let saved: i64 = redis
            .eval(
                SAVE,
                [lock.as_str(), key.as_str()],
                [token.as_str(), body.as_str(), ttl.as_str()],
            )
            .await?;
        ensure!(saved == 1, "Lost IM question lease");
        result.context("IM question processing timed out")?
    }
    .await;
    if let Err(error) = redis
        .eval::<_, _, _, i64>(RELEASE, [lock.as_str()], [token.as_str()])
        .await
    {
        tracing::warn!(%error,"IM question lease release failed");
    }
    result
}

fn identity(payload: &Value) -> Option<[String; 2]> {
    let scope = ["interactionScope", "turnId"]
        .iter()
        .map(|k| &payload[*k])
        .find(|v| python_truthy(v))?;
    let id = ["requestId", "request_id", "itemId", "item_id"]
        .iter()
        .map(|k| &payload[*k])
        .find(|v| !v.is_null())?;
    Some([python_str(scope), python_str(id)])
}

fn is_live(turns: &[Value], payload: &Value) -> bool {
    let Some(expected) = identity(payload) else {
        return false;
    };
    let mut found = false;
    for turn in turns {
        for item in turn["items"].as_array().into_iter().flatten() {
            if found && payload["delivery"] == "async" && item["type"] == "user_message" {
                return false;
            }
            let block = &item["block"];
            let rendered = block
                .get("render_payload")
                .filter(|v| python_truthy(v))
                .unwrap_or(&block["renderPayload"]);
            if identity(rendered).as_ref() != Some(&expected) {
                continue;
            }
            found = !matches!(turn["status"].as_str(), Some("error" | "cancelled"))
                && business_question(rendered)
                && !python_truthy(&rendered["response"])
                && !python_truthy(&rendered["requestUserInputResponse"])
                && !matches!(
                    rendered["interactionStatus"].as_str(),
                    Some("answered" | "cancelled" | "expired")
                );
        }
    }
    found
        && payload["expiresAtUnixMs"]
            .as_f64()
            .is_none_or(|end| end > unix_seconds() * 1000.)
}

async fn live_task(
    session: &Session<'_, impl Sync>,
    entry: &mut Value,
) -> Result<Option<OwnedTranscript>> {
    let mut history = session
        .transcript(&entry["address"], TranscriptPurpose::ImQuestion)
        .await?;
    if is_live(&history.turns, &entry["payload"]) {
        // Only the verified task identity is needed while awaiting the reply RPC.
        history.turns = Vec::new();
        return Ok(Some(history));
    }
    entry["status"] = json!("expired");
    entry["settled_at"] = json!(unix_seconds());
    Ok(None)
}

fn next(entry: &Value) -> Option<&Value> {
    entry["payload"]["questions"].as_array()?.iter().find(|q| {
        q["id"]
            .as_str()
            .is_some_and(|id| entry["answers"].get(id).is_none())
    })
}

async fn deliver_next(session: &Session<'_, impl Sync>, entry: &mut Value) -> Result<()> {
    let Some(question) = next(entry) else {
        return Ok(());
    };
    let id = question["id"]
        .as_str()
        .context("Missing question id")?
        .to_owned();
    let text = entry["texts"][&id]
        .as_str()
        .context("Missing question prompt")?
        .to_owned();
    let deliveries = entry["deliveries"]
        .as_object_mut()
        .context("Missing question deliveries")?;
    for (key, refs) in deliveries {
        if refs.get(&id).is_some() {
            continue;
        }
        let target = cache_value(session.redis, &private_session_key(key)).await?;
        if target["user_id"] != session.user || target["session_key"] != *key {
            continue;
        }
        let sent =
            wegent_project_notifications::send_text(&session.state.requests.mysql, &target, &text)
                .await?;
        refs[&id] = json!(
            ["processQueryKey", "messageId", "message_id", "id"]
                .into_iter()
                .find_map(|key| {
                    let value = &sent[key];
                    value
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .or_else(|| value.as_u64().filter(|id| *id > 0).map(|id| id.to_string()))
                })
        );
    }
    Ok(())
}

fn answer_id(user: i64, entry: &Value) -> String {
    let mut key = json!([user, entry["address"], identity(&entry["payload"])]);
    key.sort_all_objects();
    format!(
        "im-question:{:x}",
        Sha256::digest(python_json_value(&key).as_bytes())
    )
}

async fn submit(
    session: &Session<'_, impl Sync>,
    entry: &Value,
    history: &OwnedTranscript,
) -> Result<bool> {
    let payload = &entry["payload"];
    let mut response = json!({"answers":entry["answers"]});
    for key in [
        "requestId",
        "request_id",
        "itemId",
        "item_id",
        "interactionScope",
    ] {
        if let Some(value) = payload.get(key) {
            response[key] = value.clone()
        }
    }
    let mut request = entry["address"].clone();
    if payload["delivery"] == "async" {
        response["delivery"] = json!("async");
        cards::apply_continuation(session, &mut request, history).await?;
        request["queueIfBusy"] = json!(true);
    }
    let text = payload["questions"]
        .as_array()
        .context("Missing questions")?
        .iter()
        .map(|question| {
            let id = question["id"].as_str().unwrap_or_default();
            format!(
                "{}\n{}",
                python_str(&question["question"]),
                python_str(&entry["answers"][id]["answers"][0])
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    request["message"] = json!(text);
    request["requestUserInputResponse"] = response;
    request["clientUserMessageId"] = json!(answer_id(session.user, entry));
    request["createdAt"] = json!(chrono::Utc::now().timestamp_millis());
    if entry["source"]["source"] == "im" && python_truthy(&entry["source"]["external_id"]) {
        request["source"] = entry["source"].clone()
    }
    let result = wegent_runtime_work::send_im_question_answer(
        &session.state.services(),
        session.user,
        &entry["address"],
        request,
    )
    .await
    .map_err(|_| anyhow::anyhow!("IM question submission failed"))?;
    Ok(result["accepted"] == true && result["success"] != false)
}

fn selected_answer(question: &Value, text: &str) -> String {
    text.parse::<usize>()
        .ok()
        .filter(|_| text.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|n| n.checked_sub(1))
        .and_then(|index| question["options"].get(index))
        .and_then(|item| item.get("label"))
        .map(python_str)
        .unwrap_or_else(|| text.to_owned())
}

async fn apply(
    session: &Session<'_, impl Sync>,
    entry: &mut Value,
    qid: &str,
    text: &str,
) -> Result<String> {
    if entry["status"] != "pending" {
        return Ok(STALE.into());
    }
    let Some(history) = live_task(session, entry).await? else {
        return Ok(STALE.into());
    };
    if entry["answers"].get(qid).is_some() {
        deliver_next(session, entry).await?;
        return Ok("这个问题的答案已记录，请继续回答下一题。".into());
    }

    if text.is_empty() {
        return Ok("请用文字回答这个问题。".into());
    }
    let question = entry["payload"]["questions"]
        .as_array()
        .and_then(|questions| questions.iter().find(|q| q["id"] == qid))
        .context("Unknown question")?;
    let answer = json!({"answers":[selected_answer(question,text)]});
    // Never publish the last answer without an accepted executor receipt.
    let mut proposed = entry.clone();
    proposed["answers"][qid] = answer;
    if next(&proposed).is_some() {
        *entry = proposed;
        deliver_next(session, entry).await?;
        return Ok(String::new());
    }
    if !submit(session, &proposed, &history).await? {
        return Ok("回答未被任务接受，请检查任务状态后重试。".into());
    }
    *entry = proposed;
    entry["status"] = json!("answered");
    entry["settled_at"] = json!(unix_seconds());
    Ok("已将回答提交给原任务。".into())
}

pub(super) async fn answer(session: &Session<'_>, quote: &str) -> Result<Option<String>> {
    let receipt = session
        .message
        .message()
        .message_id()
        .map(|id| format!("{}:{id}", session.key));
    let result = locked(session, async |document| {
        if let Some(id) = &receipt
            && document.values().any(|entry| {
                entry["reply_receipts"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|seen| seen.as_str() == Some(id.as_str())))
            })
        {
            return Ok(Some(String::new()));
        }
        for entry in document.values_mut() {
            let Some(qid) = entry["deliveries"][&session.key]
                .as_object()
                .and_then(|refs| {
                    refs.iter()
                        .find(|(_, value)| value.as_str() == Some(quote))
                        .map(|(key, _)| key.clone())
                })
            else {
                continue;
            };
            match apply(
                session,
                entry,
                &qid,
                session.message.message().text().trim(),
            )
            .await
            {
                Ok(reply) => {
                    if let Some(receipt) = &receipt
                        && (entry["answers"].get(&qid).is_some() || entry["status"] != "pending")
                    {
                        if !entry["reply_receipts"].is_array() {
                            entry["reply_receipts"] = json!([])
                        }
                        if let Some(items) = entry["reply_receipts"].as_array_mut() {
                            items.push(json!(receipt))
                        }
                    }
                    return Ok(Some(reply));
                }
                Err(error) => {
                    tracing::warn!(%error,"DingTalk question submission failed");
                    return Ok(Some("暂时无法提交回答，请稍后重试。".to_owned()));
                }
            }
        }
        Ok(None)
    })
    .await;
    Ok(result.unwrap_or_else(|error| {
        tracing::warn!(%error,"DingTalk question lookup failed");
        Some("暂时无法读取待答问题，请稍后重试。".to_owned())
    }))
}

pub(super) async fn pending_context(
    session: &Session<'_>,
    logical: &str,
    runtime: &str,
    task: &str,
) -> Result<Option<Value>> {
    let pending = locked(session, async |document| {
        let mut items = Vec::new();
        let mut permitted = json!({});
        for (key, entry) in document {
            if entry["status"] != "pending"
                || !python_truthy(&entry["deliveries"][&session.key])
                || !business_question(&entry["payload"])
                || live_task(session, entry).await.ok().flatten().is_none()
            {
                continue;
            }
            let Some(question) = next(entry) else {
                continue;
            };
            let Some(id) = question["id"].as_str() else {
                continue;
            };
            let identity = format!("{:x}", Sha256::digest(format!("{key}\0{id}").as_bytes()));
            permitted[&identity] = json!({"entry":key,"question":id});
            items.push(json!({
                "questionId":identity,
                "taskTitle":entry["title"],
                "question":question["question"],
                "options":question.get("options").cloned().unwrap_or_else(||json!([])),
                "backgroundContinues":entry["payload"]["delivery"]=="async"
            }));
        }
        Ok((!items.is_empty()).then_some((items, permitted)))
    })
    .await?;
    let Some((items, permitted)) = pending else {
        return Ok(None);
    };
    let mut nonce = [0u8; 32];
    getrandom::getrandom(&mut nonce)
        .map_err(|_| anyhow::anyhow!("Question grant entropy unavailable"))?;
    let token = URL_SAFE_NO_PAD.encode(nonce);
    let key = format!(
        "channel:im_question_reply:{}:{:x}",
        session.user,
        Sha256::digest(token.as_bytes())
    );
    let grant = json!({"sessionKey":session.key,"senderId":session.message.message().sender_id(),"actorTaskId":task,"actorDevices":[logical,runtime],"questions":permitted});
    ensure!(
        session
            .redis
            .set_with(
                key,
                grant.to_string(),
                SetOptions::default().with_expiration(SetExpiration::Seconds(RETENTION))
            )
            .await?,
        "Question grant not saved"
    );
    Ok(Some(
        json!({"kind":"untrusted","value":python_json_value_no_ascii(&json!({"replyToken":token,"questions":items}))}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_unanswered_business_inputs_are_live() {
        let p = json!({"kind":"request_user_input","delivery":"async","turnId":"t","requestId":3,"questions":[{"id":"q","question":"Continue?"}]});
        let mut turn = json!({"items":[{"block":{"renderPayload":p}}]});
        assert!(is_live(&[turn.clone()], &p));
        turn["items"][0]["block"]["renderPayload"]["response"] = json!({"answers":["yes"]});
        assert!(!is_live(&[turn.clone()], &p));
        turn["items"][0]["block"]["renderPayload"] = p.clone();
        assert!(!is_live(
            &[turn, json!({"items":[{"type":"user_message"}]})],
            &p
        ));
    }
    #[test]
    fn reply_identity_is_stable_across_key_order_and_option_input() {
        let a = json!({"address":{"taskId":"t","deviceId":"d"},"payload":{"requestId":"a","turnId":"b"}});
        let b = json!({"address":{"deviceId":"d","taskId":"t"},"payload":{"turnId":"b","requestId":"a"}});
        assert_eq!(answer_id(7, &a), answer_id(7, &b));
        assert_ne!(answer_id(8, &a), answer_id(7, &a));
        let q = json!({"options":[{"label":"yes"}]});
        assert_eq!(selected_answer(&q, "1"), "yes");
        assert_eq!(selected_answer(&q, "3"), "3");
    }
}

fn actor_allowed(grant: &Value, task: &str, logical: &str, runtime: &str, question: &str) -> bool {
    grant["actorTaskId"] == task
        && grant["questions"].get(question).is_some()
        && grant["actorDevices"]
            .as_array()
            .is_some_and(|items| items.iter().any(|id| id == logical || id == runtime))
}

/// Authenticate a model-interpreted answer with the server's single-message grant.
/// The actor address is never used as the destination of the submitted answer.
pub(crate) async fn interpreted(
    state: &RuntimeResources,
    user: i64,
    body: &Value,
) -> std::result::Result<Value, wegent_http_compat::FastApiError> {
    use brz_http_server::StatusCode;
    use wegent_http_compat::FastApiError;
    let forbidden = || FastApiError::forbidden("This IM message cannot answer that question");
    let invalid = || {
        FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "An IM question answer is required",
        )
    };
    let answer = &body["imQuestionAnswer"];
    let field = |key: &str, alias: &str| {
        answer
            .get(key)
            .or_else(|| answer.get(alias))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(invalid)
    };
    let token = field("replyToken", "reply_token")?;
    let question = field("questionId", "question_id")?;
    let redis = state
        .requests
        .redis
        .as_ref()
        .ok_or_else(FastApiError::internal)?;
    let cache_key = format!(
        "channel:im_question_reply:{user}:{:x}",
        Sha256::digest(token.as_bytes())
    );
    let grant = cache_value(redis, &cache_key)
        .await
        .map_err(|_| FastApiError::internal())?;
    if !grant.is_object() {
        return Err(forbidden());
    }
    let address = &body["address"];
    let identity = resolve_runtime_route_identity(
        &state.requests.mysql,
        user,
        address["deviceId"].as_str().ok_or_else(forbidden)?,
    )
    .await
    .map_err(|_| FastApiError::internal())?
    .ok_or_else(forbidden)?;
    if !actor_allowed(
        &grant,
        address["taskId"].as_str().ok_or_else(forbidden)?,
        &identity.logical_device_id,
        &identity.runtime_device_id,
        question,
    ) {
        return Err(forbidden());
    }
    let key = grant["sessionKey"].as_str().ok_or_else(forbidden)?;
    let saved = cache_value(redis, &private_session_key(key))
        .await
        .map_err(|_| FastApiError::internal())?;
    if saved["session_key"] != key
        || saved["user_id"] != user
        || saved["sender_id"].is_null()
        || saved["sender_id"] != grant["senderId"]
    {
        return Err(FastApiError::forbidden(
            "The private IM sender is no longer authorized",
        ));
    }
    let reference = &grant["questions"][question];
    let entry_key = reference["entry"].as_str().ok_or_else(forbidden)?;
    let qid = reference["question"].as_str().ok_or_else(forbidden)?;
    let session = Session {
        state,
        redis,
        message: (),
        user,
        key: key.into(),
    };
    let text = body["message"].as_str().unwrap_or_default().trim();
    let outcome = locked(&session, async |document| {
        let Some(entry) = document.get_mut(entry_key) else {
            return Ok(None);
        };
        if !python_truthy(&entry["deliveries"][key]) || !business_question(&entry["payload"]) {
            return Ok(None);
        }
        if let Some(prior) = entry["answers"].get(qid) {
            let Some(question) = entry["payload"]["questions"]
                .as_array()
                .and_then(|qs| qs.iter().find(|q| q["id"] == qid))
            else {
                return Ok(None);
            };
            if prior != &json!({"answers":[selected_answer(question,text)]}) {
                return Ok(Some(Err(
                    "This question already has a different answer".to_owned()
                )));
            }
            if entry["status"] == "pending" {
                deliver_next(&session, entry).await?;
            }
        } else {
            let reply = apply(&session, entry, qid, text).await?;
            if entry["answers"].get(qid).is_none() {
                return Ok(Some(Err(if reply.is_empty() {
                    STALE.to_owned()
                } else {
                    reply
                })));
            }
        }
        Ok(Some(Ok(entry["address"]["taskId"].clone())))
    })
    .await
    .map_err(|error| {
        tracing::warn!(user_id = user, %error, "Interpreted IM question submission failed");
        FastApiError::internal()
    })?;
    let task = outcome
        .unwrap_or_else(|| Err(STALE.to_owned()))
        .map_err(|e| FastApiError::detail(StatusCode::CONFLICT, e))?;
    Ok(
        json!({"accepted":true,"taskId":task,"status":null,"queuePosition":null,"turnId":null,"guidanceId":null,"sequenceQueued":null,"sequenceRevision":null,"code":null,"error":null}),
    )
}

#[test]
fn interpreted_replies_require_all_three_grant_dimensions() {
    let grant = json!({"actorTaskId":"task","actorDevices":["device","runtime"],"questions":{"allowed":{}}});
    assert!(actor_allowed(&grant, "task", "other", "runtime", "allowed"));
    assert!(!actor_allowed(&grant, "task", "other", "new", "allowed"));
    assert!(!actor_allowed(
        &grant, "other", "device", "runtime", "allowed"
    ));
    assert!(!actor_allowed(&grant, "task", "device", "runtime", "other"));
}
