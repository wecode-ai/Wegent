use std::{collections::BTreeMap, sync::Arc};

use crate::asynchronous::client::callback::Callback;
use tokio::{
    sync::RwLock,
    task::AbortHandle,
    time::{sleep, Duration, Instant},
};

use super::callback::DynAsyncCallback;

#[derive(Debug)]
pub(crate) struct Ack {
    expiration: AbortHandle,
    pub timeout: Duration,
    pub time_started: Instant,
    pub callback: Callback<DynAsyncCallback>,
}

pub(super) type PendingAcks = Arc<RwLock<BTreeMap<i32, Ack>>>;

impl Ack {
    pub(super) async fn register(
        pending: &PendingAcks,
        id: i32,
        timeout: Duration,
        callback: Callback<DynAsyncCallback>,
    ) {
        let mut entries = pending.write().await;
        let pending = Arc::downgrade(pending);
        let time_started = Instant::now();
        let timer = sleep(timeout);
        let expiration = tokio::spawn(async move {
            timer.await;
            if let Some(pending) = pending.upgrade() {
                pending.write().await.remove(&id);
            }
        })
        .abort_handle();
        entries.insert(
            id,
            Self {
                expiration,
                timeout,
                time_started,
                callback,
            },
        );
    }
}

impl Drop for Ack {
    fn drop(&mut self) {
        self.expiration.abort();
    }
}
