// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::config::AuthConfig;
use crate::permissions::ResourceLookup;
use brz_redis::Redis;
use brz_redis::RedisService;
use std::time::Duration;

static CAPACITY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(32);
const WORKING: &str = "TASK_STATE_WORKING";
const COMPLETED: &str = "TASK_STATE_COMPLETED";
const FAILED: &str = "TASK_STATE_FAILED";
const CANCELED: &str = "TASK_STATE_CANCELED";

// Redis keys for one authenticated caller share a hash slot. No user-supplied
// identity selects the principal or the history to resume.
fn key(actor: i32, id: &str) -> String {
    format!("a2a:{{{actor}}}:task:{id}")
}
fn context_key(actor: i32, id: &str) -> String {
    format!("a2a:{{{actor}}}:context:{id}")
}
fn require_redis(redis: Option<&RedisService>) -> Result<&RedisService> {
    redis.ok_or_else(FastApiError::internal)
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    digest: String,
    context: String,
    route: Option<Route>,
    scope: String,
    status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    failure_reason: Option<String>,
    results: Option<Vec<Value>>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Context {
    scope: String,
    direct: Vec<Exchange>,
    peers: Vec<Vec<Value>>,
}

// A direct message is identical for all targets. Keep one copy of its parts,
// with replies indexed by the immutable, authenticated route.
#[derive(Serialize, Deserialize)]
struct Exchange {
    question: Value,
    answers: Vec<Option<Value>>,
}

fn append<T>(history: &mut Vec<T>, entry: T) {
    if history.len() == 4 {
        history.remove(0);
    }
    history.push(entry);
}

impl Context {
    pub fn history(&self, index: usize, targets: usize) -> Value {
        if let Some(peer) = index.checked_sub(targets) {
            return json!(self.peers[peer]);
        }
        Value::Array(
            self.direct
                .iter()
                .filter_map(|turn| {
                    let answer = turn.answers[index].as_ref()?;
                    Some(json!({"question":turn.question, "answer":answer}))
                })
                .collect(),
        )
    }

    fn record(&mut self, question: Value, targets: &[Target], results: &[Value]) {
        let answers: Vec<_> = targets
            .iter()
            .zip(results)
            .map(|(target, result)| match target {
                Target::External { .. } => None,
                _ => result.get("answer").cloned(),
            })
            .collect();
        if answers.iter().any(Option::is_some) {
            append(&mut self.direct, Exchange { question, answers });
        }
    }
}

#[cfg(test)]
#[test]
fn broadcast_storage_shares_questions_and_isolates_each_recipient() {
    let targets: Vec<_> = (1..=24)
        .map(|id| Target::Assistant {
            group_id: "1".into(),
            user_id: id.to_string(),
            address: format!("member-{id}"),
            capability: members::Capability::Message,
        })
        .collect();
    let results: Vec<_> = (1..=24)
        .map(|id| json!({"answer":format!("reply-{id}")}))
        .collect();
    let mut context = Context {
        scope: "group".into(),
        direct: vec![],
        peers: vec![],
    };
    for n in 0..5 {
        context.record(
            json!([{"data":{"round":n,"body":"x".repeat(16000)}}]),
            &targets,
            &results,
        );
    }
    let encoded = encode(&context).unwrap();
    assert!(
        encoded.len() < 70_000,
        "broadcast history used {} bytes",
        encoded.len()
    );
    let restored: Context = serde_json::from_str(&encoded).unwrap();
    for (i, result) in results.iter().enumerate() {
        let history = restored.history(i, 24);
        assert_eq!(history.as_array().unwrap().len(), 4);
        assert_eq!(history[0]["question"][0]["data"]["round"], 1);
        assert_eq!(history[3]["answer"], result["answer"]);
    }
}

fn encode(data: &impl Serialize) -> Result<String> {
    serde_json::to_string(data).map_err(|_| FastApiError::internal())
}

fn digest(data: &impl Serialize) -> Result<String> {
    Ok(crate::hex_sha256(encode(data)?.as_bytes()))
}

impl Receipt {
    fn task(&self, id: &str) -> Value {
        let mut task = json!({"id":id,"contextId":self.context,"status":{"state":self.status}});
        if let Some(results) = &self.results {
            task["artifacts"] = json!([{"artifactId":id,"parts":[{"data":{"results":results}}]}])
        }
        if self.status == FAILED {
            let text = self
                .failure_reason
                .as_deref()
                .and_then(delivery::runtime_failure)
                .map_or(
                    "A2A execution failed, timed out or lost authorization.",
                    |(_, message)| message,
                );
            task["status"]["message"] =
                json!({"messageId":id,"role":"ROLE_AGENT","parts":[{"text":text}]});
        }
        task
    }
}

async fn load_raw(redis: Option<&RedisService>, key: &str) -> Result<Option<String>> {
    // RESERVE and FINISH run on the primary. Keep receipts and continuation
    // history on that same route so a lagging replica cannot hide a new task
    // or make a canceled task look active.
    let mut get = brz_redis::cmd("GET");
    get.arg(key);
    require_redis(redis)?
        .command(get)
        .await
        .map_err(|_| FastApiError::internal())
}

async fn load<T: serde::de::DeserializeOwned>(
    redis: Option<&RedisService>,
    key: &str,
) -> Result<Option<T>> {
    load_raw(redis, key)
        .await?
        .map(|s| serde_json::from_str(&s).map_err(|_| FastApiError::internal()))
        .transpose()
}

pub(super) async fn active(redis: Option<&RedisService>, actor: i32, id: &str) -> Result<()> {
    let receipt: Receipt = load(redis, &key(actor, id))
        .await?
        .ok_or_else(unavailable)?;
    if receipt.status != WORKING {
        return Err(unavailable());
    }
    Ok(())
}

pub(super) async fn get(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    decision_http: &brz_http::Client,
    actor: &RuntimeAccount,
    id: &str,
    cancel: bool,
) -> Result<Value> {
    let k = key(actor.id, id);
    let mut receipt: Receipt = load(lookup.redis, &k).await?.ok_or_else(unavailable)?;
    if cancel && receipt.status == WORKING {
        let old = encode(&receipt)?;
        receipt.status = CANCELED.into();
        if !finish(lookup.redis, actor.id, id, &old, &receipt, None).await? {
            receipt = load(lookup.redis, &k).await?.ok_or_else(unavailable)?;
        }
    }
    if receipt.status == COMPLETED {
        let route = receipt.route.as_ref().ok_or_else(unavailable)?;
        let resolved = registry::resolve(lookup, auth_config, decision_http, actor, route).await?;
        if receipt.scope != digest(&(route, resolved))? {
            return Err(unavailable());
        }
    }
    Ok(receipt.task(id))
}

// A canceled or expired lease cannot publish results, even when a remote
// executor completes later. Commit the continuation and result together.
const FINISH: &str = r#"
if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
if redis.call('GET',KEYS[3])~=ARGV[3] then return 0 end
redis.call('SET',KEYS[1],ARGV[2],'EX',1800)
if ARGV[4]~='' then redis.call('SET',KEYS[2],ARGV[4],'EX',1800) end
redis.call('DEL',KEYS[3])
return 1"#;
async fn finish(
    redis: Option<&RedisService>,
    actor: i32,
    id: &str,
    old: &str,
    receipt: &Receipt,
    ctx: Option<&Context>,
) -> Result<bool> {
    let k = key(actor, id);
    let c = context_key(actor, &receipt.context);
    let l = format!("{c}:working");
    let updated = encode(receipt)?;
    let history = ctx.map(encode).transpose()?.unwrap_or_default();
    let changed: i64 = require_redis(redis)?
        .eval(
            FINISH,
            [k.as_str(), c.as_str(), l.as_str()],
            [old, updated.as_str(), id, history.as_str()],
        )
        .await
        .map_err(|_| FastApiError::internal())?;
    Ok(changed == 1)
}

const RESERVE: &str = r#"
if redis.call('EXISTS',KEYS[1])==1 then return 0 end
if (redis.call('GET',KEYS[2]) or '')~=ARGV[2] then return -1 end
if not redis.call('SET',KEYS[3],ARGV[3],'NX','EX',300) then return -1 end
redis.call('SET',KEYS[1],ARGV[1],'EX',300)
return 1"#;

pub(super) async fn submit(
    state: &Arc<DeliveryResources>,
    actor: RuntimeAccount,
    message: Message,
) -> Result<Value> {
    let Parts { content, route } = message.parts;
    let id = digest(&(actor.id, &message.message_id))?;
    let request = digest(&(&route, &content, &message.context_id))?;
    let k = key(actor.id, &id);
    let conflict = || FastApiError::detail(StatusCode::CONFLICT, "A2A request or context conflict");
    if let Some(previous) = load::<Receipt>(state.redis.as_ref(), &k).await? {
        if previous.digest != request {
            return Err(conflict());
        }
        return get(
            state.resource_lookup(),
            &state.auth,
            &state.decision_http,
            &actor,
            &id,
            false,
        )
        .await;
    }
    let permit = CAPACITY
        .try_acquire()
        .map_err(|_| FastApiError::detail(StatusCode::TOO_MANY_REQUESTS, "A2A capacity reached"))?;
    let recipients = registry::resolve(
        state.resource_lookup(),
        &state.auth,
        &state.decision_http,
        &actor,
        &route,
    )
    .await?;
    let scope = digest(&(&route, &recipients))?;
    let resume = message.context_id.is_some();
    let context = match message.context_id {
        Some(id) => id,
        None => wegent_identity::wework_auth_tokens::uuid4_hex()?,
    };
    let c = context_key(actor.id, &context);
    let l = format!("{c}:working");
    let (mut ctx, previous) = if resume {
        let old = load_raw(state.redis.as_ref(), &c)
            .await?
            .ok_or_else(unavailable)?;
        let ctx: Context = serde_json::from_str(&old).map_err(|_| unavailable())?;
        if ctx.scope != scope
            || ctx.peers.len() != route.peers.len()
            || ctx
                .direct
                .iter()
                .any(|turn| turn.answers.len() != route.targets.len())
        {
            return Err(unavailable());
        }
        (ctx, old)
    } else {
        (
            Context {
                scope: scope.clone(),
                direct: vec![],
                peers: vec![vec![]; route.peers.len()],
            },
            String::new(),
        )
    };
    let mut receipt = Receipt {
        context,
        scope,
        route: None,
        digest: request,
        status: WORKING.into(),
        failure_reason: None,
        results: None,
    };
    let pending = encode(&receipt)?;
    let reserved: i64 = require_redis(state.redis.as_ref())?
        .eval(
            RESERVE,
            [k.as_str(), c.as_str(), l.as_str()],
            [pending.as_str(), previous.as_str(), id.as_str()],
        )
        .await
        .map_err(|_| FastApiError::internal())?;
    if reserved == 0 {
        let old: Receipt = load(state.redis.as_ref(), &k)
            .await?
            .ok_or_else(unavailable)?;
        if old.digest != receipt.digest {
            return Err(conflict());
        }
        return get(
            state.resource_lookup(),
            &state.auth,
            &state.decision_http,
            &actor,
            &id,
            false,
        )
        .await;
    }
    if reserved != 1 {
        return Err(conflict());
    }
    let status = receipt.task(&id);
    let state = state.clone();
    tokio::spawn(async move {
        let _permit = permit;
        let turns = vec![std::sync::OnceLock::new(); route.peers.len()];
        let batch = delivery::Batch {
            started: tokio::time::Instant::now(),
            state: &state,
            actor: &actor,
            id: &id,
            route: &route,
            recipients: &recipients,
            context: &ctx,
            sender: Default::default(),
            peer_turns: &turns,
        };
        let outcome = tokio::time::timeout(Duration::from_secs(250), batch.run(&content)).await;
        if let Ok(Ok(results)) = outcome {
            ctx.record(content, &route.targets, &results);
            for (history, turn) in ctx.peers.iter_mut().zip(turns) {
                if let Some(exchange) = turn.into_inner() {
                    append(history, exchange);
                }
            }
            receipt.status = COMPLETED.into();
            receipt.results = Some(results);
            receipt.route = Some(route);
        } else {
            let elapsed_ms = batch.started.elapsed().as_millis() as u64;
            if let Ok(Err(error)) = outcome {
                receipt.failure_reason = error
                    .detail_reason()
                    .and_then(delivery::runtime_failure)
                    .map(|(code, _)| code.to_owned());
                tracing::warn!(task=%id, elapsed_ms, status=error.status().as_u16(), "A2A execution failed");
            } else {
                tracing::warn!(task=%id, elapsed_ms, "A2A execution timed out");
            }
            receipt.status = FAILED.into();
        }
        let next = receipt.results.is_some().then_some(&ctx);
        if finish(
            state.redis.as_ref(),
            actor.id,
            &id,
            &pending,
            &receipt,
            next,
        )
        .await
        .is_err()
        {
            tracing::error!(task=%id,"Unable to store A2A receipt")
        }
    });
    Ok(status)
}
