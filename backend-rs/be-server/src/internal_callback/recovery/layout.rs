// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::borrow::Cow;

use wegent_execution_completion::pipeline_recovery;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum RecoveryMode {
    #[default]
    Default,
    RustPrepared,
    RustUnified,
}

impl RecoveryMode {
    pub(crate) fn from_env() -> Self {
        let owner = crate::config::optional_env_or_dotenv("WEGENT_PIPELINE_RECOVERY_OWNER");
        Self::from_owner(owner.as_deref())
    }

    fn from_owner(owner: Option<&str>) -> Self {
        match owner {
            Some("rust-prepared") => Self::RustPrepared,
            Some("rust-unified") => Self::RustUnified,
            _ => Self::Default,
        }
    }

    pub(super) fn native_queue(self) -> NativeQueue {
        match self {
            Self::RustUnified => NativeQueue {
                key: pipeline_recovery::QUEUE,
                events: "{wegent:terminal-delivery:pending:python}:rust-events",
                member_prefix: Some("rust:"),
            },
            Self::Default | Self::RustPrepared => NativeQueue {
                key: super::QUEUE,
                events: super::EVENTS,
                member_prefix: None,
            },
        }
    }
}

pub(super) struct NativeQueue {
    pub(super) key: &'static str,
    pub(super) events: &'static str,
    member_prefix: Option<&'static str>,
}

impl NativeQueue {
    pub(super) fn encode<'a>(&self, member: &'a str) -> Cow<'a, str> {
        match self.member_prefix {
            Some(prefix) => Cow::Owned(format!("{prefix}{member}")),
            None => Cow::Borrowed(member),
        }
    }

    pub(super) fn decode<'a>(&self, member: &'a str) -> Option<&'a str> {
        member.strip_prefix(self.member_prefix?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_mode_selection_preserves_the_default() {
        assert_eq!(RecoveryMode::from_owner(None), RecoveryMode::Default);
        assert_eq!(
            RecoveryMode::from_owner(Some("python")),
            RecoveryMode::Default
        );
        assert_eq!(
            RecoveryMode::from_owner(Some("rust-prepared")),
            RecoveryMode::RustPrepared
        );
        assert_eq!(
            RecoveryMode::from_owner(Some("rust-unified")),
            RecoveryMode::RustUnified
        );
    }
}
