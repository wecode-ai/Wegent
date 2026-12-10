// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::{transport::Transport, AcpError, Launch};

const LOGIN_LINE_LIMIT: usize = 16 * 1024;

/// The Antigravity CLI uses a code on stdin and publishes its OAuth URL on stdout.
pub struct AntigravityLogin(Transport);

impl AntigravityLogin {
    pub fn spawn(mut launch: Launch) -> Result<Self, AcpError> {
        launch.args.push("--login".into());
        Ok(Self(Transport::spawn(&launch)?))
    }

    pub async fn next_line(&mut self) -> Result<Option<String>, AcpError> {
        self.0.read_text_line(LOGIN_LINE_LIMIT).await
    }

    pub async fn submit_code(&mut self, code: &str) -> Result<bool, AcpError> {
        self.0.write_text_line(code).await?;
        self.0.close_stdin().await?;
        while self.next_line().await?.is_some() {}
        self.0.wait_for_success().await
    }
}
