// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::Value;
use tokio::sync::Semaphore;

use crate::dingtalk_card_inbox::{
    CardActionRecord, CardActionState, CardBinding, CardTaskId, native_delivery_id,
};

use super::*;
use crate::dingtalk_gateway::CallbackTopic;

const CHANNEL_ID: i64 = 8021;
const VERIFY_TIMEOUT: Duration = Duration::from_secs(2);

struct TestOwner {
    started: mpsc::UnboundedSender<String>,
    release: Semaphore,
}

impl ProviderOwner for TestOwner {
    async fn handle_callback(
        &self,
        channel_id: i64,
        inbox: &CardActionInbox,
        event: StreamEvent,
    ) -> CallbackOutcome {
        assert_eq!(channel_id, CHANNEL_ID);
        if event.topic == CallbackTopic::ChatbotMessage {
            inbox.index_native_delivery(81).await.unwrap();
            return CallbackOutcome::DeliveryEnqueued {
                id: 81,
                response: CallbackResponse {
                    code: 200,
                    response: "OK".to_owned(),
                },
            };
        }
        assert!(event.topic == CallbackTopic::CardAction);
        if inbox
            .enqueue(&record(event.message_id.clone()))
            .await
            .unwrap()
        {
            CallbackOutcome::CardEnqueued(event.message_id)
        } else {
            CallbackOutcome::Acknowledge(CallbackResponse {
                code: 200,
                response: "{}".to_owned(),
            })
        }
    }

    async fn run_card_action(
        &self,
        channel_id: i64,
        inbox: &CardActionInbox,
        event_id: &str,
    ) -> Result<()> {
        assert_eq!(channel_id, CHANNEL_ID);
        if let Some(id) = native_delivery_id(event_id)? {
            self.started.send(event_id.to_owned()).unwrap();
            self.release.acquire().await.unwrap().forget();
            return inbox.remove_native_delivery(id).await;
        }
        inbox
            .with_claim(event_id, async || {
                let mut record = inbox.load(event_id).await?.expect("queued action");
                self.started.send(event_id.to_owned()).unwrap();
                self.release.acquire().await.unwrap().forget();
                record.state = CardActionState::Completed;
                inbox.settle(&record).await
            })
            .await?;
        Ok(())
    }
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn recovers_durable_receipts_and_drains_immediate_callbacks() {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    assert!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await.unwrap();
    let inbox = Arc::new(CardActionInbox::new(redis, CHANNEL_ID));
    let (started, mut events) = mpsc::unbounded_channel();
    let owner = Arc::new(TestOwner {
        started,
        release: Semaphore::new(0),
    });
    let (receipt, queued) = mpsc::channel(MAX_ACTIONS);
    let (stop, shutdown) = oneshot::channel();
    assert!(
        inbox
            .enqueue(&record("recovered".to_owned()))
            .await
            .unwrap()
    );
    inbox.index_native_delivery(80).await.unwrap();
    assert!(
        inbox
            .enqueue(&record(native_delivery_field(80)))
            .await
            .is_err()
    );
    let worker = tokio::spawn({
        let inbox = Arc::clone(&inbox);
        let owner = Arc::clone(&owner);
        async move { recover(CHANNEL_ID, &inbox, owner.as_ref(), queued, shutdown).await }
    });
    let recovered = recovered_ids(&mut events).await;
    assert_eq!(
        recovered,
        HashSet::from(["recovered".to_owned(), native_delivery_field(80)])
    );

    let callback = ProviderCallback {
        connected: Default::default(),
        channel_id: CHANNEL_ID,
        inbox: Arc::clone(&inbox),
        receipt,
        owner: Arc::clone(&owner),
    };
    assert_eq!(callback.handle(card_event()).await.code, 200);
    assert!(inbox.load("immediate").await.unwrap().is_some());
    assert_eq!(callback.handle(card_event()).await.code, 200);
    let message = StreamEvent::for_test(CHANNEL_ID, CallbackTopic::ChatbotMessage, Value::Null);
    assert_eq!(callback.handle(message).await.response, "OK");
    let immediately_enqueued = recovered_ids(&mut events).await;
    assert_eq!(
        immediately_enqueued,
        HashSet::from(["immediate".to_owned(), native_delivery_field(81)])
    );

    stop.send(()).unwrap();
    owner.release.add_permits(4);
    timeout(VERIFY_TIMEOUT, worker).await.unwrap().unwrap();
    assert!(inbox.outstanding().await.unwrap().is_empty());
    assert!(events.try_recv().is_err());
}

async fn recovered_ids(events: &mut mpsc::UnboundedReceiver<String>) -> HashSet<String> {
    timeout(VERIFY_TIMEOUT, async {
        HashSet::from([events.recv().await.unwrap(), events.recv().await.unwrap()])
    })
    .await
    .unwrap()
}

fn card_event() -> StreamEvent {
    let mut event = StreamEvent::for_test(CHANNEL_ID, CallbackTopic::CardAction, Value::Null);
    event.message_id = "immediate".to_owned();
    event
}

fn record(event_id: String) -> CardActionRecord {
    CardActionRecord {
        binding: CardBinding {
            channel_id: CHANNEL_ID,
            user_id: 42,
            task_id: CardTaskId::Legacy(123),
            subtask_id: 456,
            incoming_data: Default::default(),
            config: Default::default(),
            runtime_task: None,
            ready: true,
        },
        track_id: "offline-track".to_owned(),
        event_id,
        text: "offline action".to_owned(),
        image_urls: Vec::new(),
        actor_staff_id: None,
        state: CardActionState::Pending,
    }
}
