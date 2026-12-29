// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use access::Access;
use brz_mysql::MysqlTransaction;
use list::{Member, Row, SELECT};
use request::Create;
use wegent_backend_persistence::transaction_outcome::{self, Completion};

#[derive(FromMysqlRow)]
struct Existing {
    id: i64,
    status: String,
    share_link_id: i64,
    user_id: i64,
}

#[derive(FromMysqlRow)]
struct Removal {
    entity_type: String,
    entity_id: String,
    role: String,
}

impl Resource {
    pub async fn add(
        self,
        state: &TeamsState,
        access: Access,
        request: Create,
    ) -> Result<Member, Error> {
        if self.kind == Kind::Team && request.entity_type == "namespace" {
            let target: Option<String> = match request.namespace_id() {
                Some(id) => state
                    .mysql
                    .fetch_optional(
                        "SELECT name FROM namespace WHERE id=? AND is_active IS TRUE",
                        (id,),
                    )
                    .await
                    .map_err(dependency)?,
                None => None,
            };
            request.validate_child(&access.namespace, target.as_deref())?;
        }
        if request.implicit_user && request.user_id == self.actor {
            return Err(bad("Cannot add yourself"));
        }
        if request.entity_type != "user"
            && request.entity_type != "namespace"
            && !state.entity_resolvers.contains(&request.entity_type)
        {
            return Err(bad(format!("Unknown entity type: {}", request.entity_type)));
        }
        transaction_outcome::run(
            &state.mysql,
            async |tx| {
                if request.entity_type == "user" {
                    let target: Option<i64> = tx
                        .fetch_optional(
                            "SELECT id FROM users WHERE id=? AND is_active IS TRUE",
                            (request.user_id,),
                        )
                        .await
                        .map_err(dependency)?;
                    if target.is_none() {
                        return Err(Error::not_found("Target user not found"));
                    }
                }
                let id = self.approve(tx, &request).await?;
                // Read server-assigned timestamps on this same writer before commit.
                let row: Row = tx
                    .fetch_one(format!("{SELECT} WHERE m.id=?"), (id,))
                    .await
                    .map_err(dependency)?;
                Ok(Completion::Commit(row.created(request.user_id, self.actor)))
            },
            Error::unhandled,
        )
        .await
    }

    async fn approve(self, tx: &mut impl MysqlTransaction, request: &Create) -> Result<i64, Error> {
        let query = format!(
            "SELECT id,status,share_link_id,user_id FROM resource_members WHERE {} AND entity_type=? AND entity_id=? LIMIT 1 FOR UPDATE",
            self.predicate()
        );
        let existing: Option<Existing> = tx
            .fetch_optional(
                query,
                (request.entity_type.as_str(), request.entity_id.as_str()),
            )
            .await
            .map_err(dependency)?;
        if existing
            .as_ref()
            .is_some_and(|m| m.status.eq_ignore_ascii_case("approved"))
        {
            return Err(bad("User already has access"));
        }
        let previous = existing.as_ref().map_or(0, |m| m.user_id);
        let user_id = match request.entity_type.as_str() {
            "user" => request
                .entity_id
                .trim()
                .parse::<i64>()
                .map_err(dependency)?,
            "namespace" if self.kind == Kind::Team && previous == 0 => self.actor,
            _ => previous,
        };
        let link = match existing.as_ref().map(|m| m.share_link_id) {
            Some(id) if id != 0 => id,
            _ => self.tracking_link(tx).await?,
        };
        let snapshot = request.snapshot.as_deref();
        if let Some(member) = existing {
            let sql="UPDATE resource_members SET user_id=?, `role`=?, status='approved',
                invited_by_user_id=?, share_link_id=?, reviewed_by_user_id=?, reviewed_at=UTC_TIMESTAMP(6),
                updated_at=UTC_TIMESTAMP(6), entity_display_name=COALESCE(?,entity_display_name) WHERE id=?";
            tx.execute(
                sql,
                (
                    user_id,
                    request.role.as_str(),
                    self.actor,
                    link,
                    self.actor,
                    snapshot,
                    member.id,
                ),
            )
            .await
            .map_err(dependency)?;
            return Ok(member.id);
        }
        let sql="INSERT INTO resource_members
            (resource_type,resource_id,entity_type,entity_id,entity_display_name,user_id,`role`,status,
             invited_by_user_id,share_link_id,reviewed_by_user_id,reviewed_at,copied_resource_id,
             requested_at,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,'approved',?,?,?,UTC_TIMESTAMP(6),0,UTC_TIMESTAMP(6),NOW(),NOW())";
        let result = tx
            .execute(
                sql,
                (
                    self.name(),
                    self.id,
                    request.entity_type.as_str(),
                    request.entity_id.as_str(),
                    snapshot.unwrap_or_default(),
                    user_id,
                    request.role.as_str(),
                    self.actor,
                    link,
                    self.actor,
                ),
            )
            .await
            .map_err(dependency)?;
        Ok(result.last_insert_id as i64)
    }

    async fn tracking_link(self, tx: &mut impl MysqlTransaction) -> Result<i64, Error> {
        let query = format!(
            "SELECT id FROM share_links WHERE {} AND is_active IS TRUE LIMIT 1",
            self.predicate()
        );
        if let Some(id) = tx.fetch_optional(query, ()).await.map_err(dependency)? {
            return Ok(id);
        }
        let token = wegent_identity::random_token_urlsafe(32);
        if token.is_empty() {
            return Err(Error::unhandled());
        }
        let hash = wegent_identity::share_token::token_hash(&token);
        let result = tx
            .execute(
                "INSERT INTO share_links
            (resource_type,resource_id,share_token,token_hash,token_version,require_approval,
             default_role,expires_at,created_by_user_id,is_active,created_at,updated_at)
            VALUES (?,?,?,?,2,1,'Reporter',UTC_TIMESTAMP(6)+INTERVAL 36500 DAY,?,1,NOW(),NOW())",
                (self.name(), self.id, token, hash, self.actor),
            )
            .await
            .map_err(dependency)?;
        Ok(result.last_insert_id as i64)
    }

    pub async fn remove(self, state: &TeamsState, access: Access, id: i64) -> Result<(), Error> {
        let predicate = format!("id=? AND {}", self.predicate());
        let missing = || Error::not_found("Member not found");
        let member: Removal = state
            .mysql
            .fetch_optional(
                format!(
                    "SELECT entity_type,entity_id,`role` FROM resource_members WHERE {predicate}"
                ),
                (id,),
            )
            .await
            .map_err(dependency)?
            .ok_or_else(missing)?;
        let owner = access.user_id == self.actor;
        member.check(owner, self.actor)?;
        if !owner && !self.retains_management(state, &access, id).await? {
            return Err(bad(
                "Cannot remove this member: you would lose your own management permission",
            ));
        }
        // If the target changed during permission resolution, do not delete the new grant.
        let sql = format!(
            "DELETE FROM resource_members WHERE {predicate} AND entity_type=? AND entity_id=? AND `role`=?"
        );
        let result = state
            .mysql
            .execute(sql, (id, member.entity_type, member.entity_id, member.role))
            .await
            .map_err(dependency)?;
        if result.rows_affected == 0 {
            return Err(missing());
        }
        Ok(())
    }
}

impl Removal {
    fn check(&self, owner: bool, actor: i64) -> Result<(), Error> {
        if !owner && self.role == "Owner" {
            return Err(Error::forbidden("Cannot remove the owner"));
        }
        if self.entity_type == "user" && self.entity_id == actor.to_string() {
            return Err(bad("Use leave instead of removing yourself"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removal_protects_owner_and_requires_leave_for_self_only() {
        let mut member = Removal {
            role: "Owner".into(),
            entity_type: "user".into(),
            entity_id: "7".into(),
        };
        assert_eq!(
            member.check(false, 9).unwrap_err().status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            member.check(true, 7).unwrap_err().status(),
            StatusCode::BAD_REQUEST
        );
        member.entity_type = "namespace".into();
        assert!(member.check(true, 7).is_ok());
    }
}
