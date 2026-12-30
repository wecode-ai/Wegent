// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Batch access projection for bound skills. MySQL can report JSON_UNQUOTE
//! inside CASE as a nullable LONGBLOB. Both text and binary columns expose
//! the same bytes, and only exact ASCII policy values grant public access.

use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};

#[derive(Debug, FromMysqlRow)]
pub struct SkillAccess {
    pub kinds_id: i64,
    pub kinds_user_id: i64,
    pub kinds_namespace: String,
    visibility: Option<Vec<u8>>,
    publish_status: Option<Vec<u8>>,
}

fn capability_field(name: &str) -> String {
    let field = format!(
        r#"JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"capability\"'), '$.\"{name}\"')"#
    );
    format!("CASE {field} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({field}) END")
}

/// Preserve caller order when expanding the SQLAlchemy IN predicate.
pub async fn fetch(
    mysql: &impl Mysql,
    ids: impl IntoIterator<Item = i64>,
) -> MysqlResult<Vec<SkillAccess>> {
    let ids = ids
        .into_iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let visibility = capability_field("visibility");
    let publish_status = capability_field("publishStatus");
    mysql.fetch_all(format!(
        "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.namespace AS kinds_namespace, \
         {visibility} AS visibility, {publish_status} AS publish_status \nFROM kinds \n\
         WHERE kinds.id IN ({ids}) AND kinds.kind = 'Skill' AND kinds.is_active = 1"
    ), ()).await
}

impl SkillAccess {
    pub fn direct_access(&self, user: i64) -> bool {
        self.kinds_user_id == user
            || self.kinds_user_id == 0
            || (self.visibility.as_deref() == Some(b"public")
                && self.publish_status.as_deref() == Some(b"published"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn published_public_requires_public_and_published() {
        let mut skill = SkillAccess {
            kinds_id: 1,
            kinds_user_id: 7,
            kinds_namespace: "default".into(),
            visibility: Some("public".into()),
            publish_status: Some("published".into()),
        };
        assert!(skill.direct_access(8));
        skill.publish_status = Some("draft".into());
        assert!(!skill.direct_access(8));
        assert!(skill.direct_access(7));
        skill.kinds_user_id = 0;
        assert!(skill.direct_access(8));
    }

    #[tokio::test]
    async fn nullable_binary_capabilities_grant_only_published_public_skills() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value::*};
        let db = MysqlRows::start_results(|_| {
            let row = |id, visibility, status| {
                vec![
                    ("kinds_id", I64(id)),
                    ("kinds_user_id", I64(9)),
                    ("kinds_namespace", Text("default".into())),
                    ("visibility", visibility),
                    ("publish_status", status),
                ]
            };
            let public = Bytes(b"public".to_vec());
            let published = Bytes(b"published".to_vec());
            let rows = vec![
                row(2, public.clone(), published.clone()),
                row(8, Null, published.clone()),
                row(5, public, Null),
                row(3, Bytes(vec![0xff]), published),
            ];
            (rows[0].clone(), rows)
        })
        .await;
        let rows = fetch(&db.mysql, [2, 8, 5, 3]).await.unwrap();
        assert_eq!(
            rows.iter()
                .map(|row| row.direct_access(7))
                .collect::<Vec<_>>(),
            [true, false, false, false]
        );
        assert!(rows.iter().all(|row| row.direct_access(9)));
        assert!(db.queries()[0].contains("kinds.id IN (2, 8, 5, 3)"));
        assert!(fetch(&db.mysql, []).await.unwrap().is_empty());
        assert_eq!(db.queries().len(), 1);
    }
}
