// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::{transport::Transport, AcpError, Launch};

const LOGIN_LINE_LIMIT: usize = 16 * 1024;
const SUPPRESS_BROWSER_SSH_CONNECTION: &str = "127.0.0.1 0 127.0.0.1 0";

/// The Antigravity CLI uses a code on stdin and publishes its OAuth URL on stdout.
pub struct AntigravityLogin(Transport);

impl AntigravityLogin {
    pub fn spawn(launch: Launch) -> Result<Self, AcpError> {
        let launch = login_launch(launch);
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

fn login_launch(mut launch: Launch) -> Launch {
    launch.args.push("--login".into());
    // `agy acp --login` opens the system browser unless an SSH env var is set,
    // which would open a duplicate Google sign-in tab alongside Wework's validated open.
    launch.env.insert(
        "SSH_CONNECTION".into(),
        SUPPRESS_BROWSER_SSH_CONNECTION.into(),
    );
    launch
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn login_launch_adds_login_flag_and_suppresses_cli_browser_launch() {
        let mut launch = Launch::antigravity("agy".into(), PathBuf::from("."));
        launch
            .env
            .insert("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "1".into());
        launch.env.insert("SSH_CONNECTION".into(), String::new());

        let prepared = login_launch(launch);

        assert_eq!(prepared.args, vec!["acp", "--login"]);
        assert_eq!(
            prepared.env.get("SSH_CONNECTION").map(String::as_str),
            Some(SUPPRESS_BROWSER_SSH_CONNECTION)
        );
        assert_eq!(
            prepared
                .env
                .get("AGY_CLI_FORCE_FILE_TOKEN_STORAGE")
                .map(String::as_str),
            Some("1")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn spawn_passes_ssh_connection_and_login_flag_to_child_process() {
        let launch = Launch::stdio(
            "/bin/sh".into(),
            vec![
                "-c".into(),
                r#"
[ "${1:-}" = "--login" ] || exit 41
[ -n "${SSH_CONNECTION:-}" ] || exit 42
printf '%s\n' 'https://accounts.google.com/o/oauth2/auth?state=unit&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback'
read -r code
[ "$code" = "4/unit-code" ] || exit 43
"#
                .into(),
                "agy".into(),
            ],
            std::env::current_dir().unwrap(),
        );

        let mut login = AntigravityLogin::spawn(launch).unwrap();
        let line = login.next_line().await.unwrap();
        assert_eq!(
            line.as_deref().map(str::trim),
            Some("https://accounts.google.com/o/oauth2/auth?state=unit&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback")
        );
        assert!(login.submit_code("4/unit-code").await.unwrap());
    }
}
