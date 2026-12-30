// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Deliver execution callbacks to external chat channels.

#![forbid(unsafe_code)]

pub mod channel;
pub mod dingtalk_card;
pub mod dingtalk_card_identity;
pub mod dingtalk_card_inbox;
pub mod dingtalk_chatbot;
pub mod dingtalk_gateway;
pub mod dingtalk_provider;
pub mod dingtalk_socket;
mod dingtalk_stream;
pub mod messager_config;
mod telegram_stream;

pub use telegram_stream::TelegramTransport;
