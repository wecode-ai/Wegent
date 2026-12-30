// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! An initial dispatch acknowledgement belongs to progress. Never append it
//! to the answer or overwrite a later response during delivery recovery.

use super::*;

pub(crate) async fn show_initial<R: Redis, C: CardStream>(
    redis: &R,
    transport: &C,
    task: &str,
    info: &Value,
    text: &str,
) -> bool {
    let Some(track) = card_instance_id(info) else {
        return false;
    };
    let keys = CardKeys::new(task, track, track);
    let Some(token) = acquire_writer(redis, &keys.writer).await else {
        return false;
    };
    let shown = async {
        if read_truthy(redis, &keys.terminal).await {
            return true;
        }
        let mut state = read_state(redis, &keys.progress).await;
        if state.mode != "progress" || state.current != ProgressState::default().current {
            return true;
        }
        state.current = text.to_owned();
        if !save_state(redis, &keys.progress, &state).await {
            return false;
        }
        update_card(redis, transport, &keys, info, track, &state.render()).await
    }
    .await;
    release_writer(redis, &keys.writer, &token).await;
    shown
}

pub(super) async fn allow_display<R: Redis>(redis: &R, keys: &CardKeys) -> bool {
    redis
        .set_with(
            keys.display_lock.as_str(),
            "1",
            SetOptions::default()
                .with_expiration(SetExpiration::Milliseconds(DISPLAY_LOCK_MILLISECONDS))
                .if_absent(),
        )
        .await
        .unwrap_or(false)
}

pub(super) async fn update_card<R: Redis, C: CardStream>(
    redis: &R,
    transport: &C,
    keys: &CardKeys,
    info: &Value,
    track: &str,
    content: &str,
) -> bool {
    let card = card_ref(redis, keys, info, track).await;
    if let Err(error) = transport.update(&card, content).await {
        tracing::warn!(%error, "DingTalk card update failed");
        return false;
    }
    if card.builtin.is_some_and(|builtin| !builtin.input_started) {
        let _ = redis
            .set_with(
                keys.input_started.as_str(),
                "true",
                SetOptions::default().with_expiration(SetExpiration::Seconds(STATE_TTL_SECONDS)),
            )
            .await;
    }
    true
}
