//! Keep retry guidance intact even when the MCP schema rejects a call before dispatch.
use super::*;

#[derive(Clone, Copy)]
pub(crate) enum Step {
    Discover,
    Subscribe,
}

impl Step {
    pub(crate) fn error(self, path: &str, expected: &str) -> AppIpcError {
        self.invalid(format!("{path}: {expected}"))
    }

    pub(super) fn invalid(self, problem: String) -> AppIpcError {
        let retry = match self {
            Self::Discover => "Retry list_connection_event_resources, then pass the returned source unchanged to subscribe_connection_events",
            Self::Subscribe => "Retry subscribe_connection_events with the original discovered source unchanged",
        };
        AppIpcError::new(
            "invalid_event_subscription",
            format!("{}. {retry}.", problem.trim_end_matches('.')),
        )
    }
}

pub(crate) use crate::tool_schema::field_name;
