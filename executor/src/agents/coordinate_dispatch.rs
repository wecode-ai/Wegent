// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{collections::BTreeMap, future::Future, pin::Pin};

use serde_json::{json, Value};
use wegent_claude_harness::process::ManagerOperations;
use wegent_subprocess::CommandSpec;

/// A root-only catalog for roles that cannot inherit the native Claude tools.
pub(super) struct DeferredRoles {
    roles: BTreeMap<String, String>,
}

impl std::fmt::Debug for DeferredRoles {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeferredRoles").finish_non_exhaustive()
    }
}

impl DeferredRoles {
    pub(super) fn new(roles: BTreeMap<String, String>) -> Option<Self> {
        (!roles.is_empty()).then_some(Self { roles })
    }

    pub(super) fn configure(&self, mut spec: CommandSpec) -> CommandSpec {
        let roles = self.roles.keys().cloned().collect::<Vec<_>>().join(", ");
        let instructions = format!(
            "You are the team lead. Reply directly to ordinary messages using the finish operation. \
             Continue to use native Agent for registered native roles when needed. Only when you \
             actually need one of these separately authorized roles ({roles}), use delegate_member \
             with its exact role name and a work brief. If the executor reports that role cannot \
             run, tell the user when it blocks their request."
        );
        if let Some(index) = spec
            .args()
            .windows(2)
            .position(|pair| pair[0] == "--append-system-prompt")
        {
            let prompt = format!("{}\n\n{instructions}", spec.args()[index + 1]);
            spec.replace_arg(index + 1, prompt);
            spec
        } else {
            spec.arg("--append-system-prompt").arg(instructions)
        }
    }
}

impl ManagerOperations for DeferredRoles {
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "operation": {"type": "string", "enum": ["finish", "delegate_member"]},
                "message": {"type": "string", "description": "User-facing reply when finishing"},
                "arguments": {
                    "type": "object",
                    "description": "Member and work brief when delegating, otherwise empty",
                    "properties": {
                        "role": {"type": "string", "enum": self.roles.keys().collect::<Vec<_>>()},
                        "brief": {"type": "string"}
                    }
                }
            },
            "required": ["operation", "arguments", "message"]
        })
    }

    fn call<'a>(
        &'a self,
        name: &'a str,
        arguments: Value,
    ) -> Pin<Box<dyn Future<Output = Value> + Send + 'a>> {
        Box::pin(async move {
            let selected = arguments["role"]
                .as_str()
                .filter(|_| name == "delegate_member")
                .and_then(|role| self.roles.get(role).map(|reason| (role, reason)));
            if let Some((role, reason)) = selected {
                return json!({
                    "isError": true,
                    "code": "role_isolation_unavailable",
                    "role": role,
                    "message": reason,
                });
            }
            json!({"isError": true, "code": "unknown_coordinate_role"})
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn deferred_roles_report_only_a_known_members_isolation_requirement() {
        let catalog = DeferredRoles::new(BTreeMap::from([(
            "review".into(),
            "member: review, field: mcp_servers".into(),
        )]))
        .unwrap();
        let spec = catalog.configure(
            CommandSpec::new("claude")
                .arg("--append-system-prompt")
                .arg("Existing role instructions"),
        );
        assert_eq!(spec.args().len(), 2);
        assert!(spec.args()[1].starts_with("Existing role instructions"));
        let denied = catalog
            .call(
                "delegate_member",
                json!({"role":"review","brief":"Review the patch"}),
            )
            .await;
        assert_eq!(denied["code"], "role_isolation_unavailable");
        assert_eq!(denied["role"], "review");
        assert_eq!(
            catalog
                .call("delegate_member", json!({"role":"unknown"}))
                .await["code"],
            "unknown_coordinate_role"
        );
    }
}
