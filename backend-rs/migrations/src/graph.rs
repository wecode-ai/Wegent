//! Alembic revision graph, including branch and merge version-table semantics.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, bail, ensure};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub struct Revision {
    /// Additional DDL owned by a downstream distribution, executed in this revision.
    #[serde(skip)]
    pub after_upgrade: Vec<String>,
    #[serde(skip)]
    pub before_downgrade: Vec<String>,
    pub revision: String,
    pub parents: Vec<String>,
    pub source: String,
    pub upgrade: Option<Vec<Step>>,
    pub downgrade: Option<Vec<Step>>,
}

#[derive(Debug, Deserialize)]
pub struct Step {
    pub sql: Vec<String>,
    pub when: Option<Condition>,
    #[serde(default)]
    pub warning: bool,
}

#[derive(Debug, Deserialize)]
pub struct Condition {
    pub query: String,
    pub nonzero: bool,
    /// Reuse this creation guard when a fresh schema already contains the table.
    pub precreated_table: Option<String>,
}

/// A distribution may extend the embedded catalog before graph validation.
/// Register once before starting the CLI or server. Parsing fixtures remains isolated.
type Extension = fn(&mut Vec<Revision>, &mut Vec<super::Table>) -> Result<()>;
static EXTENSION: std::sync::OnceLock<Extension> = std::sync::OnceLock::new();

pub fn register_extension(extension: Extension) -> Result<()> {
    EXTENSION
        .set(extension)
        .map_err(|_| anyhow::anyhow!("migration extension already registered"))
}

pub struct Graph {
    pub(crate) extra_tables: Vec<super::Table>,
    pub revisions: Vec<Revision>,
    index: BTreeMap<String, usize>,
    pub head: String,
}

impl Graph {
    pub fn load() -> Result<Self> {
        Self::build(
            &format!("[{}]", super::assets::REVISIONS.join(",")),
            EXTENSION.get().copied(),
        )
    }

    pub fn parse(json: &str) -> Result<Self> {
        Self::build(json, None)
    }

    fn build(json: &str, extension: Option<Extension>) -> Result<Self> {
        let mut revisions: Vec<Revision> = serde_json::from_str(json)?;
        let mut extra_tables = Vec::new();
        if let Some(extend) = extension {
            extend(&mut revisions, &mut extra_tables)?;
        }
        let index: BTreeMap<_, _> = revisions
            .iter()
            .enumerate()
            .map(|(i, r)| (r.revision.clone(), i))
            .collect();
        ensure!(
            index.len() == revisions.len(),
            "duplicate migration revision"
        );
        let mut heads: BTreeSet<_> = index.keys().cloned().collect();
        for revision in &revisions {
            for parent in &revision.parents {
                ensure!(
                    index.contains_key(parent),
                    "missing parent revision {parent}"
                );
                heads.remove(parent);
            }
        }
        ensure!(
            heads.len() == 1,
            "expected one migration head, found {heads:?}"
        );
        let graph = Self {
            extra_tables,
            revisions,
            index,
            head: heads.pop_first().unwrap(),
        };
        let mut done = BTreeSet::new();
        graph.visit(&graph.head, &mut BTreeSet::new(), &mut done)?;
        ensure!(
            done.len() == graph.revisions.len(),
            "disconnected migration graph"
        );
        Ok(graph)
    }

    pub fn get(&self, id: &str) -> Result<&Revision> {
        self.index
            .get(id)
            .map(|i| &self.revisions[*i])
            .ok_or_else(|| anyhow::anyhow!("unknown Alembic revision {id}"))
    }

    fn visit(
        &self,
        id: &str,
        visiting: &mut BTreeSet<String>,
        done: &mut BTreeSet<String>,
    ) -> Result<()> {
        if done.contains(id) {
            return Ok(());
        }
        ensure!(
            visiting.insert(id.into()),
            "migration dependency cycle at {id}"
        );
        for parent in &self.get(id)?.parents {
            self.visit(parent, visiting, done)?;
        }
        visiting.remove(id);
        done.insert(id.into());
        Ok(())
    }

    pub fn ancestors(&self, heads: &BTreeSet<String>) -> Result<BTreeSet<String>> {
        let mut done = BTreeSet::new();
        for head in heads {
            self.visit(head, &mut BTreeSet::new(), &mut done)?;
        }
        Ok(done)
    }

    pub fn upgrade<'a>(
        &'a self,
        heads: &BTreeSet<String>,
        target: &str,
    ) -> Result<Vec<&'a Revision>> {
        let mut applied = self.ancestors(heads)?;
        let wanted = self.ancestors(&BTreeSet::from([target.into()]))?;
        ensure!(
            applied.is_subset(&wanted),
            "target {target} is not an upgrade of {heads:?}"
        );
        let mut plan = Vec::new();
        while applied != wanted {
            let next = self.revisions.iter().find(|r| {
                wanted.contains(&r.revision)
                    && !applied.contains(&r.revision)
                    && r.parents.iter().all(|p| applied.contains(p))
            });
            let Some(next) = next else {
                bail!("cannot resolve migration upgrade path");
            };
            applied.insert(next.revision.clone());
            plan.push(next);
        }
        Ok(plan)
    }

    pub fn downgrade<'a>(
        &'a self,
        heads: &BTreeSet<String>,
        target: &str,
    ) -> Result<Vec<&'a Revision>> {
        let applied = self.ancestors(heads)?;
        let wanted = if target == "base" {
            BTreeSet::new()
        } else {
            self.ancestors(&BTreeSet::from([target.into()]))?
        };
        ensure!(
            wanted.is_subset(&applied),
            "target {target} is not a downgrade of {heads:?}"
        );
        let mut plan = self.upgrade(&BTreeSet::new(), &self.head)?;
        plan.retain(|r| applied.contains(&r.revision) && !wanted.contains(&r.revision));
        plan.reverse();
        Ok(plan)
    }

    pub fn frontier(&self, applied: &BTreeSet<String>) -> Result<BTreeSet<String>> {
        let mut heads = applied.clone();
        for id in applied {
            for parent in &self.get(id)?.parents {
                heads.remove(parent);
            }
        }
        Ok(heads)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn extension_is_validated_as_part_of_the_graph() {
        let source = r#"[{"revision":"tip","parents":["branch"],"source":"tip"}]"#;
        assert!(Graph::parse(source).is_err());
        let graph = Graph::build(
            source,
            Some(|revisions, tables| {
                revisions.push(serde_json::from_str(
                    r#"{"revision":"branch","parents":[],"source":"branch"}"#,
                )?);
                tables.push(super::super::Table {
                    table: "extension_table".into(),
                    statements: vec!["CREATE TABLE extension_table(id INT)".into()],
                });
                Ok(())
            }),
        )
        .unwrap();
        assert_eq!(graph.head, "tip");
        assert_eq!(graph.extra_tables[0].table, "extension_table");
        assert_eq!(
            graph.upgrade(&BTreeSet::new(), "tip").unwrap()[0].revision,
            "branch"
        );
        assert!(Graph::parse(source).is_err());
    }
    use super::*;

    #[test]
    fn checked_in_graph_preserves_all_legacy_revisions() {
        let graph = Graph::load().unwrap();
        assert_eq!(graph.revisions.len(), 87);
        assert_eq!(graph.head, "e9574ac8bd12");
        assert_eq!(
            graph
                .revisions
                .iter()
                .filter(|r| r.parents.len() > 1)
                .count(),
            11
        );
        let plan = graph.upgrade(&BTreeSet::new(), &graph.head).unwrap();
        assert_eq!(plan.len(), 87);
        let mut applied = BTreeSet::new();
        for revision in plan {
            assert!(revision.parents.iter().all(|p| applied.contains(p)));
            applied.insert(revision.revision.clone());
        }
        assert_eq!(
            graph.frontier(&applied).unwrap(),
            BTreeSet::from([graph.head.clone()])
        );
        for revision in &graph.revisions {
            super::super::legacy::validate(revision, false).unwrap();
            super::super::legacy::validate(revision, true).unwrap();
        }
    }

    #[test]
    fn merge_consumes_both_heads_without_replaying_their_ancestors() {
        let graph = Graph::load().unwrap();
        let heads = BTreeSet::from(["b7d0e2f5a4c3".into(), "f7b8c9d0e1a2".into()]);
        let plan = graph.upgrade(&heads, "580031eb7ddc").unwrap();
        assert_eq!(
            plan.iter().map(|r| r.revision.as_str()).collect::<Vec<_>>(),
            ["580031eb7ddc"]
        );
        let mut applied = graph.ancestors(&heads).unwrap();
        applied.insert("580031eb7ddc".into());
        assert_eq!(
            graph.frontier(&applied).unwrap(),
            BTreeSet::from(["580031eb7ddc".into()])
        );
        applied.remove("580031eb7ddc");
        assert_eq!(graph.frontier(&applied).unwrap(), heads);
    }

    #[test]
    fn merged_heads_only_apply_the_missing_branch() {
        let graph = Graph::load().unwrap();
        let merged = "f6b93ce284a1";
        let oauth = "d780a2eca7fb";
        let indexes = "bf523619da80";
        let smart_apps = "ab581e36f7c2";
        let attempts = "a41c72d9e63b";
        let merged_indexes = "e9574ac8bd12";
        for (start, missing, merged) in [
            (oauth, &["c4f29d1e803b", indexes][..], merged),
            (
                indexes,
                &["b591ac08e2d4", "c6286d1c45ab", oauth][..],
                merged,
            ),
            (smart_apps, &[attempts][..], merged_indexes),
            (attempts, &[smart_apps][..], merged_indexes),
        ] {
            let up = graph
                .upgrade(&BTreeSet::from([start.into()]), merged)
                .unwrap();
            let down = graph
                .downgrade(&BTreeSet::from([merged.into()]), start)
                .unwrap();
            let expected = missing.iter().copied().chain([merged]);
            assert!(up.iter().map(|r| r.revision.as_str()).eq(expected.clone()));
            assert!(down.iter().rev().map(|r| r.revision.as_str()).eq(expected));
        }
    }

    #[test]
    fn comment_activation_and_provider_heads_converge() {
        let graph = Graph::load().unwrap();
        let from_comments = graph
            .upgrade(&BTreeSet::from(["d91c4a7e2b50".into()]), &graph.head)
            .unwrap();
        assert_eq!(
            from_comments
                .iter()
                .map(|revision| revision.revision.as_str())
                .collect::<Vec<_>>(),
            [
                "7ef1392c6bd0",
                "e2f6c951a40b",
                "f21c8d307a62",
                "a7c90d4e13bf",
                "6a21c9de5e74",
                "b8ea6039f14c",
                "c9f6ea420d17",
                "d72be4c081af",
                "e58a37b2904c",
                "a48dce2fe173",
                "b591ac08e2d4",
                "c6286d1c45ab",
                "d780a2eca7fb",
                "c4f29d1e803b",
                "bf523619da80",
                "f6b93ce284a1",
                "ab581e36f7c2",
                "a41c72d9e63b",
                "e9574ac8bd12",
            ],
        );
        let from_providers = graph
            .upgrade(&BTreeSet::from(["7ef1392c6bd0".into()]), &graph.head)
            .unwrap();
        assert_eq!(
            from_providers
                .iter()
                .map(|revision| revision.revision.as_str())
                .collect::<Vec<_>>(),
            [
                "d91c4a7e2b50",
                "e2f6c951a40b",
                "f21c8d307a62",
                "a7c90d4e13bf",
                "6a21c9de5e74",
                "b8ea6039f14c",
                "c9f6ea420d17",
                "d72be4c081af",
                "e58a37b2904c",
                "a48dce2fe173",
                "b591ac08e2d4",
                "c6286d1c45ab",
                "d780a2eca7fb",
                "c4f29d1e803b",
                "bf523619da80",
                "f6b93ce284a1",
                "ab581e36f7c2",
                "a41c72d9e63b",
                "e9574ac8bd12",
            ],
        );
    }

    #[test]
    fn unknown_versions_and_wrong_direction_are_rejected() {
        let graph = Graph::load().unwrap();
        assert!(
            graph
                .upgrade(&BTreeSet::from(["unknown".into()]), &graph.head)
                .is_err()
        );
        assert!(
            graph
                .upgrade(&BTreeSet::from([graph.head.clone()]), "c9900f078622")
                .is_err()
        );
        assert!(Graph::parse(r#"[{"revision":"a","parents":["missing"],"source":"a"}]"#).is_err());
    }
}
