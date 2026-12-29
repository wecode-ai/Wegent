// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use access::Access;
use chrono::NaiveDateTime;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use wegent_directory::erp_provider::AccountPresentation;

// Enrich all approved rows with indexed joins. Never read a user's credentials or preferences.
pub(super) const SELECT: &str = "SELECT m.id, m.resource_type, m.resource_id, m.user_id,
    u.user_name AS display_name, u.email AS user_email, m.`role`, m.status, m.entity_type, m.entity_id,
    m.entity_display_name, COALESCE(NULLIF(ns.display_name,''), ns.name) AS namespace_name,
    m.share_link_id, m.invited_by_user_id, i.user_name AS invited_by_user_name,
    m.reviewed_by_user_id, r.user_name AS reviewed_by_user_name, m.reviewed_at,
    m.copied_resource_id, m.requested_at, m.created_at, m.updated_at
    FROM resource_members m
    LEFT JOIN users u ON u.id=m.user_id
    LEFT JOIN users i ON i.id=m.invited_by_user_id
    LEFT JOIN users r ON r.id=m.reviewed_by_user_id AND m.reviewed_by_user_id<>0
    LEFT JOIN namespace ns ON m.entity_type='namespace' AND m.entity_id REGEXP '^[[:space:]]*[+]?[0-9]+[[:space:]]*$'
    AND ns.id=CAST(m.entity_id AS SIGNED)";

#[derive(FromMysqlRow)]
pub(super) struct Row {
    id: i64,
    resource_type: String,
    resource_id: i64,
    user_id: i64,
    display_name: Option<String>,
    user_email: Option<String>,
    role: String,
    status: String,
    entity_type: String,
    entity_id: String,
    entity_display_name: String,
    namespace_name: Option<String>,
    share_link_id: i64,
    invited_by_user_id: i64,
    invited_by_user_name: Option<String>,
    reviewed_by_user_id: i64,
    reviewed_by_user_name: Option<String>,
    reviewed_at: NaiveDateTime,
    copied_resource_id: i64,
    requested_at: NaiveDateTime,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
}

#[derive(Serialize)]
pub(super) struct Member {
    id: i64,
    resource_type: String,
    resource_id: i64,
    user_id: Option<i64>,
    display_name: Option<String>,
    user_display_name: Option<String>,
    employee_id: Option<String>,
    user_email: Option<String>,
    role: String,
    status: String,
    entity_type: String,
    entity_id: String,
    source_type: &'static str,
    invited_by_user_id: i64,
    invited_by_user_name: Option<String>,
    invited_by_display_name: Option<String>,
    reviewed_by_user_id: i64,
    reviewed_by_user_name: Option<String>,
    reviewed_at: NaiveDateTime,
    copied_resource_id: i64,
    requested_at: NaiveDateTime,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
}

#[derive(Serialize)]
pub(super) struct Members {
    members: Vec<Member>,
    total: usize,
    #[serde(flatten)]
    knowledge: Option<Knowledge>,
}

#[derive(Serialize)]
struct Knowledge {
    creator: Value,
    inherited_sources: Vec<Value>,
}

impl Row {
    // The creation response only resolves the requested account and the inviter.
    pub fn created(mut self, target: i64, actor: i64) -> Member {
        if self.user_id != target && self.user_id != actor {
            self.display_name = None;
            self.user_email = None;
        }
        self.project()
    }

    fn project(self) -> Member {
        let non_user = !self.entity_type.is_empty() && self.entity_type != "user";
        let entity = non_user && !self.entity_id.is_empty();
        let display_name = if entity {
            if self.entity_display_name.is_empty() {
                self.namespace_name
            } else {
                Some(self.entity_display_name)
            }
        } else {
            self.display_name
        };
        let source_type = if non_user {
            "entity_permission"
        } else if self.share_link_id > 0 && self.invited_by_user_id == 0 {
            "share_link"
        } else {
            "direct"
        };
        Member {
            id: self.id,
            resource_type: self.resource_type,
            resource_id: self.resource_id,
            user_id: (!entity).then_some(self.user_id),
            display_name,
            user_display_name: None,
            employee_id: None,
            user_email: if entity { None } else { self.user_email },
            role: if self.role.is_empty() {
                "Reporter".into()
            } else {
                self.role
            },
            status: self.status,
            entity_type: self.entity_type,
            entity_id: self.entity_id,
            source_type,
            invited_by_user_id: self.invited_by_user_id,
            invited_by_user_name: self.invited_by_user_name,
            invited_by_display_name: None,
            reviewed_by_user_id: self.reviewed_by_user_id,
            reviewed_by_user_name: self.reviewed_by_user_name,
            reviewed_at: self.reviewed_at,
            copied_resource_id: self.copied_resource_id,
            requested_at: self.requested_at,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

type Profiles = HashMap<i64, AccountPresentation>;

impl Member {
    fn enrich(&mut self, profiles: &Profiles) {
        if let Some(profile) = self.user_id.and_then(|id| profiles.get(&id)) {
            if self.entity_type == "user"
                && let Some(label) = &profile.label
            {
                self.display_name = Some(label.clone());
            }
            self.user_display_name = profile.display_name.clone();
            self.employee_id = profile.employee_id.clone();
        }
        if let Some(inviter) = profiles.get(&self.invited_by_user_id) {
            if let Some(label) = &inviter.label {
                self.invited_by_user_name = Some(label.clone());
            }
            self.invited_by_display_name = inviter.display_name.clone();
        }
    }
}

fn deduplicate(rows: Vec<Row>) -> Vec<Member> {
    let mut positions = HashMap::new();
    let mut members = Vec::with_capacity(rows.len());
    for row in rows {
        let member = row.project();
        let key = match member.user_id {
            Some(id) => Ok(id),
            None => Err((member.entity_type.clone(), member.entity_id.clone())),
        };
        let pos = *positions.entry(key).or_insert(members.len());
        if pos == members.len() {
            members.push(member);
        } else if member.status == "approved" {
            members[pos] = member;
        }
    }
    members
}

impl Resource {
    pub async fn members(self, state: &TeamsState, access: Access) -> Result<Members, Error> {
        let sql = format!(
            "{SELECT} WHERE {} AND m.status IN ('approved','APPROVED')",
            self.predicate()
        );
        let rows = state.mysql.fetch_all(sql, ()).await.map_err(dependency)?;
        let mut members = deduplicate(rows);
        let mut ids = HashSet::new();
        for member in &members {
            if let Some(id) = member.user_id {
                ids.insert(id);
            }
            ids.insert(member.invited_by_user_id);
        }
        ids.remove(&0);
        if self.kind == Kind::KnowledgeBase {
            ids.insert(access.user_id);
        }
        let profiles = state
            .erp
            .cached_profiles(&ids.into_iter().collect::<Vec<_>>(), self.name())
            .await
            .map_err(dependency)?;
        for member in &mut members {
            member.enrich(&profiles);
        }
        let knowledge = if self.kind == Kind::KnowledgeBase {
            Some(access.knowledge(state, &profiles).await?)
        } else {
            None
        };
        Ok(Members {
            total: members.len(),
            members,
            knowledge,
        })
    }
}

impl Access {
    async fn knowledge(self, state: &TeamsState, profiles: &Profiles) -> Result<Knowledge, Error> {
        let name: Option<String> = state
            .mysql
            .fetch_optional("SELECT user_name FROM users WHERE id=?", (self.user_id,))
            .await
            .map_err(dependency)?;
        let profile = profiles.get(&self.user_id);
        let creator = json!({
            "user_id": self.user_id,
            "display_name": name.unwrap_or_else(||self.user_id.to_string()),
            "user_display_name": profile.and_then(|p|p.display_name.as_ref()),
            "employee_id": profile.and_then(|p|p.employee_id.as_ref())
        });
        let mut inherited_sources = vec![];
        if self.namespace != "default" {
            #[derive(FromMysqlRow)]
            struct Namespace {
                id: i64,
                display_name: String,
                level: String,
            }
            let sql = "SELECT id, COALESCE(NULLIF(display_name,''),name) AS display_name, level
                       FROM namespace WHERE name=? AND is_active IS TRUE LIMIT 1";
            let source: Option<Namespace> = state
                .mysql
                .fetch_optional(sql, (self.namespace,))
                .await
                .map_err(dependency)?;
            if let Some(ns) = source {
                let (source_type, entity_type) = if ns.level == "organization" {
                    ("organization", "organization")
                } else {
                    ("group_membership", "namespace")
                };
                inherited_sources.push(json!({
                    "source_type": source_type,
                    "entity_type": entity_type,
                    "entity_id": ns.id.to_string(),
                    "display_name": ns.display_name,
                    "role": null
                }));
            }
        }
        Ok(Knowledge {
            creator,
            inherited_sources,
        })
    }
}
